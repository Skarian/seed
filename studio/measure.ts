import { lineup, people } from './lineup.ts';
import { Vector3 } from 'three';
import { config } from './character/kernel.ts';
import type { Prepared, Shape, Asset } from './types.ts';
import { Matrix, inverse } from 'ml-matrix';
import { evaluatePose, prepareCharacter, presetPose } from './character/posing.ts';

// A taut tape follows the convex envelope of a cross section. Integrate
// its support function around the slice (Cauchy's perimeter formula).
const directions = Array.from({ length: 64 }, (_, i) => [
  Math.cos((i * Math.PI) / 32),
  Math.sin((i * Math.PI) / 32),
]);
export function standingMeasures(
  { asset, index, model }: Prepared,
  { vertices: v, joints }: ReturnType<typeof evaluatePose>,
) {
  const scale = model.settings.height / 170;
  const root = joints[index.root][1];
  const shoulder = new Vector3(...joints[index['upperarm01.R']]);
  const elbow = new Vector3(...joints[index['lowerarm01.R']]);
  const axis = shoulder.clone().sub(elbow).normalize();
  const across = new Vector3(0, 0, 1).cross(axis).normalize();
  const forward = axis.clone().cross(across);
  const mid = elbow.lerp(shoulder, 0.5);
  const heights = [0.104, -0.018, -0.04, -0.062, -0.084, -0.106, -0.128].map(
    (h) => root + h * scale,
  );
  const widths = Array.from({ length: heights.length + 1 }, () =>
    new Float64Array(64).fill(-Infinity),
  );
  const { pairs, chart } = asset;
  const p = new Vector3(),
    q = new Vector3();
  function sample(k: number, x: number, z: number) {
    const row = widths[k];
    for (let j = 0; j < 64; j++)
      row[j] = Math.max(row[j], x * directions[j][0] + z * directions[j][1]);
  }
  for (let k = 0; k < pairs.length; k += 3) {
    const a = pairs[k],
      b = pairs[k + 1];
    if (
      chart[a] < -0.19 &&
      chart[a + 1] > 0.19 &&
      chart[a + 1] < 0.52 &&
      asset.dominant[a / 3].startsWith('upperarm')
    ) {
      p.fromArray(v, a).sub(mid);
      q.fromArray(v, b).sub(mid);
      const da = p.dot(axis),
        db = q.dot(axis);
      if (da > 0 !== db > 0) {
        p.lerp(q, da / (da - db));
        sample(0, p.dot(across), p.dot(forward));
      }
    }
    if (Math.abs(chart[a]) > 0.244 || chart[a + 1] > 0.31 || chart[a + 1] < -0.35) continue;
    const y = v[a + 1],
      h = v[b + 1];
    for (let j = 0; j < heights.length; j++) {
      const plane = heights[j];
      if (y > plane === h > plane) continue;
      const t = (plane - y) / (h - y);
      sample(j + 1, v[a] + t * (v[b] - v[a]), v[a + 2] + t * (v[b + 2] - v[a + 2]));
    }
  }
  const [arm, waist, ...hip] = widths.map(
    (w) => (w.reduce((a, b) => a + b, 0) * Math.PI * 100) / 32,
  );
  return { arm, waist, hip: Math.max(...hip) };
}

export const retained = new Set([
  'gender',
  'height',
  'cupsize',
  'maturity',
  ...config.regions.filter((r) => r.group === 'Face').map((r) => r.key),
]);
export function buildOptions(s: Shape, studiesOnly = false) {
  const group = (
    name: string,
    list: { label: string; values: Partial<Shape> }[],
    offset: number | string,
    gender?: number,
  ) => {
    return (
      '<optgroup label="' +
      name +
      '">' +
      list
        .map(({ label, values }, i) => {
          if (gender !== undefined && values.gender !== gender) return '';
          const match =
            Object.entries({
              ...config.defaults,
              ...(typeof offset === 'string'
                ? { bellySoft: 0.45, bustSoft: 0.55, gluteSoft: 0.6 }
                : {}),
              ...values,
            }).every(
              ([key, value]) => (retained.has(key) && !(key in values)) || s[key] === value,
            ) && s.headSize === ('headSize' in values ? values.headSize : 1);
          return `<option value="${typeof offset === 'string' ? offset + i : i + offset}" ${match ? 'selected' : ''}>${label}</option>`;
        })
        .join('') +
      '</optgroup>'
    );
  };
  const studies = group('Figure studies', lineup, 'lineup');
  if (studiesOnly) return studies;
  return (
    group('Women', people, 'person', 1) +
    group('Men', people, 'person', 0) +
    studies +
    group('Artist builds', config.builds, 0) +
    group('US adult averages - NHANES', config.survey, config.builds.length)
  );
}
export function measureLabel({ measures: { arm, waist, hip } }: Prepared) {
  return `Waist at navel ${waist.toFixed(1)} / Hips ${hip.toFixed(1)} / Arm ${arm.toFixed(1)} cm`;
}

