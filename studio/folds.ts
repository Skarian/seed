import { innerThighs } from './strain.ts';
import { Vector3, MathUtils } from 'three';
import type { Prepared, Rig } from './types.ts';
// Rest-chart weights and the shorter refinement list are shared across
// builds. Extra iterations only revisit the shoulder and hip creases.
const foldCache = new WeakMap<
  Uint32Array,
  { refine: Float32Array; limits: Float32Array; general: Uint32Array; deep: Uint32Array }
>();
export function smoothFolds(v: Float32Array, { folds: rows, chart }: Prepared['asset'], rig?: Rig) {
  let stencil = foldCache.get(rows);
  if (!stencil) {
    const limits = new Float32Array(chart.length / 3),
      refine = new Float32Array(limits.length),
      general = [],
      deep = [];
    for (let i = 0; i < rows.length;) {
      const a = rows[i],
        n = rows[i + 1];
      const axilla = Math.max(
        0,
        1 -
          ((Math.abs(chart[a]) - 0.163) / 0.081) ** 2 -
          ((chart[a + 1] - 0.394) / 0.096) ** 2 -
          ((chart[a + 2] + 0.004) / 0.143) ** 2,
      );
      const lap =
        Math.max(0, 1 - ((chart[a + 1] - 0.018) / 0.211) ** 2 - (chart[a] / 0.219) ** 2) *
        Math.min(1, Math.max(0, chart[a + 2] / 0.049));
      const cleft = Math.max(
        0,
        1 -
          (chart[a] / 0.035) ** 2 -
          ((chart[a + 1] + 0.109) / 0.052) ** 2 -
          ((chart[a + 2] + 0.028) / 0.05) ** 2,
      );
      const inguinal = Math.max(
        0,
        1 -
          ((Math.abs(chart[a]) - 0.049) / 0.095) ** 2 -
          ((chart[a + 1] + 0.108) / 0.092) ** 2 -
          ((chart[a + 2] - 0.072) / 0.092) ** 2,
      );
      // The back of the knee and inner elbow crease collapse under deep flexion.
      const x = Math.abs(chart[a]),
        y = chart[a + 1],
        z = chart[a + 2];

      const elbow = Math.max(
        0,
        1 - ((x - 0.343) / 0.071) ** 2 - ((y - 0.26) / 0.078) ** 2 - ((z - 0.043) / 0.06) ** 2,
      );
      const flank = Math.max(
        0,
        1 - ((x - 0.14) / 0.071) ** 2 - ((y - 0.06) / 0.094) ** 2 - ((z - 0.066) / 0.061) ** 2,
      );
      const knee = Math.max(0, 1 - ((y + 0.425) / 0.068) ** 2 - ((z + 0.041) / 0.05) ** 2);
      const joint = Math.max(elbow, flank, knee, cleft);
      refine[a / 3] = Math.min(1, axilla * 3 + inguinal ** 2 + joint);
      general.push(i);
      if (axilla || inguinal || joint) deep.push(i);
      i += n + 2;
      limits[a / 3] =
        (1 - joint) ** 4 *
        (1 - inguinal) ** 5 *
        (1 - cleft) ** 4 *
        n *
        (Math.abs(chart[a]) > 0.425 ? 0.003 : 0.016) *
        (1 - axilla) ** 7 *
        (1 - lap) ** 5;
    }
    stencil = { refine, limits, general: new Uint32Array(general), deep: new Uint32Array(deep) };
    foldCache.set(rows, stencil);
  }
  // Preserve the resting knee contour until the calf folds against the thigh.
  const bends = ['R', 'L'].map((side) => {
    if (!rig) return 0;
    const joint = rig.position('lowerleg01.' + side);
    return MathUtils.smoothstep(
      rig
        .position('upperleg01.' + side)
        .sub(joint)
        .normalize()
        .dot(
          rig
            .position('foot.' + side)
            .sub(joint)
            .normalize(),
        ),
      -0.02,
      0.5,
    );
  });
  for (let pass = 0; pass < 18; pass++) {
    const list = pass < 6 ? stencil.general : stencil.deep;
    for (let k = 0; k < list.length; k++) {
      let i = list[k];
      const a = rows[i++],
        n = rows[i++];
      let dx = 0,
        dy = 0,
        dz = 0,
        sq = 0;
      for (let j = 0; j < n; j++) {
        const b = rows[i++],
          x = v[b] - v[a],
          y = v[b + 1] - v[a + 1],
          z = v[b + 2] - v[a + 2];
        dx += x;
        dy += y;
        dz += z;
        sq += x * x + y * y + z * z;
      }
      const delta = dx * dx + dy * dy + dz * dz;
      const bend = chart[a + 1] < -0.33 ? bends[Number(chart[a] > 0)] : 1;
      if (pass >= 6 && !bend) continue;
      const limit = sq * (bend * stencil.limits[a / 3] + (1 - bend) * n * 0.016);
      if (delta <= limit) continue;
      const w =
        ((pass < 6 ? 1 : bend * stencil.refine[a / 3]) * (0.72 * (1 - Math.sqrt(limit / delta)))) /
        n;
      v[a] += w * dx;
      v[a + 1] += w * dy;
      v[a + 2] += w * dz;
    }
  }
}

