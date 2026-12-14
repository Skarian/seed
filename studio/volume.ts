import { fairThighs } from './relief.ts';
import { MathUtils, Vector3 } from 'three';
import type { Shape, Rig, Prepared } from './types.ts';

// Integrate the signed volume swept by each moving triangle. Its oriented
// area varies quadratically over a linear step. The end-point average minus
// one sixth of the quadratic coefficient gives the exact time integral.
function flux(before: Float32Array, after: Float32Array, faces: Uint32Array, area: Float32Array) {
  area.fill(0);
  const u = new Vector3(),
    v = new Vector3(),
    p = new Vector3(),
    q = new Vector3(),
    base = new Vector3(),
    n = new Vector3(),
    d = new Vector3();
  for (let t = 0; t < faces.length; t += 3) {
    const a = faces[t],
      b = faces[t + 1],
      c = faces[t + 2];
    base.fromArray(before, a);
    u.fromArray(before, b).sub(base);
    v.fromArray(before, c).sub(base);
    base.fromArray(after, a);
    p.fromArray(after, b).sub(base);
    q.fromArray(after, c).sub(base);
    n.crossVectors(u, v).add(d.crossVectors(p, q)).multiplyScalar(0.5);
    n.addScaledVector(d.crossVectors(p.sub(u), q.sub(v)), -1 / 6);
    for (let j = t; j < t + 3; j++) {
      const i = faces[j];
      area[i] += n.x;
      area[i + 1] += n.y;
      area[i + 2] += n.z;
    }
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