export function tapeFields({ measures }: Prepared) {
  return (
    '<form id="measurements"><div class="sizes">' +
    (['waist', 'hip', 'arm'] as const)
      .map(
        (key, i) =>
          `<label>${['Navel', 'Hips', 'Arm'][i]}<input name="${key}" type="number" inputmode="decimal" min="1" max="500" required step="any" value="${measures[key].toFixed(1)}"></label>`,
      )
      .join('') +
    '</div><label>Composition<select name="composition"><option value="same">Start from current build</option><option value="soft">Softer tissue</option><option value="strong">More muscular</option></select></label><button type="submit">Fit measurements</button><p>Approximate standing circumferences in cm. Fit adjusts body fat and regional volume.</p></form>'
  );
}

// Damped least squares in the existing sliders. Use the full neutral mesh
// at every step, since several controls affect more than one tape.
export async function fitMeasures(
  asset: Asset,
  initial: Shape,
  target: number[],
  active: () => boolean,
  composition: FormDataEntryValue | null = null,
) {
  const controls = {
    weight: 0.15,
    waist: 0.38,
    hips: 0.34,
    hipDepth: 0.22,
    outerHip: 0.17,
    arms: 0.48,
    armFat: 0.37,
    armMass: 0.23,
    flank: 0.24,
    lowerFold: 0.24,
    roundBelly: 0.2,
    adipose: 0.43,
  };
  const axes = Object.entries(controls).map(([key, w]) => {
    const region = config.regions.find((r) => r.key === key);
    return { key, w, min: region?.min ?? 0, max: region?.max ?? 1 };
  });
  const shape = { ...initial };
  // Circumferences alone cannot distinguish muscle from fat. Change the
  // starting distribution, then fit the same external measurements.
  if (composition === 'soft' || composition === 'strong') {
    const soft = composition === 'soft';
    Object.assign(
      shape,
      soft
        ? {
            muscle: 0.24,
            weight: Math.min(1, initial.weight + 0.14),
            armFat: 0.31,
            legFat: 0.32,
            armMass: 0,
            foreMass: 0,
            deltMass: 0,
            quadMass: 0,
            calfMass: 0,
            lowerFold: 0.25,
            bellySoft: 0.77,
            gluteSoft: 0.78,
            relief: 0.12,
          }
        : {
            muscle: 0.92,
            weight: Math.max(0, initial.weight - 0.17),
            armFat: 0,
            legFat: 0,
            armMass: 0.32,
            foreMass: 0.3,
            deltMass: 0.39,
            quadMass: 0.37,
            calfMass: 0.28,
            lowerFold: 0,
            bellySoft: 0.25,
            gluteSoft: 0.32,
            relief: 0.75,
          },
    );
  }
  let best = initial,
    error = Infinity;
  function read(s: Shape) {
    const model = prepareCharacter(asset, s);
    const { arm, waist, hip } = standingMeasures(model, evaluatePose(model, presetPose()));
    return [waist, hip, arm];
  }
  let time = performance.now();
  for (let pass = 0; pass < 8; pass++) {
    const base = read(shape);
    const residual = base.map((n, j) => target[j] - n);
    const distance = Math.hypot(...residual);
    if (distance < error) {
      best = { ...shape };
      error = distance;
    }
    if (distance < 0.28 || pass === 7 || !Number.isFinite(distance) || !active()) break;
    const rows = [];
    for (const { key, w, min, max } of axes) {
      if (performance.now() - time > 22) {
        await new Promise<void>((resolve) => setTimeout(resolve, 0));
        time = performance.now();
        if (!active()) return null;
      }
      const step = shape[key] > max - 0.02 ? -0.02 : 0.02;
      const probe = read({ ...shape, [key]: shape[key] + step });
      const row = probe.map((v, j) => ((v - base[j]) * w) / step);
      const slope = row.reduce((sum, n, j) => sum + n * residual[j], 0);
      const atLimit = (shape[key] <= min && slope < 0) || (shape[key] >= max && slope > 0);
      rows.push(atLimit ? [0, 0, 0] : row);
    }
    const g = new Matrix(rows);
    const delta = g
      .mmul(inverse(g.transpose().mmul(g).add(Matrix.eye(3).mul(1.5))))
      .mmul(Matrix.columnVector(residual));
    axes.forEach(({ key, min, max, w }, j) => {
      shape[key] = Math.max(min, Math.min(max, shape[key] + w * delta.get(j, 0)));
    });
  }
  return { shape: best, error };
}
