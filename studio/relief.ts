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
    const contour = 1.55 * collar - 0.004 * shoulder * MathUtils.smoothstep(z, -0.022, 0.042);
    if (Math.abs(tone) + Math.abs(pec) + Math.abs(bone) + Math.abs(contour) < 0.000045) continue;
    marks.push(i, tone, pec, bone, contour);
    active[i / 3] = 1;
  }
  const faces: number[] = [];
  for (let i = 0; i < indices.length; i += 3) {
    const a = indices[i],
      b = indices[i + 1],
      c = indices[i + 2];
    if (active[a] + active[b] + active[c]) faces.push(a * 3, b * 3, c * 3);
  }
  const normals = new Float32Array(chart.length);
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
    const height = (i: number) =>
      force * (marks[i + 1] + flat * marks[i + 2]) + landmark * marks[i + 3] + frame * marks[i + 4];
    if (thickness) {
      for (let i = 0; i < marks.length; i += 5) thickness[marks[i] / 3] = Math.max(0, height(i));
      return;
    }
    normals.fill(0);
    const a = new Vector3(),
      b = new Vector3(),
      c = new Vector3();
    for (let i = 0; i < faces.length; i += 3) {
      a.fromArray(v, faces[i]);
      b.fromArray(v, faces[i + 1]);
      c.fromArray(v, faces[i + 2]);
      b.sub(a).cross(c.sub(a));
      for (let k = 0; k < 3; k++) {
        const j = faces[i + k];
        normals[j] += b.x;
        normals[j + 1] += b.y;
        normals[j + 2] += b.z;
      }
    }
    for (let i = 0; i < marks.length; i += 5) {
      const j = marks[i];
      const d = height(i);
      a.fromArray(v, j).addScaledVector(b.fromArray(normals, j).normalize(), d).toArray(v, j);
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
export function fairChest(v: Float32Array, asset: Asset, s: Shape, q: Quaternion) {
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
  if (soften) fair(v, asset, s.height / 170, supported, [soften, soften]);
}
export function supportChest(v: Float32Array, asset: Asset, s: Shape, q: Quaternion) {
  const size = s.cupsize + 0.48 * s.projection;
  const support =
    s.gender *
    Math.max(0, s.bustGuide) *
    MathUtils.smoothstep(size, 0.3, 0.56) *
    (1 - MathUtils.smoothstep(size, 0.71, 0.9));
  if (!support) return 0;
  // Measure the valley against both mobile caps in the local chest frame.
  // A fixed depth can invert the groove on a shallow chest.
  const forward = new Vector3(0, 0, 1).applyQuaternion(q);
  const p = new Vector3(),
    { chart: c, folds } = asset;
  const scale = s.height / 170;
  function sample(lo: number, hi: number) {
    let sum = 0,
      total = 0;
    for (let i = 0; i < c.length; i += 3) {
      const x = Math.abs(c[i]),
        y = c[i + 1];
      if (x < lo || x >= hi || y < 0.325 || y > 0.396 || c[i + 2] < 0.08) continue;
      const w = bell((y - 0.36) / 0.023);
      sum += w * p.fromArray(v, i).dot(forward);
      total += w;
    }
    return sum / Math.max(total, 1e-8);
  }
  const bridge = MathUtils.clamp((sample(0.076, 0.107) - sample(0, 0.018)) / scale, 0, 0.048);
  // Carry fullness down the inner arc and taper it before the oblique silhouette.
  const pole = MathUtils.smoothstep(s.lowerPole, -0.15, 0.65);
  const fullness = MathUtils.smoothstep(s.upperPole, 0.29, 0.76);
  const reach = bridge * (0.92 + 0.03 * fullness + 0.21 * pole),
    radius = 0.036 + 0.003 * fullness + 0.016 * pole;
  const rows: number[] = [],
    weights: number[] = [];
  for (let j = 0; j < folds.length;) {
    const row = j,
      i = folds[j];
    j += folds[j + 1] + 2;
    const x = Math.abs(c[i]),
      y = c[i + 1],
      z = c[i + 2];
    if (y < 0.23 || y > 0.48 || z < 0.015 || x > 0.18) continue;
    const band = bell((y - 0.365) / 0.036);
    const front = MathUtils.smoothstep(z, 0.04, 0.09);
    const flank =
      bell((z - 0.082) / 0.034) *
      MathUtils.smoothstep(x, 0.109, 0.139) *
      (1 - MathUtils.smoothstep(x, 0.145, 0.18));
    const lift =
      0.008 * (1 - pole) * bell((y - 0.316) / 0.033) * bell(x / 0.072) * front -
      0.008 * pole * bell((y - 0.333) / 0.043) * bell((x - 0.045) / 0.061) * front;
    const depth =
      reach * bell((y - 0.371 + 0.01 * pole) / 0.059) * bell(x / radius) * front +
      0.014 * pole * bell((y - 0.357) / 0.044) * bell((x - 0.034) / 0.07) * front;
    // Blend the upper root into the chest wall without extending the fold.
    const slope =
      front *
      (0.014 * bell((y - 0.451) / 0.044) * bell((x - 0.064) / 0.078) -
        0.013 * bell((y - 0.412) / 0.046) * bell((x - 0.131) / 0.044));
    const round =
      front *
      (0.004 * bell((y - 0.36) / 0.047) * bell((x - 0.103) / 0.031) -
        0.002 * bell((y - 0.367) / 0.045) * bell((x - 0.062) / 0.035));
    const taper =
      (0.003 * band + (0.009 - 0.003 * fullness) * pole * bell((y - 0.34) / 0.032)) *
      bell((x - 0.12) / 0.025) *
      MathUtils.smoothstep(z, 0.065, 0.122);
    p.set(
      Math.sign(c[i]) * (0.023 + (0.01 + 0.001 * fullness) * pole) * band * flank,
      lift + fullness * 0.009 * bell((x - 0.13) / 0.028) * bell((y - 0.315) / 0.035) * front,
      depth - taper + fullness * (slope + round),
    )
      .applyQuaternion(q)
      .multiplyScalar(support * scale * (1 - MathUtils.smoothstep(y, 0.457, 0.48)));
    v[i] += p.x;
    v[i + 1] += p.y;
    v[i + 2] += p.z;
    if (z > 0.077 && x < 0.17 && y > 0.29 && y < 0.46) {
      const upper =
        0.22 * fullness * bell((y - 0.415) / 0.035) * (1 - MathUtils.smoothstep(x, 0.1, 0.16));
      rows.push(row);
      weights.push(
        support *
          0.7 *
          (1 - MathUtils.smoothstep(x, 0.015, 0.085) * (1 - upper)) *
          MathUtils.smoothstep(z, 0.077, 0.107) *
          MathUtils.smoothstep(y, 0.29, 0.35) *
          (1 - MathUtils.smoothstep(y, 0.404, 0.46)),
      );
    }
  }
  // Relax the compressed midline and upper attachment. Read all neighbours
  // before moving a ring so vertex ordering cannot bias either side.
  const next = new Float32Array(rows.length * 3);
  for (let pass = 0; pass < 7; pass++) {
    for (const [a, row] of rows.entries()) {
      const i = folds[row],
        n = folds[row + 1];
      for (let k = 0; k < 3; k++) {
        let sum = 0;
        for (let b = row + 2; b < row + 2 + n; b++) sum += v[folds[b] + k];
        next[3 * a + k] = v[i + k] + weights[a] * (sum / n - v[i + k]);
      }
    }
    for (const [a, row] of rows.entries())
      for (let k = 0; k < 3; k++) v[folds[row] + k] = next[3 * a + k];
  }
  return support;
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
            ramp((x - (guided ? 0.023 : 0.024)) / 0.035) *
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
