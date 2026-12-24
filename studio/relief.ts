import { supportChest } from './chest.ts';
import { MathUtils, Vector3, type Quaternion } from 'three';
import type { Asset, Shape } from './types.ts';

const ramp = (t: number) => Math.max(0, Math.min(1, t));
import { reliefHeights, type Form } from './character/form.ts';
// Follow the actual surface normals of the subdivided skin under twist and
// flexion. A patch of the body passes the full-surface index of each point.
export function reliefMap(form: Form, triangles: Uint32Array, ids?: number[]) {
  const read = reliefHeights(form);
  const faces = triangles.map((i) => 3 * i);
  const normals = new Float32Array(3 * (ids?.length ?? form.points));
  return (v: Float32Array, s: Shape) => {
    const heights = read(s);
    normals.fill(0);
    for (let i = 0; i < faces.length; i += 3) {
      const a = faces[i],
        b = faces[i + 1],
        c = faces[i + 2];
      const x = v[b] - v[a],
        y = v[b + 1] - v[a + 1],
        z = v[b + 2] - v[a + 2];
      const u = v[c] - v[a],
        w = v[c + 1] - v[a + 1],
        h = v[c + 2] - v[a + 2];
      const nx = y * h - z * w,
        ny = z * u - x * h,
        nz = x * w - y * u;
      normals[a] += nx;
      normals[a + 1] += ny;
      normals[a + 2] += nz;
      normals[b] += nx;
      normals[b + 1] += ny;
      normals[b + 2] += nz;
      normals[c] += nx;
      normals[c + 1] += ny;
      normals[c + 2] += nz;
    }
    for (let j = 0; j < normals.length; j += 3) {
      const d = heights[ids ? ids[j / 3] : j / 3];
      if (!d) continue;
      const x = normals[j],
        y = normals[j + 1],
        z = normals[j + 2];
      const scale = d / (Math.sqrt(x * x + y * y + z * z) || 1);
      v[j] += x * scale;
      v[j + 1] += y * scale;
      v[j + 2] += z * scale;
    }
  };
}

// The crease pass can leave abrupt changes in curvature on the free surface.
// Build oriented one-rings once, outside the per-frame pose loop.
type Patch = WeakMap<
  Asset,
  {
    index: number;
    weight: number;
    ring: number[];
    normal: Vector3;
    step: number;
    side: number;
    mobility: number;
  }[]
>;
const caps: Patch = new WeakMap(),
  supported: Patch = new WeakMap(),
  thighs: Patch = new WeakMap();
export function fairChest(
  v: Float32Array,
  asset: Asset,
  s: Shape,
  q: Quaternion,
  loft: number[] = [],
) {
  const size = s.cupsize + 0.48 * s.projection;
  const strength =
    s.gender *
    Math.max(
      ramp((size - 0.5) / 0.65),
      0.88 * MathUtils.smoothstep(size, 0.3, 0.56) * (1 - MathUtils.smoothstep(size, 0.73, 0.88)),
    );
  if (!strength) return;
  const soften = strength * supportChest(v, asset, s, q);
  fair(v, asset, s.height / 170, caps, [strength, strength]);

  const p = new Vector3();
  for (let j = 0; j < loft.length; j += 4) {
    const i = loft[j];
    p.set(loft[j + 1], loft[j + 2], loft[j + 3]).applyQuaternion(q);
    v[i] += p.x;
    v[i + 1] += p.y;
    v[i + 2] += p.z;
  }
  if (soften) fair(v, asset, s.height / 170, supported, [soften, soften]);
}
export function fairThighs(v: Float32Array, asset: Asset, scale: number, bends: number[]) {
  const flex = bends.map((b) => MathUtils.smoothstep(b, -0.55, 0.12));
  if (flex[0] || flex[1]) fair(v, asset, scale, thighs, flex);
}
function fair(v: Float32Array, asset: Asset, scale: number, cache: Patch, strengths: number[]) {
  let points = cache.get(asset);
  if (!points) {
    const { chart, arrays } = asset;
    const { triangles } = arrays;
    points = [];
    const rings = new Map<number, number[]>();
    for (let i = 0; i < chart.length; i += 3) {
      const x = Math.abs(chart[i]),
        y = chart[i + 1],
        z = chart[i + 2];
      const guided = cache === supported;
      // Leave the hip fold, inner contact, hamstrings and knee anchored.
      const weight =
        cache === thighs
          ? ramp((x - 0.075) / 0.064) *
            ramp((y + 0.39) / 0.105) *
            ramp((-y - 0.04) / 0.08) *
            ramp((z + 0.032) / 0.076)
          : ramp((z - 0.076) / 0.045) *
            ramp((y - 0.294) / 0.036) *
            ramp(((guided ? 0.478 : 0.45) - y) / 0.06) *
            (1 -
              ramp((x - (guided ? 0.127 : 0.106)) / (guided ? 0.03 : 0.033)) *
                ramp((y - 0.35) / 0.032)) *
            (guided ? 1 : ramp((x - 0.024) / 0.035)) *
            ramp((0.176 - x) / 0.04);
      if (!weight) continue;
      const ring: number[] = [];
      rings.set(i, ring);
      const side = Number(chart[i] > 0),
        normal = new Vector3();
      points.push({
        side,
        index: i,
        weight,
        ring,
        normal,
        step: 0,
        mobility: 0,
      });
    }
    for (let t = 0; t < triangles.length; t += 3)
      for (let j = 0; j < 3; j++)
        rings
          .get(3 * triangles[t + j])
          ?.push(3 * triangles[t + ((j + 1) % 3)], 3 * triangles[t + ((j + 2) % 3)]);
    cache.set(asset, points);
  }
  const p = new Vector3(),
    u = new Vector3(),
    w = new Vector3(),
    sum = new Vector3(),
    cross = new Vector3();
  for (let pass = 0; pass < (cache === thighs ? 32 : 7); pass++) {
    // Use cotangent weights on irregular triangles. Cancel first-order
    // volume change on each side independently so a contact stays local.
    const flux = [0, 0],
      area = [0, 0];
    for (const point of points) {
      if (!strengths[point.side]) continue;
      const { index, ring, normal, weight } = point;
      p.fromArray(v, index);
      normal.setScalar(0);
      sum.setScalar(0);
      let total = 0,
        patch = 0;
      for (let j = 0; j < ring.length; j += 2) {
        u.fromArray(v, ring[j]).sub(p);
        w.fromArray(v, ring[j + 1]).sub(p);
        cross.crossVectors(u, w);
        const area2 = Math.max(cross.length(), 1e-6 * scale * scale);
        const dot = u.dot(w);
        const f = (w.lengthSq() - dot) / area2,
          g = (u.lengthSq() - dot) / area2;
        total += Math.abs(f) + Math.abs(g);
        patch += area2;
        sum.addScaledVector(u, f).addScaledVector(w, g);
        normal.add(cross);
      }
      total = Math.max(total, 1e-6);
      const size = normal.length();
      point.mobility = patch / total;
      normal.normalize();
      point.step = sum.dot(normal) / total;
      flux[point.side] += weight * size * point.step;
      area[point.side] += weight * size * point.mobility;
    }
    for (const { index, normal, weight, step, mobility, side } of points)
      if (strengths[side])
        p.fromArray(v, index)
          .addScaledVector(
            normal,
            0.65 *
              strengths[side] *
              weight *
              (step - (mobility * flux[side]) / Math.max(area[side], 1e-18)),
          )
          .toArray(v, index);
  }
}
