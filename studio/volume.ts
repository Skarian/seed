import { MathUtils, Vector3 } from 'three';
import type { Shape, Rig } from './types.ts';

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
  function seat(v: Float32Array, s: Shape, plane: number, root: Vector3, pressure?: number) {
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
      direction[i] = pad * Math.tanh((x - 0.068 * side[i / 3]) / 0.067);
      direction[i + 2] = pad * Math.tanh((z + 0.03) / 0.08);
    }
    project(copy, v, 0.008 * scale);
  }
  return { seat, project, direction, active, groups };
}

const skin = new WeakMap<Float32Array, ReturnType<typeof volumeConstraint>>();
export function conserveTissue(
  rig: Rig,
  before: Float32Array,
  after: Float32Array,
  masks: Float32Array,
  scale: number,
  stage: 'gravity' | 'contact' | 'folds' = 'gravity',
) {
  const { chart, arrays } = rig.prepared.asset;
  let solver = skin.get(chart);
  if (!solver) {
    solver = volumeConstraint(chart, arrays.triangles, false);
    skin.set(chart, solver);
  }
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
  const { chart, arrays } = rig.prepared.asset;
  const plane = seat ?? bottom + (shape.height / 170) * supine * (0.006 + 0.03 * shape.gluteSoft);
  let solver = supports.get(chart);
  if (!solver) {
    solver = volumeConstraint(chart, arrays.triangles, true);
    supports.set(chart, solver);
  }
  solver.seat(v, shape, plane, rig.position('root'), seat === null ? supine : 1);
}