const lapStencils = new WeakMap<Float32Array, number[]>();
export function fairLap(
  v: Float32Array,
  rig: Rig,
  size: number,
  front: Vector3,
  up: Vector3,
  pressure: number,
) {
  const { chart } = rig.prepared.asset;
  const p = new Vector3();
  const ramp = (x: number) => {
    const t = Math.max(0, Math.min(x, 1));
    return t * t * (3 - 2 * t);
  };
  // Smooth across the closely spaced navel loops by physical distance.
  // A one-ring average alone leaves a narrow ridge above a deep fold.

  if (!pressure) return;
  let rows = lapStencils.get(chart);
  if (!rows) {
    rows = [];
    const frontWall: number[] = [];
    for (let i = 0; i < v.length; i += 3) {
      if (
        chart[i + 1] > -0.055 &&
        chart[i + 1] < 0.277 &&
        chart[i + 2] > 0.025 &&
        Math.abs(chart[i]) < 0.19
      )
        frontWall.push(i);
    }
    // The navel has much denser topology than the surrounding wall. Weight
    // the kernel by surface area so the fold follows the whole patch.
    const area = new Float32Array(chart.length / 3);
    const { pairs, adjacent } = rig.prepared.asset;
    for (const i of frontWall) {
      const links = adjacent[i / 3];
      let distance = 0;
      for (const link of links) {
        const j = pairs[link] + pairs[link + 1] - i;
        distance +=
          (chart[i] - chart[j]) ** 2 +
          (chart[i + 1] - chart[j + 1]) ** 2 +
          (chart[i + 2] - chart[j + 2]) ** 2;
      }
      area[i / 3] = distance / links.length;
    }
    for (const i of frontWall) {
      const w =
        ramp((0.155 - Math.abs(chart[i])) / 0.066) *
        ramp((0.142 - Math.abs(chart[i + 1] - 0.112)) / 0.064);
      if (!w) continue;
      const start = rows.length;
      rows.push(i, w, 0, 0);
      let total = 0;
      for (const j of frontWall) {
        const sq =
          (chart[i] - chart[j]) ** 2 +
          (chart[i + 1] - chart[j + 1]) ** 2 +
          (chart[i + 2] - chart[j + 2]) ** 2;
        if (sq > 0.0081) continue;
        const weight = area[j / 3] * (1 - sq / 0.0081) ** 3;
        rows.push(j, weight);
        total += weight;
      }
      rows[start + 2] = rows.length;
      rows[start + 3] = 1 / total;
    }
    lapStencils.set(chart, rows);
  }
  const body = rig.prepared.model.settings;
  const mass = Math.min(1, 0.48 * body.adipose + 0.6 * body.lowerFold + body.roundBelly);
  const copy = v.slice();
  for (let k = 0; k < rows.length;) {
    const i = rows[k++],
      w = pressure * rows[k++],
      end = rows[k++],
      inv = rows[k++];
    p.set(0, 0, 0);
    while (k < end) {
      const j = rows[k++],
        weight = rows[k++];
      p.x += copy[j] * weight;
      p.y += copy[j + 1] * weight;
      p.z += copy[j + 2] * weight;
    }
    p.multiplyScalar(inv);
    const roll =
      mass * size * Math.exp(-((chart[i] / 0.129) ** 2) - ((chart[i + 1] - 0.18) / 0.117) ** 2);
    p.addScaledVector(front, 0.034 * roll).addScaledVector(up, 0.021 * roll);
    v[i] += w * (p.x - v[i]);
    v[i + 1] += w * (p.y - v[i + 1]);
    v[i + 2] += w * (p.z - v[i + 2]);
  }
}

