import { supportChest, supportStrength } from './chest.ts';
import { MathUtils, Vector3, type Quaternion } from 'three';
import type { Asset, Shape } from './types.ts';

import { reliefScale, thighRelief, kneeRelief } from './leg-relief.ts';
const bell = (t: number) => Math.exp(-t * t);
const ramp = (t: number) => Math.max(0, Math.min(1, t));
function armRelief(x: number, y: number, z: number, front: number) {
  const radial = x - 0.218 + 0.89 * (y - 0.41);
  const delt = 0.008 * bell((radial - 0.048) / 0.052) * bell((y - 0.427) / 0.077) * bell(z / 0.066);
  const forearm =
    0.005 * bell((x - 0.395) / 0.054) * bell((y - 0.217) / 0.055) * bell((z - 0.081) / 0.053);
  // Follow the humerus, with the posterior muscle belly a little more proximal.
  const along = 0.69 * (x - 0.175) + 0.724 * (0.455 - y);
  const across = 0.724 * (x - 0.175) + 0.69 * (y - 0.455);
  const biceps =
    0.012 *
    bell((along - 0.165) / 0.081) *
    bell((across + 0.008) / 0.05) *
    ramp((z - 0.002) / 0.046);
  const triceps =
    0.009 * bell((along - 0.148) / 0.086) * bell((across - 0.009) / 0.05) * ramp(-z / 0.037);
  const insertion =
    0.0035 * bell((along - 0.118) / 0.025) * bell((across - 0.04) / 0.035) * bell(z / 0.047);
  // Deltopectoral groove follows the oblique anterior cap border.
  const groove = front * bell((x - 0.171 + 0.44 * (y - 0.436)) / 0.018) * bell((y - 0.445) / 0.049);
  return (
    1.4 * delt -
    0.006 * groove +
    forearm +
    ramp((x - 0.188) / 0.042) * ramp((0.218 - along) / 0.065) * (biceps + triceps - insertion)
  );
}
// Sculpt in material space at the subdivided resolution. Store the relief
// once, then follow the actual surface normals under twist and flexion.
export function reliefMap(chart: Float32Array, indices: Uint32Array) {
  const marks: number[] = [];
  const active = new Uint8Array(chart.length / 3);
  for (let i = 0; i < chart.length; i += 3) {
    const x = Math.abs(chart[i]),
      y = chart[i + 1],
      z = chart[i + 2];
    if (y < -0.883 || y > 0.622 || x > 0.474) continue;
    const front = ramp((z - 0.018) / 0.083),
      rear = ramp((-z - 0.008) / 0.072);
    const line = x - 0.043;
    // Paired rectus bellies, obliques and the inguinal transition.
    const wall = bell((y - 0.194) / 0.16) * bell(x / 0.118);
    const abs =
      bell((line + 0.008 * bell((y - 0.09) / 0.066)) / 0.041) *
      (bell((y - 0.264 + line * 0.23) / 0.026) +
        bell((y - 0.204 + line * 0.12) / 0.027) +
        0.93 * bell((y - 0.144 - line * 0.09) / 0.028) +
        0.66 * bell((y - 0.075 - line * 0.19) / 0.052));
    const oblique = bell((x - 0.112 - 0.19 * (y - 0.18)) / 0.034) * bell((y - 0.174) / 0.106);
    const hip = bell((y - 0.025 - 0.68 * (x - 0.072)) / 0.021) * bell((x - 0.12) / 0.057);
    const abdomen =
      front * (0.013 * abs + 0.009 * oblique - 0.004 * hip - 0.0035 * wall * bell(x / 0.014));
    // A curved inferior border and central groove separate the pectorals.
    const edge = 0.315 + 0.041 * bell((x - 0.175) / 0.055);
    const pec =
      front *
      bell((x - 0.076) / 0.106) *
      (0.022 * bell((y - 0.395) / 0.073) -
        0.006 * bell((y - edge) / 0.016) -
        0.014 * bell(x / 0.014) * bell((y - 0.39) / 0.078));
    // The medial clavicle turns forward and drops at the sternal notch.
    const arch =
      0.478 + 0.085 * x + 0.005 * bell((x - 0.053) / 0.04) - 0.003 * bell((x - 0.114) / 0.027);
    const collar =
      front *
      bell((x - 0.085) / 0.079) *
      (0.008 * bell((y - arch) / 0.013) - 0.004 * bell((y - arch - 0.023) / 0.021));
    const neck =
      ramp((z - 0.003) / 0.032) *
      bell((x - 0.025 - 0.285 * (y - 0.49)) / 0.012) *
      bell((y - 0.532) / 0.049) *
      0.0035;
    const blade =
      rear *
      bell((x - 0.1) / 0.062) *
      (0.005 * bell((y - 0.431 - 0.43 * (x - 0.078)) / 0.023) + 0.004 * bell((y - 0.384) / 0.055));
    const spine =
      rear *
      bell((y - 0.292) / 0.219) *
      (0.0038 * bell((x - 0.033) / 0.028) - 0.0035 * bell(x / 0.016));
    const sacrum = -rear * 0.003 * bell((x - 0.048) / 0.018) * bell((y - 0.015) / 0.022);
    const crest =
      front * 0.0045 * bell((x - 0.124) / 0.026) * bell((y - 0.046 - 0.55 * (x - 0.124)) / 0.028);
    // The fold fades before the outer hip. Follow the posed surface
    // normal so the lower pole rolls into the hamstring under flexion.
    const seam = y + 0.132 - 0.031 * bell(x / 0.035) - 0.037 * bell((x - 0.169) / 0.056);
    const seat =
      rear *
      (0.021 * bell((x - 0.072) / 0.069) * bell((seam - 0.05) / 0.069) -
        0.016 * bell(seam / 0.014) * bell((x - 0.063) / 0.068) * ramp(x / 0.028) -
        0.017 * bell(x / 0.019) * bell((y + 0.048) / 0.079) -
        0.004 * bell((y - 0.09) / 0.078) * bell(x / 0.117));
    const torso = seat + 1.26 * collar + neck + 1.34 * blade + 1.4 * spine + 1.42 * sacrum + crest;

    const back =
      rear *
      (0.011 * bell((x - 0.047) / 0.037) * bell((y - 0.169) / 0.24) -
        0.007 * bell(x / 0.021) * bell((y - 0.246) / 0.227) +
        0.015 * bell((x - 0.112) / 0.061) * bell((y - 0.338) / 0.109) +
        0.009 * bell((x - 0.064 + (y - 0.445) * 0.52) / 0.041) * bell((y - 0.446) / 0.089));
    const thigh = thighRelief(x, y, z);
    // Bony landmarks remain visible at low muscle tone. Coordinates follow
    // the neutral material chart, so changing limb length carries them along.
    const ankle =
      0.004 *
      bell((Math.abs(x - 0.175) - 0.031) / 0.018) *
      bell((y + 0.846 + 0.3 * (x - 0.175)) / 0.026) *
      bell((z + 0.014) / 0.029);
    const elbow =
      0.006 * bell((x - 0.356) / 0.036) * bell((y - 0.257) / 0.032) * ramp((0.01 - z) / 0.03);
    const socket = 0.004 * bell((x - 0.171) / 0.031) * bell((y - 0.499) / 0.027) * bell(z / 0.048);
    const notch = 0.004 * bell(x / 0.019) * bell((y - 0.481) / 0.022) * front;
    const bone = kneeRelief(x, y, z) + ankle + elbow + socket + torso - notch;
    const tone = abdomen + back + thigh + armRelief(x, y, z, front);
    const shoulder = bell((x - 0.213 + 0.69 * (y - 0.42)) / 0.072) * bell((y - 0.422) / 0.103);
    const base = 1.55 * collar - 0.004 * shoulder * MathUtils.smoothstep(z, -0.022, 0.042);
    const contour =
      3.2 * collar +
      0.8 * neck -
      1.25 * notch -
      0.018 *
        bell((x - 0.222 + 0.54 * (y - 0.47)) / 0.071) *
        bell((y - 0.471) / 0.067) *
        MathUtils.smoothstep(x + 0.65 * (y - 0.43), 0.191, 0.26) -
      0.0035 * front * bell((y - arch + 0.028) / 0.026) * bell((x - 0.113) / 0.053) +
      0.0015 * bell((x - 0.143) / 0.04) * bell((y - 0.394) / 0.063) * bell((z - 0.064) / 0.05);
    if (
      Math.abs(tone) + Math.abs(pec) + Math.abs(bone) + Math.abs(base) + Math.abs(contour) <
      0.000045
    )
      continue;
    marks.push(i, tone, pec, bone, base, contour - base);
    active[i / 3] = 1;
  }
  const offsets: number[] = [];
  for (let i = 0; i < indices.length; i += 3) {
    const a = indices[i],
      b = indices[i + 1],
      c = indices[i + 2];
    if (active[a] + active[b] + active[c]) offsets.push(a * 3, b * 3, c * 3);
  }
  const faces = Uint32Array.from(offsets);
  const normals = new Float32Array(chart.length);
  // Pose changes rotate the normals but do not change the signed relief.
  // Compare the coefficients directly because the editor mutates Shape.
  const heights = new Float64Array(marks.length / 6);
  const vertices = Uint32Array.from(heights, (_, i) => marks[6 * i]);
  const previous = new Float64Array(5).fill(NaN);
  return (v: Float32Array, s: Shape, thickness?: Float32Array) => {
    const force = reliefScale(s);
    const landmark = (s.height / 170) * (1 - 0.45 * s.weight - 0.28 * s.adipose);
    const flat = 1 - ramp((s.cupsize - 0.45) * 2 + s.gender * 0.76 + s.projection);
    // Keep the shoulder fold clear of the upper arm on full builds in forward reach.
    const frame =
      s.gender *
      landmark *
      (1 - s.muscle * 0.65) *
      (1 - MathUtils.smoothstep(s.cupsize, 0.72, 0.92));
    const support = supportStrength(s);
    const factors = [force, flat, landmark, frame, support];
    if (factors.some((value, i) => value !== previous[i])) {
      previous.set(factors);
      for (let i = 0; i < marks.length; i += 6)
        heights[i / 6] =
          force * (marks[i + 1] + flat * marks[i + 2]) +
          landmark * marks[i + 3] +
          frame * (marks[i + 4] + support * marks[i + 5]);
    }
    if (thickness) {
      for (let i = 0; i < vertices.length; i++)
        thickness[vertices[i] / 3] = Math.max(0, heights[i]);
      return;
    }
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
    for (let i = 0; i < vertices.length; i++) {
      const j = vertices[i];
      const d = heights[i];
      const x = normals[j],
        y = normals[j + 1],
        z = normals[j + 2];
      const inv = 1 / (Math.sqrt(x * x + y * y + z * z) || 1);
      v[j] += x * inv * d;
      v[j + 1] += y * inv * d;
      v[j + 2] += z * inv * d;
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
