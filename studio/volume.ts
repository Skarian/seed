import { fairThighs } from './relief.ts';
import { relaxSkin } from './strain.ts';
import { Box3, MathUtils, Quaternion, Triangle, Vector3 } from 'three';
import type { Shape, Rig, Prepared } from './types.ts';

// Integrate the signed volume swept by each moving triangle. Its oriented
// area varies quadratically over a linear step. The end-point average minus
// one sixth of the quadratic coefficient gives the exact time integral.
export function flux(
  before: Float32Array,
  after: Float32Array,
  faces: Uint32Array,
  area: Float32Array,
) {
  area.fill(0);

  for (let t = 0; t < faces.length; t += 3) {
    const a = faces[t],
      b = faces[t + 1],
      c = faces[t + 2];
    const ux = before[b] - before[a],
      uy = before[b + 1] - before[a + 1],
      uz = before[b + 2] - before[a + 2],
      vx = before[c] - before[a],
      vy = before[c + 1] - before[a + 1],
      vz = before[c + 2] - before[a + 2],
      px = after[b] - after[a],
      py = after[b + 1] - after[a + 1],
      pz = after[b + 2] - after[a + 2],
      qx = after[c] - after[a],
      qy = after[c + 1] - after[a + 1],
      qz = after[c + 2] - after[a + 2];
    const dx = px - ux,
      ex = qx - vx,
      dy = py - uy,
      ey = qy - vy,
      dz = pz - uz,
      ez = qz - vz;
    const nx = (uy * vz - uz * vy + (py * qz - pz * qy)) * 0.5 + (dy * ez - dz * ey) * (-1 / 6);
    const ny = (uz * vx - ux * vz + (pz * qx - px * qz)) * 0.5 + (dz * ex - dx * ez) * (-1 / 6);
    const nz = (ux * vy - uy * vx + (px * qy - py * qx)) * 0.5 + (dx * ey - dy * ex) * (-1 / 6);
    area[a] += nx;
    area[a + 1] += ny;
    area[a + 2] += nz;
    area[b] += nx;
    area[b + 1] += ny;
    area[b + 2] += nz;
    area[c] += nx;
    area[c + 1] += ny;
    area[c + 2] += nz;
  }
}

// Keep independently loaded sides separate. A common factor of six in
// both the swept volume and its derivative cancels in the correction.
export function volumeConstraint(
  chart: Float32Array,
  indices: ArrayLike<number>,
  support: boolean,
) {
  const active: number[] = [],
    triangles: number[] = [];
  const groups = new Int8Array(chart.length / 3).fill(-1);
  const side = new Float32Array(chart.length / 3);
  for (let i = 0; i < chart.length; i += 3) {
    const x = chart[i],
      y = chart[i + 1],
      z = chart[i + 2];
    if (Math.abs(x) > 0.26 || y < -0.34 || y > (support ? 0.16 : 0.5)) continue;
    active.push(i);
    groups[i / 3] = Number(x > 0) + 2 * (support || z < 0 ? 1 : y > 0.26 ? 2 : 0);
    side[i / 3] = Math.tanh(x / 0.055);
  }
  for (let t = 0; t < indices.length; t += 3) {
    const a = indices[t],
      b = indices[t + 1],
      c = indices[t + 2];
    if (groups[a] >= 0 || groups[b] >= 0 || groups[c] >= 0) triangles.push(3 * a, 3 * b, 3 * c);
  }
  const faces = Uint32Array.from(triangles),
    area = new Float32Array(chart.length),
    direction = new Float32Array(chart.length);
  const error = new Float64Array(6),
    slope = new Float64Array(6);
  function project(before: Float32Array, after: Float32Array, limit: number) {
    for (let pass = 0; pass < 3; pass++) {
      flux(before, after, faces, area);
      error.fill(0);
      slope.fill(0);
      for (const i of active) {
        const g = groups[i / 3];
        for (let j = i; j < i + 3; j++) {
          error[g] += (after[j] - before[j]) * area[j];
          slope[g] += direction[j] * area[j];
        }
      }
      let largest = 0;
      for (let g = 0; g < 6; g++) {
        largest = Math.max(largest, Math.abs(error[g]));
        error[g] = slope[g] > 1e-5 ? MathUtils.clamp(-error[g] / slope[g], -limit, limit) : 0;
      }
      if (largest < 0.000003) break;
      for (const i of active) {
        const step = error[groups[i / 3]];
        after[i] += direction[i] * step;
        after[i + 1] += direction[i + 1] * step;
        after[i + 2] += direction[i + 2] * step;
      }
    }
  }
  const copy = new Float32Array(chart.length);
  function seat(
    v: Float32Array,
    s: Shape,
    plane: number,
    root: Vector3,
    pressure?: number,
    transfer = 0,
    lateral = new Vector3(1, 0, 0),
  ) {
    copy.set(v);
    const scale = s.height / 170;
    const coarse = pressure !== undefined;
    for (const i of active) {
      const h = (v[i + 1] - plane) / scale;
      const x = (v[i] - root.x) / scale,
        z = (v[i + 2] - root.z) / scale;
      const edge =
        (1 - MathUtils.smoothstep(Math.abs(x), 0.41, 0.43)) *
        (1 - MathUtils.smoothstep(Math.abs(z), coarse ? 0.215 : 0.195, coarse ? 0.305 : 0.215));
      const lift = 0.5 * (Math.hypot(h, 0.002) - h) * edge * (pressure ?? 1);
      const load = edge * (1 - MathUtils.smoothstep(h, 0.012, 0.122));
      const rim = coarse ? 0 : 0.78 * (1 - MathUtils.smoothstep(h, 0, 0.032));
      v[i + 1] += scale * (lift - rim * load * s.gluteSoft * (h + lift));
      // Only the perimeter can expand. Preserve the contact plane, central
      // attachment and the crease between the legs.
      const pad = load * Math.abs(side[i / 3]);
      // Load transfers across the pelvis during a lean. Let the loaded
      // pad spread outward and along the thigh before restoring its volume.
      const shift = transfer * pad * scale * s.gluteSoft;
      const forward = 0.014 * side[i / 3];
      v[i] += shift * (0.021 * lateral.x - forward * lateral.z);
      v[i + 2] += shift * (0.021 * lateral.z + forward * lateral.x);
      direction[i] = pad * Math.tanh((x - 0.068 * side[i / 3]) / 0.067);
      direction[i + 2] = pad * Math.tanh((z + 0.03) / 0.08);
    }
    project(copy, v, 0.008 * scale);
  }
  return { seat, project, direction, active, groups };
}