const wallRows = new WeakMap<Float32Array, number[]>();

// The lap solver ends at the lower abdomen. In a tuck the distal thigh
// also reaches the ribcage. Resolve along their common normal, sharing
// displacement between both surfaces and fading the patch tangentially.
export function tuck(v: Float32Array, rig: Rig, size: number, final = false) {
  const mass = MathUtils.smoothstep(rig.prepared.model.settings.lowerFold, 0.06, 0.26);
  const padding = (final ? 0.009 : 0.015) + (final ? 0.012 : 0.006) * mass;
  let folded = false;
  const { chart } = rig.prepared.asset;
  const spine = rig.position('spine02'),
    up = spine.clone().sub(rig.position('root')).normalize();
  const p = new Vector3();
  let bilateral = 1;
  for (const side of ['L', 'R']) {
    const hip = rig.position('upperleg01.' + side),
      knee = rig.position('lowerleg01.' + side);
    const angle = knee.clone().sub(hip).normalize().dot(up);
    bilateral = Math.min(bilateral, angle);
    const flex = MathUtils.smoothstep(angle, -0.08, 0.18);
    const crease = Math.max(
      flex,
      MathUtils.smoothstep(angle, -0.25, 0.03) *
        MathUtils.smoothstep(rig.prepared.model.settings.adipose, 0.22, 0.68),
    );
    if (final && !flex && crease) fair(side, 0, crease);
    if (!flex) continue;
    const n = knee.lerp(hip, 0.31).sub(spine).normalize();
    const thigh: number[] = [],
      torso: number[] = [];
    for (let i = 0; i < v.length; i += 3) {
      const y = chart[i + 1],
        x = chart[i],
        z = chart[i + 2];
      if (z < 0.005 || Math.abs(x) > 0.218) continue;
      if (y < -0.145 && y > -0.445 && x > 0 === (side === 'L')) thigh.push(i);
      if (y > 0.025 && y < 0.485) torso.push(i);
    }
    compress(thigh, torso, n, flex);
    if (final) fair(side, flex, crease);
    folded = true;
  }
  if (final) innerThighs(v, rig, size, folded ? 'fold' : 'guard');
  // In bilateral flexion the two leg corrections can collapse several
  // abdominal rows into one ridge. Re-span the wall between pelvis and ribs
  // along the material coordinate, preserving lateral displacement.
  const load = final
    ? MathUtils.smoothstep(bilateral, -0.48, -0.11) *
      MathUtils.smoothstep(rig.prepared.model.settings.lowerFold, 0.035, 0.16)
    : 0;
  if (load) {
    let rows = wallRows.get(chart);
    if (!rows) {
      rows = [];
      const ends: number[] = [];
      for (let i = 0; i < chart.length; i += 3)
        if (
          Math.abs(chart[i]) < 0.205 &&
          chart[i + 2] > 0.048 &&
          Math.abs(chart[i + 1] - 0.15) > 0.095
        )
          ends.push(i);
      for (let i = 0; i < chart.length; i += 3) {
        const x = chart[i],
          y = chart[i + 1];
        if (chart[i + 2] <= 0.048 || y <= 0 || y >= 0.3 || Math.abs(x) >= 0.175) continue;
        const w =
          (1 - MathUtils.smoothstep(Math.abs(x), 0.08, 0.175)) *
          MathUtils.smoothstep(y, 0, 0.07) *
          (1 - MathUtils.smoothstep(y, 0.235, 0.3));
        const start = rows.length,
          t = y / 0.3;
        rows.push(i, w, Math.sin(Math.PI * t), 0);
        for (const h of [0, 0.3]) {
          const mark = rows.length;
          let sum = 0;
          for (const j of ends) {
            const d = ((x - chart[j]) / 0.06) ** 2 + ((chart[j + 1] - h) / 0.055) ** 2;
            if (d >= 1) continue;
            rows.push(j, (1 - d) ** 2);
            sum += (1 - d) ** 2;
          }
          if (!sum) {
            rows.length = start;
            break;
          }
          for (let k = mark + 1; k < rows.length; k += 2) rows[k] *= (h ? t : 1 - t) / sum;
          rows[start + 3] = rows.length;
        }
      }
      wallRows.set(chart, rows);
    }
    const front = rig
      .position('upperleg01.L')
      .sub(rig.position('upperleg01.R'))
      .cross(up)
      .normalize();
    const copy = v.slice();
    for (let k = 0; k < rows.length;) {
      const i = rows[k++],
        weight = load * rows[k++],
        arc = size * rows[k++],
        end = rows[k++];
      p.set(0, 0, 0);
      while (k < end) {
        const j = rows[k++],
          w = rows[k++];
        p.x += w * (copy[j] - copy[i]);
        p.y += w * (copy[j + 1] - copy[i + 1]);
        p.z += w * (copy[j + 2] - copy[i + 2]);
      }
      const rise = p.dot(up) - 0.013 * arc,
        depth = p.dot(front) + 0.041 * arc;
      p.fromArray(copy, i)
        .addScaledVector(up, weight * rise)
        .addScaledVector(front, weight * depth)
        .toArray(v, i);
    }
  }
  function compress(thigh: number[], torso: number[], n: Vector3, flex: number) {
    const load = new Map<number, number>();
    for (const i of torso) {
      for (const j of thigh) {
        p.set(v[i] - v[j], v[i + 1] - v[j + 1], v[i + 2] - v[j + 2]);
        const h = p.dot(n);
        if (h < -0.016 * size) continue;
        const r = p.lengthSq() - h * h;
        const d = h + padding * size - r / (0.082 * size);
        if (d <= 0 || r > 0.0064 * size * size) continue;
        load.set(i, Math.max(load.get(i) ?? 0, d));
        load.set(j, Math.max(load.get(j) ?? 0, d));
      }
    }
    const { adjacent, pairs } = rig.prepared.asset;
    const spread = new Map<number, number>();
    for (const [i, d] of load) {
      for (const j of adjacent[i / 3]) {
        const a = pairs[j] + pairs[j + 1] - i;
        spread.set(a, Math.max(spread.get(a) ?? 0, 0.64 * d));
      }
    }
    for (const [i, d] of spread) load.set(i, Math.max(load.get(i) ?? 0, d));
    for (const [i, d] of load) {
      const y = chart[i + 1];
      const fade =
        MathUtils.smoothstep(Math.abs(y), 0.112 - 0.095 * mass, 0.211 - 0.135 * mass) *
        (1 - MathUtils.smoothstep(Math.abs(y), 0.367, 0.44));
      p.fromArray(v, i)
        .addScaledVector(n, (y > 0 ? -0.23 : 0.77) * flex * fade * Math.min(d, 0.08 * size))
        .toArray(v, i);
    }
  }
  function fair(side: string, flex: number, crease: number) {
    const { adjacent, pairs } = rig.prepared.asset;
    // Spread pressure across the flexed abdominal wall and lateral hip.
    const region: number[] = [];
    for (let i = 0; i < v.length; i += 3) {
      const x = Math.abs(chart[i]),
        y = chart[i + 1],
        z = chart[i + 2];
      if (chart[i] > 0 !== (side === 'L')) continue;
      const cleft = Math.max(
        0,
        1 - (x / 0.04) ** 2 - ((y + 0.109) / 0.06) ** 2 - ((z + 0.02) / 0.057) ** 2,
      );
      const wall = Math.max(
        0,
        1 - ((y - 0.2) / (0.113 + 0.067 * mass)) ** 2 - ((x - 0.069) / 0.108) ** 2,
      );
      const seam = Math.max(0, 1 - ((y + 0.012) / 0.153) ** 2 - ((x - 0.15) / 0.089) ** 2);
      const axilla =
        1 - ((x - 0.155) / 0.045) ** 2 - ((y - 0.387) / 0.048) ** 2 - ((z + 0.016) / 0.066) ** 2;
      const w = Math.max(
        mass * flex * axilla,
        flex * cleft,
        MathUtils.smoothstep(z, 0.012, 0.064) * Math.max(flex * wall, crease * seam),
      );
      if (w > 0) region.push(i, w);
    }
    for (let pass = 0; pass < 9; pass++)
      for (let k = 0; k < region.length; k += 2) {
        const a = region[k],
          neighbors = adjacent[a / 3];
        p.set(0, 0, 0);
        for (const j of neighbors) {
          const b = pairs[j] + pairs[j + 1] - a;
          p.x += v[b] - v[a];
          p.y += v[b + 1] - v[a + 1];
          p.z += v[b + 2] - v[a + 2];
        }
        p.multiplyScalar((0.48 * region[k + 1]) / neighbors.length);
        v[a] += p.x;
        v[a + 1] += p.y;
        v[a + 2] += p.z;
      }
  }
}

// Blend the opposing surfaces together as the arm comes down. The same
// monotone field acts on both sides of the fold to preserve their order.
function compressAxilla(v: Float32Array, rig: Rig, side: string, scale: number) {
  const shoulder = rig.position('upperarm01.' + side);
  const collar = rig.position('clavicle.' + side);
  const down = rig.position('root').sub(collar).normalize();
  const arm = rig
    .position('lowerarm01.' + side)
    .sub(shoulder)
    .normalize();
  const { adipose, muscle, latMass } = rig.prepared.model.settings;
  const close =
    MathUtils.smoothstep(arm.dot(down), 0.83, 0.96) *
    (1 - MathUtils.smoothstep(latMass, 0.42, 0.85));
  if (!close) return;
  const inward = collar.sub(shoulder);
  inward.addScaledVector(down, -inward.dot(down)).normalize();
  const axis = arm.add(down).normalize();
  inward.addScaledVector(axis, -inward.dot(axis)).normalize();
  const center = shoulder.addScaledVector(inward, 0.036 * scale);
  const p = new Vector3();
  const strength = close * (0.32 + 0.05 * adipose + 0.04 * muscle);
  for (let i = 0; i < v.length; i += 3) {
    p.fromArray(v, i).sub(center).divideScalar(scale);
    const t = p.dot(axis);
    if (t < 0.052 || t > 0.233) continue;
    const d = p.dot(inward);
    const radius = p.lengthSq() - t * t;
    const w =
      MathUtils.smoothstep(t, 0.052, 0.101) *
      (1 - MathUtils.smoothstep(t, 0.166, 0.233)) *
      Math.exp(-radius / 0.0027);
    p.fromArray(v, i)
      .addScaledVector(inward, -strength * w * d * scale)
      .toArray(v, i);
  }
}
// Order both sides of the knee before restoring compressed volume.
export function shapeFolds(v: Float32Array, rig: Rig, scale: number) {
  const { chart } = rig.prepared.asset;
  const p = new Vector3();
  for (const side of ['L', 'R']) {
    compressAxilla(v, rig, side, scale);
    const knee = rig.position('lowerleg01.' + side);
    const up = rig
      .position('upperleg01.' + side)
      .sub(knee)
      .normalize();
    const down = rig
      .position('foot.' + side)
      .sub(knee)
      .normalize();
    // A full calf can meet the hamstring before the knee reaches 90 degrees.
    // The ordering test below leaves separated rows in place.
    const bend = MathUtils.smoothstep(up.dot(down), -0.4, 0.29);
    if (!bend) continue;
    const axis = up.clone().sub(down).normalize(),
      inside = up.add(down).normalize();
    for (let i = 0; i < v.length; i += 3) {
      const t = chart[i + 1] + 0.431;
      if (Math.abs(t) > 0.16 || chart[i] > 0 !== (side === 'L')) continue;
      p.fromArray(v, i).sub(knee);
      const d = p.dot(inside) / scale;
      const delta = t * 0.23 * scale - p.dot(axis);
      if (t * delta <= 0) continue;
      const weight =
        bend *
        MathUtils.smoothstep(d, -0.005, 0.032) *
        (1 - MathUtils.smoothstep(Math.abs(t), 0.083, 0.16));
      p.fromArray(v, i)
        .addScaledVector(axis, delta * weight)
        .toArray(v, i);
    }
  }
}