const skin = new WeakMap<Float32Array, ReturnType<typeof volumeConstraint>>();
export function skinVolume(rig: Rig, seat = false) {
  const cache = seat ? supports : skin;
  const { chart, arrays } = rig.prepared.asset;
  let solver = cache.get(chart);
  if (!solver) {
    solver = volumeConstraint(chart, arrays.triangles, seat);
    cache.set(chart, solver);
  }
  return solver;
}
export function conserveTissue(
  rig: Rig,
  before: Float32Array,
  after: Float32Array,
  masks: Float32Array,
  scale: number,
  stage: 'gravity' | 'contact' | 'folds' = 'gravity',
) {
  const { chart } = rig.prepared.asset;
  const solver = skinVolume(rig);
  // A broad, smooth correction follows the local trunk frame rather than
  // inflating individual triangles in the folds.
  const axes = ['spine03', 'root', 'spine02'].map((bone, k) =>
    new Vector3(0, 0, k === 1 ? -1 : 1).transformDirection(rig.nodes[bone].matrixWorld),
  );
  const { direction, groups, active } = solver;
  const lateral = new Vector3(1, 0, 0).transformDirection(rig.nodes.root.matrixWorld);
  const hip = axes[1];
  const flex = ['R', 'L'].map((side) => {
    const leg = rig
      .position('lowerleg01.' + side)
      .sub(rig.position('upperleg01.' + side))
      .normalize();
    return MathUtils.smoothstep(-leg.dot(hip), 0.19, 0.94);
  });
  for (const i of active) {
    const k = groups[i / 3] >> 1;
    const axis = axes[k];
    if (stage === 'folds') {
      const x = chart[i],
        y = chart[i + 1],
        z = chart[i + 2];
      // Fold cleanup is most destructive in deep hip flexion. Return
      // the swept material to the free lateral hip and upper hamstring.
      const bend = flex[Number(x > 0)];
      const back = MathUtils.smoothstep(-z, 0, 0.065);
      const height = 1 - MathUtils.smoothstep(Math.abs(y + 0.072), 0.065, 0.234);
      const weight = height * back * MathUtils.smoothstep(Math.abs(x), 0, 0.052);
      const w = weight * (0.25 + 0.75 * bend);
      const outer =
        height *
        MathUtils.smoothstep(Math.abs(x), 0.088, 0.17) *
        (1 - MathUtils.smoothstep(z, 0, 0.091));
      const spread =
        Math.sign(x) * (0.38 * w * Math.tanh((Math.abs(x) - 0.078) / 0.063) + 0.81 * outer * bend);
      direction[i] = w * hip.x + lateral.x * spread;
      direction[i + 1] = w * hip.y + lateral.y * spread;
      direction[i + 2] = w * hip.z + lateral.z * spread;
      continue;
    }
    const mid = MathUtils.smoothstep(Math.abs(chart[i]), 0, 0.042);
    const delta =
      stage === 'contact'
        ? Math.hypot(
            after[i] - before[i],
            after[i + 1] - before[i + 1],
            after[i + 2] - before[i + 2],
          ) / scale
        : 0;
    const free = 1 - MathUtils.smoothstep(delta, 0.002, 0.023);
    const w = masks[4 * (i / 3) + k] * mid * free;
    direction[i] = w * axis.x;
    direction[i + 1] = w * axis.y;
    direction[i + 2] = w * axis.z;
  }
  solver.project(
    before,
    after,
    (stage === 'folds' ? 0.006 : stage === 'contact' ? 0.003 : 0.009) * scale,
  );
}

const supports = new WeakMap<Float32Array, ReturnType<typeof volumeConstraint>>();
export function supportVolume(
  rig: Rig,
  v: Float32Array,
  shape: Shape,
  seat: number | null,
  bottom: number,
  supine: number,
) {
  if (seat === null && supine === 0) return;
  const plane = seat ?? bottom + (shape.height / 170) * supine * (0.006 + 0.03 * shape.gluteSoft);
  const solver = skinVolume(rig, true);
  const root = rig.position('root');
  const lateral = rig
    .position('upperleg01.L')
    .sub(rig.position('upperleg01.R'))
    .setY(0)
    .normalize();
  const lean =
    seat === null ? 0 : (rig.position('neck01').sub(root).dot(lateral) * 170) / shape.height;
  solver.seat(
    v,
    shape,
    plane,
    root,
    seat === null ? supine : 1,
    MathUtils.clamp(lean * 3, -0.55, 0.55),
    lateral,
  );
}

// Close the waist cut with a fan about its moving centroid. Tetrahedra
// sharing that origin have zero volume on the cap, and the two regions
// add to the closed mesh volume even when the waist is twisted.
function partition({ chart, arrays }: Prepared['asset']) {
  const faces: number[][] = [[], []];
  const waist: number[] = [];
  const weights = new Float32Array(chart.length / 3);
  const lower = new Uint8Array(weights.length);
  const ramp = MathUtils.smoothstep;
  for (let i = 0; i < chart.length; i += 3) {
    const x = Math.abs(chart[i]),
      y = chart[i + 1],
      z = chart[i + 2];
    if (x < 0.26 && y < 0.17) {
      lower[i / 3] = 1;
      if (y > 0.155) waist.push(i);
      const outer = ramp(x, 0.063, 0.137);
      const rear = ramp(-z, 0, 0.07) * ramp(x, 0.014, 0.065);
      const thigh = (1 - ramp(y, -0.28, -0.202)) * ramp(x, 0.042, 0.107);
      const crease = ramp(z, 0, 0.045) * (1 - ramp(Math.abs(y + 0.054), 0.053, 0.126));
      const lap = ramp(z, 0.045, 0.09) * (1 - ramp(x, 0.094, 0.137)) * ramp(y, -0.29, -0.215);
      weights[i / 3] =
        (1 - lap) *
        (1 - crease) *
        Math.max(outer, rear, thigh) *
        ramp(y, -0.422, -0.31) *
        (1 - ramp(y, 0.055, 0.15));
    } else {
      const back = (1 - ramp(x, 0.14, 0.196)) * (1 - ramp(z, -0.044, 0.011));
      // Stop before the elbow crease, which can close completely in flexion.
      const arm = ramp(x, 0.199, 0.24) * (1 - ramp(x, 0.26, 0.302)) * ramp(y, 0.31, 0.39);
      const shoulder = ramp(y, 0.411, 0.47) * ramp(x, 0.062, 0.125) * (1 - ramp(x, 0.232, 0.284));
      weights[i / 3] =
        Math.max(back, arm, shoulder) * ramp(y, 0.19, 0.26) * (1 - ramp(y, 0.46, 0.54));
    }
  }
  const t = arrays.triangles;
  for (let j = 0; j < t.length; j += 3) {
    const a = t[j],
      b = t[j + 1],
      c = t[j + 2];
    faces[lower[a] * lower[b] * lower[c]].push(3 * a, 3 * b, 3 * c);
  }
  const regions = faces.map((f) => Uint32Array.from(f));
  const area = new Float32Array(chart.length);
  const origin = new Vector3(),
    a = new Vector3(),
    b = new Vector3(),
    c = new Vector3(),
    n = new Vector3();
  function measure(v: Float32Array) {
    origin.set(0, 0, 0);
    for (const i of waist) origin.add(a.fromArray(v, i));
    origin.divideScalar(waist.length);
    area.fill(0);
    return regions.map((list) => {
      let volume = 0;
      for (let j = 0; j < list.length; j += 3) {
        a.fromArray(v, list[j]).sub(origin);
        b.fromArray(v, list[j + 1]).sub(origin);
        c.fromArray(v, list[j + 2]).sub(origin);
        n.crossVectors(b.sub(a), c.sub(a));
        volume += a.dot(n);
        for (let k = j; k < j + 3; k++) {
          const i = list[k];
          area[i] += n.x;
          area[i + 1] += n.y;
          area[i + 2] += n.z;
        }
      }
      return volume / 6;
    });
  }
  const direction = area.slice(),
    scratch = area.slice();
  const movable = weights.reduce<number[]>((list, w, i) => {
    if (w > 0) list.push(i * 3);
    return list;
  }, []);
  return { measure, weights, area, lower, direction, scratch, movable };
}
const layouts = new WeakMap<Float32Array, ReturnType<typeof partition>>();
const standing = new WeakMap<Prepared, number[]>();
export function bindVolume(prepared: Prepared, v: Float32Array) {
  const { chart } = prepared.asset;
  let layout = layouts.get(chart);
  if (!layout) {
    layout = partition(prepared.asset);
    layouts.set(chart, layout);
  }
  standing.set(prepared, layout.measure(v));
}
export function recoverVolume(rig: Rig, v: Float32Array, seat: number | null) {
  const { prepared } = rig;
  const layout = layouts.get(prepared.asset.chart),
    target = standing.get(prepared);
  if (!layout || !target) return;
  const scale = prepared.model.settings.height / 170;
  const { weights, lower, area, measure, direction, scratch, movable } = layout;
  const volume = measure(v),
    slope = [0, 0];
  // Average normals across neighbouring rings so adjacent triangles move
  // together even at tightly compressed folds.
  const { adjacent, pairs } = prepared.asset;
  for (const i of movable) {
    const length = Math.max(1e-9, Math.hypot(area[i], area[i + 1], area[i + 2]));
    for (let k = i; k < i + 3; k++) direction[k] = area[k] / length;
  }
  for (let pass = 0; pass < 4; pass++) {
    const src = pass % 2 ? scratch : direction,
      dst = pass % 2 ? direction : scratch;
    for (const i of movable) {
      const edges = adjacent[i / 3];
      let x = src[i],
        y = src[i + 1],
        z = src[i + 2];
      for (const j of edges) {
        const n = pairs[j] + pairs[j + 1] - i;
        x += src[n];
        y += src[n + 1];
        z += src[n + 2];
      }
      dst[i] = x / (1 + edges.length);
      dst[i + 1] = y / (1 + edges.length);
      dst[i + 2] = z / (1 + edges.length);
    }
  }
  for (const i of movable) {
    const floor = lower[i / 3] && seat !== null ? seat : 0;
    const magnitude = Math.max(0.65, Math.hypot(direction[i], direction[i + 1], direction[i + 2]));
    const w =
      (weights[i / 3] * MathUtils.smoothstep((v[i + 1] - floor) / scale, 0.013, 0.077)) / magnitude;
    for (let k = i; k < i + 3; k++) {
      direction[k] *= w;
      slope[lower[i / 3]] += (area[k] * direction[k]) / 6;
    }
  }
  // A fixed 18 mm ceiling leaves large builds short of their resting volume
  // under deep flexion. Scale the available travel by regional thickness
  // (volume / mobile area), bounded even when the support masks collapse.
  // In shallow hip flexion keep the smaller clearance envelope by the
  // lap and forearms. Deep flexion moves tissue to the rear and outer thigh.
  const up = rig.position('spine03').sub(rig.position('root')).normalize();
  const bends = ['R', 'L'].map((side) => {
    const knee = rig.position('lowerleg01.' + side);
    const hip = rig.position('upperleg01.' + side);
    return knee.sub(hip).normalize().dot(up);
  });
  const { hips, adipose } = prepared.model.settings;
  const room = 1 - MathUtils.smoothstep(hips, 0, 0.42);
  const capacity =
    0.018 +
    (0.026 + 0.009 * adipose) * MathUtils.smoothstep(Math.max(...bends), -0.3 - 0.5 * room, -0.09);
  const fraction = 0.19 + 0.035 * adipose;
  const limits: number[] = [];
  const shift = volume.map((n, k) => {
    const mobile = Math.max(1e-6, slope[k]);
    const limit = MathUtils.clamp((fraction * target[k]) / mobile, 0.018 * scale, capacity * scale);
    limits.push(limit);
    const step = (target[k] - n) / mobile;
    return MathUtils.clamp(step, -0.018 * scale, limit);
  });
  for (let pass = 0; pass < 2; pass++) {
    for (const i of movable) {
      const amount = shift[lower[i / 3]];
      for (let k = i; k < i + 3; k++) v[k] += amount * direction[k];
    }
    if (pass || Math.max(...shift) < 0.014 * scale) break;
    // The first-order estimate overshoots as the surface expands. Use a
    // secant step along the same smoothed directions to remove the excess.
    measure(v).forEach((n, k) => {
      const change = n - volume[k];
      const step = shift[k];
      shift[k] =
        step > 0.014 * scale && change > 1e-8
          ? MathUtils.smoothstep(step / scale, 0.014, 0.018) *
            MathUtils.clamp((step * (target[k] - n)) / change, -step, limits[k] - step)
          : 0;
    });
  }
  fairThighs(v, prepared.asset, scale, bends);
}
// Cache the material coordinates independently of the current build. Displacements
// are cold-started for each pose, including when the timeline runs backwards.
const lateralCache = new WeakMap<Float32Array, ReturnType<typeof lateralLayout>>();
function lateralLayout({ asset }: Prepared) {
  const {
    chart,
    dominant,
    arrays: { triangles },
  } = asset;
  const count = chart.length / 3;
  const sides = [0, 1].map(() => ({
    arm: [] as number[],
    body: [] as number[],
    fold: [] as number[],
    rear: [] as number[],
    outerHip: [] as number[],
    groin: [] as number[],
    crease: [] as number[],
    tips: Array.from({ length: 5 }, () => [] as number[]),
    flank: [] as number[],
    lap: [] as number[],
    hinges: [] as number[],
  }));
  const kinds = new Uint8Array(count),
    group = new Uint8Array(count),
    weight = new Float32Array(count);
  const spread = new Float32Array(count),
    thigh = new Float32Array(count);
  const membership = new Int8Array(count);
  const hinges = new Map<number, number>();
  for (let q = 0; q < count; q++) {
    const i = q * 3,
      x = Math.abs(chart[i]),
      y = chart[i + 1],
      z = chart[i + 2],
      side = Number(chart[i] < 0);
    const { arm, body, fold, groin } = sides[side];

    if (z > 0.002 && x < 0.221 && y > -0.422 && y < 0.34) {
      for (const id of [0, 1]) {
        const width = (id ? -1 : 1) * chart[i];
        const material = y + 0.075 - 0.043 * MathUtils.smoothstep(width, 0.02, 0.14);
        const outerHip = 1 - ((width - 0.142) / 0.085) ** 2 - ((y + 0.067) / 0.11) ** 2;
        if (outerHip > 0) sides[id].outerHip.push(i, outerHip);
        if (width > -0.12 && (material > 0 || width > -0.017)) sides[id].lap.push(i, material);
      }
    }
    const kind = /^(upperarm|lowerarm)/.test(dominant[q])
      ? 1
      : /^(wrist|metacarpal|finger)/.test(dominant[q])
        ? 2
        : 0;
    kinds[q] = kind;
    thigh[q] = MathUtils.smoothstep(-y, 0.07, 0.16) * (1 - MathUtils.smoothstep(-y, 0.39, 0.45));
    // Taper the compliant part of the flank before the central folds,
    // ribs and knee. The hand and arm retain the original gradient.
    if (!kind)
      spread[q] =
        MathUtils.smoothstep(z, -0.01, 0.065) *
        MathUtils.smoothstep(x, 0.075, 0.126) *
        MathUtils.smoothstep(y, -0.39, -0.265) *
        (1 - MathUtils.smoothstep(y, 0.145, 0.21));
    const tip = /^finger([1-5])-3\./.exec(dominant[q]);
    if (tip) sides[side].tips[Number(tip[1]) - 1].push(i);
    if (x >= 0.042 && y <= 0.445 && y >= -0.45) {
      (kind ? arm : body).push(i);
      membership[q] = kind === 2 ? 0 : (kind ? 1 : -1) * (side + 1);
    }
    const influence =
      1 - ((x - 0.16) / 0.065) ** 2 - ((y - 0.392) / 0.065) ** 2 - ((z + 0.016) / 0.076) ** 2;
    const rear =
      1 - ((x - 0.16) / 0.095) ** 2 - ((y - 0.392) / 0.115) ** 2 - ((z + 0.016) / 0.115) ** 2;
    if (influence > 0) fold.push(i, influence);
    if (rear > 0) sides[side].rear.push(i, rear);
    const crease =
      1 - ((x - 0.12) / 0.096) ** 2 - ((y + 0.044) / 0.132) ** 2 - ((z - 0.092) / 0.073) ** 2;
    if (crease > 0) groin.push(i, crease * MathUtils.smoothstep(x, 0.055, 0.087));
    // Two material rows straddle the inguinal crease. A pressure load
    // can reverse their order even when the opposite thigh is clear.
    const radius =
      ((x - 0.067) / 0.122) ** 2 + ((y + 0.122) / 0.126) ** 2 + ((z - 0.086) / 0.12) ** 2;
    if (!kind && radius < 1 && x > 0.014 && y < -0.015 && z > 0.042) {
      const d = ((x - 0.06) / 0.035) ** 2 + ((z - 0.1) / 0.038) ** 2;
      sides[side].crease.push(
        i,
        Math.max(0, 1 - d - ((y + 0.134) / 0.028) ** 2),
        Math.max(0, 1 - d - ((y + 0.084) / 0.028) ** 2),
        1 - radius,
        MathUtils.smoothstep(-y, 0.044, 0.14),
      );
    }
    group[q] = (kind ? 4 : y < 0.065 ? 2 : 0) + side;
    if (kind !== 2)
      weight[q] =
        MathUtils.smoothstep(x, 0.02, 0.094) *
        MathUtils.smoothstep(y, -0.44, -0.26) *
        (1 - MathUtils.smoothstep(y, 0.28, 0.367)) *
        (kind
          ? MathUtils.smoothstep(y, 0.14, 0.24)
          : 1 - MathUtils.smoothstep(z, 0.02, 0.104) * MathUtils.smoothstep(y, 0.13, 0.24));
  }
  const faces = Uint32Array.from(triangles, (i) => 3 * i);
  for (let j = 0; j < faces.length; j += 3) {
    const i = faces[j];
    if (
      Math.abs(Math.abs(chart[i]) - 0.16) > 0.026 ||
      Math.abs(chart[i + 1] - 0.392) > 0.024 ||
      Math.abs(chart[i + 2] + 0.016) > 0.048
    )
      continue;
    for (let k = 0; k < 3; k++) {
      const a = faces[j + k],
        b = faces[j + ((k + 1) % 3)],
        c = faces[j + ((k + 2) % 3)];
      const key = Math.min(a, b) * chart.length + Math.max(a, b),
        other = hinges.get(key);
      if (other !== undefined) sides[Number(chart[i] < 0)].hinges.push(a, b, c, other);
      else hinges.set(key, c);
    }
  }

  // Only triangles touching a displaced vertex contribute to its volume gradient.
  // Include four rings for the normal averaging stencil.
  const zone = new Set<number>();
  for (let i = 0; i < count; i++) if (weight[i]) zone.add(i * 3);
  for (let ring = 0; ring < 4; ring++) {
    for (const i of Array.from(zone)) {
      for (const e of asset.adjacent[i / 3]) {
        const j = asset.pairs[e] + asset.pairs[e + 1] - i;
        if (kinds[j / 3] !== 2) zone.add(j);
      }
    }
  }
  for (const side of sides) {
    for (const i of [...side.body, ...side.arm]) if (kinds[i / 3] !== 2) zone.add(i);
    for (const patch of [side.fold, side.rear, side.groin])
      for (let j = 0; j < patch.length; j += 2) zone.add(patch[j]);
  }
  const subset: number[] = [];
  for (let i = 0; i < faces.length; i += 3) {
    const a = faces[i],
      y = chart[a + 1];
    if (!kinds[a / 3] && y < 0.17 && y > -0.39 && Math.abs(chart[a]) > 0.04)
      sides[Number(chart[a] < 0)].flank.push(a, faces[i + 1], faces[i + 2]);
    if (zone.has(faces[i]) || zone.has(faces[i + 1]) || zone.has(faces[i + 2]))
      subset.push(faces[i], faces[i + 1], faces[i + 2]);
  }
  const mobile = Array.from(zone);
  const bridge: number[] = [],
    medial: number[] = [];
  const links = mobile.map((i) =>
    asset.adjacent[i / 3].map((e) => asset.pairs[e] + asset.pairs[e + 1] - i),
  );
  // Cache the material Laplacian over the shared skin between the two hips.
  for (const [j, i] of mobile.entries()) {
    if (kinds[i / 3]) continue;
    const w =
      (1 - MathUtils.smoothstep(Math.abs(chart[i]), 0.035, 0.135)) *
      (1 - MathUtils.smoothstep(Math.abs(chart[i + 1] + 0.131), 0.032, 0.095)) *
      MathUtils.smoothstep(chart[i + 2], -0.065, -0.012);
    if (!w) continue;
    const delta = new Vector3();
    for (const k of links[j]) delta.add(new Vector3().fromArray(chart, k));
    delta.multiplyScalar(-1 / links[j].length).add(new Vector3().fromArray(chart, i));
    medial.push(i, w);
    bridge.push(j, w, delta.x, delta.y, delta.z);
  }
  return {
    bridge,
    medial,
    heads: new Int32Array(128 * 128),
    next: new Int32Array(count),
    outer: new Float64Array(128 * 128),
    frontier: new Uint32Array(count),
    pending: new Uint32Array(count),
    mark: new Uint8Array(count),
    membership,
    spread,
    thigh,
    sides,
    kinds,
    group,
    weight,
    faces: Uint32Array.from(subset),
    mobile,
    links,
    area: new Float32Array(chart.length),
    direction: new Float32Array(chart.length),
    work: new Float32Array(chart.length),
    twist: new Float32Array(count),
    push: new Float32Array(count),
    vertical: new Float32Array(count),
  };
}

// Separate adducted arms from the body in the shoulder frame. The hand is
// rigid. Compression is shared higher on the arm and carried into free skin.
export function lateralContact(
  v: Float32Array,
  rig: Rig,
  scale: number,
  initial: Float32Array,
  pressure?: Map<number, number>,
  moving?: (distance: number) => void,
) {
  const { prepared } = rig,
    { asset, model } = prepared,
    { chart, pairs, adjacent } = asset;
  let layout = lateralCache.get(chart);
  if (!layout) {
    layout = lateralLayout(prepared);
    lateralCache.set(chart, layout);
  }
  const {
    sides,
    kinds,
    group,
    weight,
    faces,
    area,
    direction,
    work,
    push: lateral,
    vertical,
    mobile,
    links,
  } = layout;
  const { heads, next, outer, frontier, pending, mark, membership } = layout;
  const axis = rig.position('upperarm01.L').sub(rig.position('upperarm01.R')).normalize();
  // A twisted ribcage no longer supplies a separating axis for the pelvis.
  // Fade to the existing support constraints before the arm crosses the lap.
  const pelvic = rig.position('upperleg01.L').sub(rig.position('upperleg01.R')).normalize();
  const aligned = MathUtils.smoothstep(axis.dot(pelvic), 0.86, 0.94);
  const p = new Vector3(),
    q = new Vector3(),
    r = new Vector3(),
    s = new Vector3();
  const dir = new Vector3(0, 1, 0).applyQuaternion(
    rig.nodes.root.getWorldQuaternion(new Quaternion()),
  );
  dir.addScaledVector(axis, -axis.dot(dir)).normalize();
  const cell = 0.05 * scale;
  const cross = new Vector3().crossVectors(axis, dir);
  // Project onto the plane perpendicular to the separating axis. Leave one
  // cell around the perimeter so the neighbour search is always in range.
  const root = rig.position('root');
  const z0 = root.dot(cross);
  const twist = layout.twist;
  // Tilt the flank response around the spine. Use a smooth frame rather
  // than triangle normals, which can reverse in a compressed fold.
  const center = rig.position('spine03');

  const bin = (point: Vector3, plane: Vector3, y0: number) =>
    128 * Math.max(1, Math.min(126, 64 + Math.floor((point.dot(plane) - y0) / cell))) +
    Math.max(1, Math.min(126, 64 + Math.floor((point.dot(cross) - z0) / cell)));
  const relief = prepared.relief;
  let normalsReady = false;
  lateral.fill(0);
  function relaxPatch(patch: number[], power: number) {
    for (let j = 0; j < patch.length; j += 2) {
      const i = patch[j],
        list = adjacent[i / 3];
      for (let l = 0; l < 3; l++) {
        let sum = 0;
        for (const e of list) sum += v[pairs[e] + pairs[e + 1] - i + l];
        work[i + l] = v[i + l] + power * patch[j + 1] * 0.78 * (sum / list.length - v[i + l]);
      }
    }
    for (let j = 0; j < patch.length; j += 2) {
      const i = patch[j];
      for (let l = 0; l < 3; l++) v[i + l] = work[i + l];
    }
  }
  vertical.fill(0);
  let active = false;
  for (const [id, side] of ['L', 'R'].entries()) {
    const { arm, body, fold, rear, groin, hinges } = sides[id];
    const n = axis.clone().multiplyScalar(id ? -1 : 1);
    const origin = rig.position('upperarm01.' + side);
    const u = rig
      .position('lowerarm01.' + side)
      .sub(origin)
      .normalize();
    const down = rig.position('root').sub(origin).normalize();
    const leg = rig
      .position('lowerleg01.' + side)
      .sub(rig.position('upperleg01.' + side))
      .normalize();
    // When the upper arm swings forward, the axillary crease rolls under
    // the deltoid. Reduce the lateral contact threshold through that turn.
    const reach =
      aligned *
      MathUtils.smoothstep(u.dot(cross), 0.12, 0.46) *
      MathUtils.smoothstep(u.dot(n), 0.02, 0.2);
    // The axilla follows the shoulder even when pelvic twist disables flank contact.
    const back = MathUtils.smoothstep(-u.dot(cross), 0.65, 0.94);
    const shoulder = Math.max(
      back,
      MathUtils.smoothstep(u.dot(down), 0.5, 0.72) *
        MathUtils.smoothstep(-u.dot(cross), -0.02, 0.06),
    );
    const rearSwing = MathUtils.smoothstep(-u.dot(cross), 0.72, 0.9);
    const angle =
      aligned * MathUtils.smoothstep(u.dot(down), 0.12 - 0.06 * reach, 0.36 - 0.09 * reach);

    // The wrist can still sweep the flank while the upper arm points up.
    const wrist = rig.position('wrist.' + side);
    // Rotate the load only as the wrist rises from the hip to the ribs.
    // A low hand must still compress the thigh along the pelvic plane.
    wrist.sub(root);
    const lift = MathUtils.smoothstep(
      wrist.dot(q.subVectors(center, root).normalize()) / scale,
      0.02,
      0.09,
    );
    const reachHand = lift * aligned * MathUtils.smoothstep(wrist.dot(n) / scale, 0.115, 0.18);
    const lower = MathUtils.smoothstep(leg.dot(down), 0.16, 0.39);
    // A relaxed hand can still press the outside of a raised thigh.
    // Blend out before a forward reach hands the load to the lap.
    const hanging =
      (1 - lower) *
      (1 - reach) *
      (1 - lift) *
      aligned *
      MathUtils.smoothstep(wrist.dot(n) / scale, 0.12, 0.19) *
      MathUtils.smoothstep(u.dot(down), 0.55, 0.8);
    const lapWeight = reach * (1 - MathUtils.smoothstep(leg.dot(down), -0.16, 0.23));
    const hip = MathUtils.smoothstep(leg.dot(cross), 0.38, 0.8) * aligned;
    // The forearm bears down onto a raised thigh. Project that contact
    // along the torso rather than forcing the elbow past the outer thigh.
    for (const lap of [false, true]) {
      if (lap && !lapWeight) break;
      const plane = lap ? axis : dir,
        y0 = root.dot(plane);
      const normal = lap ? dir : n,
        push = lap ? vertical : lateral;
      let deepest = -1;
      // A forearm pressing the ribs shares the thorax frame even during
      // pelvic twist. Keep the pelvic gate for a low hand and the lap.
      const ribs = lap ? 0 : MathUtils.smoothstep(u.dot(down), 0.36, 0.57);
      if (lap || ribs || angle || shoulder || reachHand || pressure?.size) {
        heads.fill(-1);
        outer.fill(-Infinity);
        for (const j of body) {
          if (lap && chart[j + 1] > -0.09) continue;

          if (!lap) {
            const profile =
              MathUtils.smoothstep(chart[j + 1], -0.035, 0.085) *
              (1 - MathUtils.smoothstep(chart[j + 1], 0.225, 0.32));
            const pos = q.fromArray(v, j).sub(center);
            twist[j / 3] =
              lift *
              profile *
              0.8 *
              MathUtils.clamp((pos.dot(cross) - 0.03 * scale) / (0.21 * scale), -0.95, 0.95);
          }
          const key = bin(p.fromArray(v, j), plane, y0);
          next[j / 3] = heads[key];
          heads[key] = j;
          outer[key] = Math.max(outer[key], p.dot(normal));
        }
        for (const i of arm) {
          const key = bin(p.fromArray(v, i), plane, y0),
            at = p.dot(normal);
          const forearm =
            kinds[i / 3] === 1
              ? ribs *
                MathUtils.smoothstep(chart[i + 1], 0.03, 0.11) *
                (1 - MathUtils.smoothstep(chart[i + 1], 0.23, 0.31))
              : 0;
          const blend = lap
            ? lapWeight * (1 - MathUtils.smoothstep(chart[i + 1], 0.255, 0.34))
            : (kinds[i / 3] === 2
                ? Math.max(angle, reachHand)
                : Math.max(
                    angle,
                    forearm,
                    shoulder * MathUtils.smoothstep(chart[i + 1], 0.24, 0.3),
                  )) *
              (1 - MathUtils.smoothstep(chart[i + 1], 0.389, 0.414)) *
              MathUtils.smoothstep(p.sub(origin).dot(n) / scale, -0.134, -0.087);
          if (!blend) continue;
          const frac =
            kinds[i / 3] === 2
              ? 0
              : lap
                ? 0.4
                : 0.36 * MathUtils.smoothstep(chart[i + 1], 0.125, 0.29);
          const margin = lap
            ? 0.017 * scale
            : (0.008 +
                (kinds[i / 3] === 2 ? 0.002 : 0) +
                0.011 * model.settings.muscle * MathUtils.smoothstep(chart[i + 1], 0.18, 0.29)) *
              scale;
          const extent = !lap && kinds[i / 3] === 2 ? margin + 0.045 * scale : margin;
          for (let row = key - 128; row <= key + 128; row += 128)
            for (let k = row - 1; k <= row + 1; k++) {
              if (outer[k] < at - extent) continue;
              for (let j = heads[k]; j !== -1; j = next[j / 3]) {
                const dx = v[i] - v[j],
                  dy = v[i + 1] - v[j + 1],
                  dz = v[i + 2] - v[j + 2];
                const gap = dx * normal.x + dy * normal.y + dz * normal.z;
                if (gap > extent || gap < -0.135 * scale) continue;
                const radial = dx * dx + dy * dy + dz * dz - gap * gap;
                if (radial > cell * cell) continue;
                const sideLoad = lap ? 0 : hanging * layout.thigh[j / 3];
                const influence =
                  blend *
                  (forearm > angle
                    ? MathUtils.lerp(
                        angle / forearm,
                        1,
                        MathUtils.smoothstep(chart[j + 1], 0.035, 0.13),
                      )
                    : 1) *
                  (lap
                    ? MathUtils.smoothstep(-chart[j + 1], 0.09, 0.18)
                    : lower +
                      sideLoad +
                      (1 - lower) * MathUtils.smoothstep(chart[j + 1], 0.025, 0.105)) *
                  MathUtils.smoothstep(gap / scale, -0.135, -0.102);
                if (!influence) continue;
                const hand =
                  !lap && kinds[i / 3] === 2 ? MathUtils.smoothstep(-chart[j + 1], 0.04, 0.11) : 0;
                if (gap <= margin && (lap || Math.abs(chart[i] - chart[j]) > 0.07)) {
                  // Allow for the display subdivision smoothing small relief details.
                  const depth = (relief[i / 3] + relief[j / 3]) / scale;
                  deepest = Math.max(
                    deepest,
                    (-gap - radial / (0.045 * scale)) / scale +
                      0.004 * forearm * MathUtils.smoothstep(chart[j + 1], 0.09, 0.15) +
                      0.007 * hand +
                      (!lap && kinds[i / 3] === 2
                        ? lift * 0.004 * MathUtils.smoothstep(chart[j + 1], 0, 0.055)
                        : 0) +
                      depth * (0.75 + 0.25 * MathUtils.smoothstep(depth, 0.002, 0.006)) -
                      (1 - influence) * 0.05 +
                      (lap
                        ? 0
                        : reach * 0.01 +
                          0.004 *
                            (1 - reach) *
                            shoulder *
                            MathUtils.smoothstep(chart[i + 1], 0.25, 0.31)),
                  );
                }
                // Under deep compression the parabola can still exert pressure
                // at the search radius. Bring both force and slope to zero
                // before a pair leaves the neighbourhood.
                let overlap = margin - gap - radial / (0.095 * scale);

                // Measure pad depth along the same oblique axis used to displace
                // the flank. The tangential penalty brings pressure to zero at the edge.
                const turn = lap ? 0 : twist[j / 3];
                let fall = 1 - MathUtils.smoothstep(radial, 0.36 * cell * cell, cell * cell);
                if (turn && kinds[i / 3] === 2) {
                  const h =
                    (gap + turn * (dx * cross.x + dy * cross.y + dz * cross.z)) /
                    Math.sqrt(1 + turn * turn);
                  const tangent = radial + gap * gap - h * h;
                  const value = 0.011 * scale - h - tangent / (0.12 * scale);
                  const w = MathUtils.smoothstep(Math.abs(turn), 0, 0.24);
                  overlap =
                    Math.max(0, overlap) * fall * (1 - w) +
                    w *
                      Math.max(0, value) *
                      (1 - MathUtils.smoothstep(radial, 0.49 * cell * cell, cell * cell));
                  fall = 1;
                }
                if (overlap <= 0 || !fall) continue;
                // A passing fingertip can be behind the outermost thigh
                // while clear of the curved surface. Bound lateral travel
                // by the local tissue normal and tangential separation.
                if (hand) {
                  if (!normalsReady) {
                    flux(v, v, faces, area);
                    normalsReady = true;
                  }
                  q.fromArray(area, j).normalize();
                  const height = q.x * dx + q.y * dy + q.z * dz;
                  const tangent2 = radial + gap * gap - height * height;
                  const cap =
                    (0.008 * scale - height - tangent2 / (0.075 * scale)) /
                    Math.max(0.65, q.dot(normal));
                  // Keep half the shoulder-axis estimate as a guard against
                  // oblique fingers passing between coarse thigh samples.
                  overlap -= 0.5 * hand * Math.max(0, overlap - Math.max(0, cap));
                }
                // Cap the extra indentation. Deep conflicts require a shoulder edit.
                let move = overlap * influence * fall;
                if (sideLoad)
                  move = Math.min(move, Math.max(0.028 * scale, lower * overlap * blend * fall));
                push[i / 3] = Math.max(push[i / 3], move * frac);
                push[j / 3] = Math.min(push[j / 3], -move * (1 - frac));
              }
            }
        }
      }
      // The leading edge of a swinging arm can pass between vertex samples.
      // Ease in the first fraction of pressure before that edge reaches the ribs.
      const lead = 0.0035 * MathUtils.smoothstep(Math.abs(u.dot(cross)), 0.065, 0.18);
      const alpha = lap
        ? MathUtils.smoothstep(deepest, -0.014, 0.004)
        : 0.18 * MathUtils.smoothstep(deepest, -lead, 0.00072) +
          0.82 * MathUtils.smoothstep(deepest, 0, 0.004);
      // A sharp reversal at the root can occur even when the rest of the arm clears.
      const close = reach * MathUtils.smoothstep(deepest, -0.035, -0.012);
      let worst = -1;
      let amount = lap ? alpha : Math.max(alpha, close * 0.65);
      for (let j = 0; !lap && j < hinges.length; j += 4) {
        p.fromArray(v, hinges[j]);
        q.fromArray(v, hinges[j + 1]).sub(p);
        r.fromArray(v, hinges[j + 2])
          .sub(p)
          .cross(q)
          .normalize();
        s.fromArray(v, hinges[j + 3])
          .sub(p)
          .cross(q)
          .normalize();
        worst = Math.max(worst, r.dot(s));
        amount = Math.max(
          amount,
          MathUtils.smoothstep(r.dot(s), 0.93 - 0.63 * reach, 0.97 - 0.11 * close),
        );
      }
      // Hinge normals coincide as the local skin folds back on itself.
      // Even a large backward swing can leave a healthy fold unchanged.
      const roll = rearSwing * MathUtils.smoothstep(worst, -0.73, 0.03);
      amount = Math.max(amount, roll);
      const recovering = !lap && pressure?.size && body.some((i) => pressure.has(i));
      if (!amount && (lap || !hip) && !recovering) continue;
      if (!active) initial.set(v);
      active = true;
      if (alpha || recovering) {
        // Bound displacement gradients without pulling the two surfaces back together.
        for (const list of [arm, body]) {
          const sign = list === arm ? 1 : -1;
          // Only propagate from vertices whose bound changed on the last pass.
          let size = 0;
          for (const i of list) if (push[i / 3]) frontier[size++] = i;
          const region = (id + 1) * sign;
          for (let pass = 0; pass < 5 && size; pass++) {
            let count = 0;
            for (let h = 0; h < size; h++) {
              const i = frontier[h],
                value = sign * push[i / 3];
              for (const e of adjacent[i / 3]) {
                const j = pairs[e] + pairs[e + 1] - i,
                  a = j / 3;
                if (membership[a] !== region || value <= sign * push[a]) continue;
                // Carry lateral compression around the front curve. The
                // tissue ahead of the contact shares the load before the
                // deepest point arrives. Confine deeper loads to keep the
                // crease free. Never relax the obstacle bound.
                const flank =
                  !lap && sign < 0
                    ? MathUtils.smoothstep(chart[j + 1], 0.005, 0.12) *
                      (1 - MathUtils.smoothstep(chart[j + 1], 0.235, 0.33)) *
                      MathUtils.smoothstep(value / scale, 0.006, 0.022)
                    : 0;
                const forward = lap
                  ? 0
                  : layout.spread[a] *
                    MathUtils.smoothstep(chart[j + 2] - chart[i + 2], -0.01, 0.01);
                const limit =
                  value -
                  Math.max(
                    0.18,
                    0.66 -
                      0.24 * lift * flank -
                      0.46 * forward * (1 - MathUtils.smoothstep(value / scale, 0.022, 0.055)),
                  ) *
                    p.fromArray(v, j).distanceTo(q.fromArray(v, i));
                if (limit <= sign * push[a]) continue;
                if (!mark[a]) {
                  mark[a] = 1;
                  pending[count++] = j;
                  work[j] = limit;
                } else work[j] = Math.max(work[j], limit);
              }
            }
            for (let h = 0; h < count; h++) {
              const j = pending[h];
              mark[j / 3] = 0;
              push[j / 3] = sign * work[j];
              frontier[h] = j;
            }
            size = count;
          }
          for (const i of list) {
            let move = push[i / 3] * alpha;
            if (pressure && !lap && sign < 0 && chart[i + 1] < 0.33) {
              const bound = Math.min(move, pressure.get(i) ?? 0);
              if (bound < -0.00015 * scale) pressure.set(i, bound);
              const residual = (move - bound) * MathUtils.smoothstep(-chart[i + 1], -0.33, -0.16);
              moving?.(residual);
              move -= residual;
              // Keep the instantaneous volume mask intact when no
              // residual is present, including partially engaged contact.
              push[i / 3] = Math.min(push[i / 3], move);
            }

            const turn = lap ? 0 : twist[i / 3];
            if (turn) {
              move /= Math.sqrt(1 + turn * turn);
              p.fromArray(v, i)
                .addScaledVector(cross, turn * move)
                .toArray(v, i);
            }
            v[i] += move * normal.x;
            v[i + 1] += move * normal.y;
            v[i + 2] += move * normal.z;
          }
        }
      }
      if (lap) continue;

      for (const patch of [fold, rear, groin]) {
        for (let pass = 0; pass < (patch === rear ? 25 : 15); pass++) {
          const power =
            patch === groin
              ? hip
              : patch === rear
                ? amount * roll
                : amount * (1 - roll) * (pass < 4 ? 1 : reach);
          if (!power) break;
          relaxPatch(patch, power);
        }
      }
    }
  }
  // Test the two material sheets in the plane that bisects the bent hip.
  // A skin fold can cross even when neither arm is near the lap.
  const spine = rig.position('spine02').sub(root).normalize();
  for (const [id, side] of ['L', 'R'].entries()) {
    const hip = rig.position('upperleg01.' + side);
    const leg = rig
      .position('lowerleg01.' + side)
      .sub(hip)
      .normalize();
    const bend = leg.dot(spine);
    const flex = MathUtils.smoothstep(bend, -0.94, -0.76);
    if (!flex) continue;
    const normal = spine.clone().sub(leg).normalize();
    const inside = leg.add(spine).normalize();
    const { lap } = sides[id];
    let count = 0,
      thighs = 0,
      minimum = Infinity,
      maximum = -Infinity;
    work.fill(0);
    for (let k = 0; k < lap.length; k += 2) {
      const i = lap[k],
        u = lap[k + 1];
      if (p.fromArray(v, i).sub(hip).dot(inside) <= 0) continue;
      const h = p.dot(normal);
      work[i + 1] = u;
      work[i + 2] = h;
      if (u > 0) {
        frontier[count++] = i;
        minimum = Math.min(minimum, h);
      } else {
        pending[thighs++] = i;
        maximum = Math.max(maximum, h);
      }
    }
    if (minimum >= maximum) continue;
    let peak = 0;
    for (let a = 0; a < count; a++) {
      const i = frontier[a];
      if (work[i + 2] >= maximum + 0.014 * scale) continue;
      for (let b = 0; b < thighs; b++) {
        const j = pending[b],
          diff = work[i + 1] - work[j + 1];
        if (diff <= 0.04) continue;
        const gap = work[i + 2] - work[j + 2];
        if (gap >= 0.014 * scale || gap < -0.19 * scale) continue;
        const radial =
          (v[i] - v[j]) ** 2 + (v[i + 1] - v[j + 1]) ** 2 + (v[i + 2] - v[j + 2]) ** 2 - gap * gap;
        const depth = 0.014 * scale - gap - radial / (0.1 * scale);
        if (depth <= 0) continue;
        const amount =
          depth *
          MathUtils.smoothstep(diff, 0.04, 0.11) *
          MathUtils.smoothstep(gap / scale, -0.19, -0.15);
        peak = Math.max(peak, amount);
        work[i] = Math.max(work[i], amount);
        work[j] = Math.max(work[j], amount);
      }
    }
    // Leave a shallow fold to the existing crease correction until the hip
    // closes further or the two sheets overlap by more than a skin row.
    const gain =
      flex *
      MathUtils.smoothstep(peak / scale, 0.008, 0.018) *
      Math.max(
        MathUtils.smoothstep(bend, -0.625, -0.46),
        MathUtils.smoothstep(peak / scale, 0.021, 0.065),
      );
    if (!gain) continue;
    if (!active) initial.set(v);
    active = true;
    // Carry the pressure one ring on the same side of the crease.
    for (let k = 0; k < lap.length; k += 2) {
      const i = lap[k],
        u = work[i + 1];
      if (!u) continue;
      let load = work[i];
      for (const e of adjacent[i / 3]) {
        const j = pairs[e] + pairs[e + 1] - i;
        if (u * work[j + 1] > 0 && work[j] > load)
          load = Math.max(load, work[j] - 0.4 * p.fromArray(v, i).distanceTo(q.fromArray(v, j)));
      }
      work[i + 2] =
        gain *
        MathUtils.smoothstep(p.fromArray(v, i).sub(hip).dot(inside) / scale, 0, 0.04) *
        MathUtils.smoothstep(Math.abs(u), 0, 0.045) *
        (u > 0 ? 0.55 : -0.45) *
        Math.min(load, 0.08 * scale);
    }
    for (let k = 0; k < lap.length; k += 2) {
      const i = lap[k],
        travel = work[i + 2];
      if (!travel) continue;
      p.fromArray(v, i).addScaledVector(normal, travel).toArray(v, i);
      // Restore swept volume on the free surface, away from the contact.
      lateral[i / 3] = Math.min(lateral[i / 3], -Math.abs(travel));
    }

    // A deep lap load can reverse the short skin rows beside the thigh.
    const outerRoll = gain * MathUtils.smoothstep(peak / scale, 0.025, 0.06);
    if (outerRoll) for (let pass = 0; pass < 12; pass++) relaxPatch(sides[id].outerHip, outerRoll);
  }
  // When one thigh passes the other, a same-height thigh constraint misses
  // the opposite groin. Separate in the pelvis frame before returning volume.
  const leftHip = rig.position('upperleg01.L'),
    rightHip = rig.position('upperleg01.R');
  const leftLeg = rig.position('lowerleg01.L').sub(leftHip).normalize(),
    rightLeg = rig.position('lowerleg01.R').sub(rightHip).normalize();
  const extension = 0.1 * (1 - MathUtils.smoothstep(leftLeg.distanceTo(rightLeg), 0.62, 1.12));
  const shear =
    MathUtils.smoothstep(
      Math.abs(p.copy(leftLeg).sub(rightLeg).dot(q.crossVectors(pelvic, spine).normalize())),
      0.19,
      0.73,
    ) *
    (1 - MathUtils.smoothstep(leftLeg.dot(pelvic) - rightLeg.dot(pelvic), 0.24, 0.62));
  let separation = 0;
  if (shear) {
    const mid = leftHip.lerp(rightHip, 0.5);
    for (const i of mobile) {
      if (kinds[i / 3]) continue;
      const x = chart[i],
        y = chart[i + 1];
      const w =
        shear *
        (1 - MathUtils.smoothstep(Math.abs(x), 0.064, 0.15)) *
        MathUtils.smoothstep(-y, 0.025, 0.095) *
        (1 - MathUtils.smoothstep(-y, 0.16 + extension, 0.29 + extension));
      if (!w) continue;
      const sign = x < 0 ? -1 : 1;
      const d = p.fromArray(v, i).sub(mid).dot(pelvic);
      const gap = 0.008 * MathUtils.smoothstep(Math.abs(x), 0, 0.018) * scale;
      const travel = w * sign * Math.max(0, gap - sign * d);
      if (!travel) continue;
      separation = Math.max(separation, Math.abs(travel));
      if (!active) initial.set(v);
      active = true;
      p.fromArray(v, i).addScaledVector(pelvic, travel).toArray(v, i);
      lateral[i / 3] = Math.min(lateral[i / 3], -Math.abs(travel));
    }
  }
  if (separation)
    for (let pass = 0; pass < 6; pass++)
      relaxPatch(layout.medial, MathUtils.smoothstep(separation / scale, 0, 0.006));
  if (!active) return false;
  // Pressure propagation stops at the arm boundary. Limit stretch across
  // that boundary before measuring the volume to redistribute.
  relaxSkin(v, prepared, 1.75);
  // Return each region's swept volume through uncompressed skin, preferentially
  // across the load. Blend the two trunk pressures through the waist.
  flux(initial, v, faces, area);
  direction.fill(0);
  work.fill(0);
  for (const i of mobile) {
    const a = i / 3;
    if (!weight[a]) continue;
    p.fromArray(area, i).normalize();
    p.addScaledVector(axis, -p.dot(axis) * (kinds[a] ? 0.35 : 0.86));
    p.multiplyScalar(
      weight[a] *
        (1 - MathUtils.smoothstep(Math.max(Math.abs(lateral[a]), Math.abs(vertical[a])), 0, 0.005)),
    ).toArray(direction, i);
  }
  for (let k = 0; k < 4; k++) {
    const src = k % 2 ? work : direction,
      dst = k % 2 ? direction : work;

    for (let j = 0; j < mobile.length; j++) {
      const i = mobile[j],
        list = links[j];
      let x = 0,
        y = 0,
        z = 0;
      for (let q = 0; q < list.length; q++) {
        const e = list[q];
        x += src[e];
        y += src[e + 1];
        z += src[e + 2];
      }
      dst[i] = x / list.length;
      dst[i + 1] = y / list.length;
      dst[i + 2] = z / list.length;
    }
  }
  // Diffusion can carry the return past its original mask. Keep
  // displaced volume out of the knee crease on a bent leg.
  for (const i of mobile)
    if (chart[i + 1] < -0.36)
      p.fromArray(direction, i)
        .multiplyScalar(MathUtils.smoothstep(chart[i + 1], -0.43, -0.36))
        .toArray(direction, i);
  // Release the lower row along the torso before returning volume.
  // Route the return away from the crease so it cannot re-close the fold.
  const up = rig.position('spine03').sub(root).normalize();
  let convergence = 0,
    compression = 0,
    displaced = false;
  for (const [id, side] of ['L', 'R'].entries()) {
    const leg = rig
      .position('lowerleg01.' + side)
      .sub(rig.position('upperleg01.' + side))
      .normalize();
    convergence += (id ? 1 : -1) * leg.dot(pelvic);
    const flex = MathUtils.smoothstep(leg.dot(up), -0.98, -0.78);
    // In deep flexion the skin wraps over the joint and torso height no longer measures row order.
    const axial = 1 - MathUtils.smoothstep(leg.dot(up), -0.71, -0.5);
    if (!flex || !axial) continue;
    const rows = sides[id].crease;
    let low = 0,
      high = 0,
      a = 0,
      b = 0;
    for (let j = 0; j < rows.length; j += 5) {
      const h = p.fromArray(v, rows[j]).sub(root).dot(up);
      low += h * rows[j + 1];
      high += h * rows[j + 2];
      a += rows[j + 1];
      b += rows[j + 2];
    }
    if (!a || !b) continue;
    const strain = (low / a - high / b) / scale;
    compression = Math.max(
      compression,
      MathUtils.smoothstep(leg.dot(up), -0.98, -0.86) *
        axial *
        MathUtils.smoothstep(strain, -0.018, -0.004),
    );
    const amount = 0.017 * flex * axial * MathUtils.smoothstep(strain, -0.008, 0.001);
    if (!amount) continue;
    displaced = true;
    for (let j = 0; j < rows.length; j += 5) {
      const i = rows[j],
        w = amount * rows[j + 3];
      p.fromArray(v, i)
        .addScaledVector(up, -scale * w * rows[j + 4])
        .toArray(v, i);
      p.fromArray(direction, i)
        .multiplyScalar(1 - MathUtils.smoothstep(w, 0.001, 0.009))
        .toArray(direction, i);
    }
  }
  // When the crease collapses, carry its rest curvature into the pelvic
  // frame. Allow more shortening along the trunk than across it. Never
  // undo the separation of the inner thighs. Include this in the volume solve.
  // A single raised leg can reverse row order on a stretched, open hip.
  // Only the approach of the two femurs compresses the shared strip.
  compression *= MathUtils.smoothstep(convergence, 0, 0.12);
  if (compression) {
    const { bridge } = layout;
    const front = new Vector3().crossVectors(pelvic, up).normalize();
    displaced = true;
    // Blend once so partial engagement is independent of iteration count.
    for (let t = 0; t < bridge.length; t += 5) {
      const i = mobile[bridge[t]];
      p.fromArray(v, i).toArray(area, i);
    }
    for (let pass = 0; pass < 8; pass++) {
      for (let t = 0; t < bridge.length; t += 5) {
        const j = bridge[t],
          i = mobile[j],
          ring = links[j];
        p.set(0, 0, 0);
        for (const k of ring) p.add(q.fromArray(v, k));
        p.multiplyScalar(1 / ring.length)
          .addScaledVector(pelvic, scale * 0.65 * bridge[t + 2])
          .addScaledVector(up, scale * 0.55 * bridge[t + 3])
          .addScaledVector(front, scale * 0.85 * bridge[t + 4])
          .sub(q.fromArray(v, i));
        const side = p.dot(pelvic);
        if (side * chart[i] <= 0) p.addScaledVector(pelvic, -side);
        q.addScaledVector(p, bridge[t + 1] * 0.75).toArray(work, i);
      }
      for (let t = 0; t < bridge.length; t += 5) {
        const i = mobile[bridge[t]];
        p.fromArray(work, i).toArray(v, i);
      }
    }
    for (let t = 0; t < bridge.length; t += 5) {
      const i = mobile[bridge[t]];
      p.fromArray(area, i).lerp(q.fromArray(v, i), compression).toArray(v, i);
      // Do not return displaced volume through the fold just opened.
      p.fromArray(direction, i)
        .multiplyScalar(1 - compression * bridge[t + 1])
        .toArray(direction, i);
    }
  }
  const vol = new Float64Array(6),
    der = new Float64Array(6);
  for (let pass = 0; pass < 4; pass++) {
    // Once the bulk of the displaced volume has returned, test the
    // fingertips against the curved thigh and abdomen instead of the shoulder axis.
    if (pass === 1)
      for (const { body, flank, tips } of sides) {
        let load = 0;
        for (const i of body) if (chart[i + 1] < -0.06) load = Math.max(load, -lateral[i / 3]);
        if (load <= 0.004 * scale) continue;
        const blend = MathUtils.smoothstep(load / scale, 0.004, 0.012);
        // Approximate the displayed Loop patch on the old vertices. Keep
        // the original indices so the load returns to the same material.
        work.set(v);
        for (const i of body) {
          if (chart[i + 1] > 0.21) continue;
          const ring = adjacent[i / 3];
          p.set(0, 0, 0);
          for (const e of ring) p.add(q.fromArray(v, pairs[e] + pairs[e + 1] - i));
          q.fromArray(v, i)
            .lerp(p.multiplyScalar(1 / ring.length), 0.45)
            .toArray(work, i);
        }
        const tri = new Triangle();
        let contacts = 0;
        const box = new Box3(),
          bounds = new Box3();
        for (const digit of tips) {
          box.makeEmpty();
          for (const i of digit) box.expandByPoint(p.fromArray(v, i));
          box.expandByScalar(0.019 * scale);
          let size = 0;
          for (let j = 0; j < flank.length; j += 3) {
            bounds.makeEmpty();
            for (let k = j; k < j + 3; k++) bounds.expandByPoint(p.fromArray(work, flank[k]));
            if (box.intersectsBox(bounds)) frontier[size++] = j;
          }
          for (const i of digit) {
            p.fromArray(v, i);
            let best = (0.019 * scale) ** 2,
              depth = 0;
            for (let k = 0; k < size; k++) {
              const j = frontier[k];
              tri.a.fromArray(work, flank[j]);
              tri.b.fromArray(work, flank[j + 1]);
              tri.c.fromArray(work, flank[j + 2]);
              tri.closestPointToPoint(p, q);
              const d = p.distanceToSquared(q);
              if (d >= best) continue;
              best = d;
              tri.getNormal(r);
              depth = s.subVectors(q, p).dot(r) + relief[flank[j] / 3] + 0.001 * scale;
              if (depth > 0) {
                q.toArray(area, contacts);
                r.toArray(area, contacts + 3);
              }
            }
            if (depth > 0) {
              area[contacts + 6] = depth;
              contacts += 7;
            }
          }
        }
        if (!contacts) continue;
        // Overlapping fingers share one displacement envelope. Blend their
        // normals so the direction does not jump at the nearest finger.
        for (const i of body) {
          if (chart[i + 1] >= 0.14) continue;
          p.fromArray(v, i);
          q.set(0, 0, 0);
          let amount = 0;
          for (let j = 0; j < contacts; j += 7) {
            const d = p.distanceToSquared(r.fromArray(area, j)) / (0.1 * scale) ** 2;
            if (d >= 1) continue;
            const l = area[j + 6] * (1 - d) ** 2;
            amount = Math.max(amount, l);
            q.addScaledVector(r.fromArray(area, j + 3), l * l * l);
          }
          if (!amount) continue;
          // Fade the fingertip correction into the rib cage before the
          // search boundary. The forearm still bears against the whole trunk.
          amount *= blend * (1 - MathUtils.smoothstep(chart[i + 1], 0.085, 0.14));
          p.addScaledVector(q.normalize(), -1.15 * amount).toArray(v, i);
          q.fromArray(direction, i)
            .multiplyScalar(1 - MathUtils.smoothstep(amount / scale, 0, 0.002))
            .toArray(direction, i);
        }
      }
    // The pelvic bridge and tip corrections can load very short edges
    // after the first stretch pass. Include their relaxation in the
    // remaining volume iterations, even when the initial flux cancels.
    if (pass === 1) relaxSkin(v, prepared, 1.2);
    if (pass || displaced) flux(initial, v, faces, area);
    vol.fill(0);
    der.fill(0);
    for (const i of mobile) {
      const g = group[i / 3];
      for (let k = i; k < i + 3; k++) {
        vol[g] += (v[k] - initial[k]) * area[k];
        der[g] += direction[k] * area[k];
      }
    }
    if (vol.every((x) => Math.abs(x) < 0.000002)) {
      if (!pass) continue;
      break;
    }
    for (let g = 0; g < 6; g++)
      vol[g] = MathUtils.clamp(vol[g] / Math.max(0.01, der[g]), -0.05 * scale, 0.05 * scale);
    for (const i of mobile) {
      const g = group[i / 3],
        side = g % 2,
        z = MathUtils.smoothstep(chart[i + 1], -0.016, 0.15);
      const change = g >= 4 ? vol[g] : vol[side] * z + vol[side + 2] * (1 - z);
      for (let k = i; k < i + 3; k++) v[k] -= direction[k] * change;
    }
  }
  return true;
}

// Radial equilibrium (r u')' = r u / length^2, u(end * h) = 0.
// Eliminate exterior annuli inwards. Outside a contiguous contact
// disc each ratio gives the free solution relative to the previous node.
export function indentation(depth: number, length: number, h: number, radius: number, end: number) {
  const ratio = new Float64Array(end + 1);
  for (let i = end - 1; i > 0; i--)
    ratio[i] = (i - 0.5) / (2 * i + i * (h / length) ** 2 - (i + 0.5) * ratio[i + 1]);
  const u = new Float64Array(end + 1);
  for (let i = 0; i <= end; i++) {
    const x = h * i,
      obstacle =
        i <= radius / h ? depth - radius + Math.sqrt(Math.max(0, radius * radius - x * x)) : 0;
    u[i] = Math.max(obstacle, i ? ratio[i] * u[i - 1] : 0);
  }
  return u;
}
