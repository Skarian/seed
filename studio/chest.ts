import { MathUtils, type Quaternion, Vector3 } from 'three';
import type { Asset, Shape } from './types.ts';
const bell = (t: number) => Math.exp(-t * t);
export function supportStrength(s: Shape) {
  const size = s.cupsize + 0.48 * s.projection;
  return (
    s.gender *
    Math.max(0, s.bustGuide, 0.35 * Math.abs(s.bustRound ?? 0)) *
    MathUtils.smoothstep(size, 0.3, 0.56) *
    (1 - MathUtils.smoothstep(size, 0.71, 0.9))
  );
}
export function supportChest(v: Float32Array, asset: Asset, s: Shape, q: Quaternion) {
  const support = supportStrength(s);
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
      Math.sign(c[i]) * (0.029 + (0.01 + 0.001 * fullness) * pole) * band * flank,
      lift +
        front *
          bell((y - 0.318) / 0.064) *
          (0.008 * bell(x / 0.05) +
            0.016 * bell((x - 0.14) / 0.031) -
            0.001 * bell((x - 0.085) / 0.04)),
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
          Math.max(
            0.52 * bell((y - 0.32) / 0.044) * (1 - MathUtils.smoothstep(x, 0.115, 0.16)),
            1 - MathUtils.smoothstep(x, 0.015, 0.085) * (1 - upper),
          ) *
          MathUtils.smoothstep(z, 0.077, 0.107) *
          MathUtils.smoothstep(y, 0.29, 0.34) *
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
// Cubic B-spline control radii in mm on a 170 cm mannequin. Each row
// advances 20 mm from below the fold to the collar. Columns sweep from
// sternum to axilla in 0.22 radian steps. The outer rows and columns
// guide the boundary tangents. Mirror the medial control across the sternum.
const meridians = [
  [141, 138, 136, 135, 131, 128, 116],
  [145, 142, 141, 139, 134, 131, 118],
  [146, 156, 169, 155, 143, 132, 119],
  [154, 172, 186, 171, 152, 136, 120],
  [165, 183, 192, 179, 158, 144, 125],
  [164, 181, 189, 172, 148, 140, 126],
  [151, 167, 173, 157, 137, 132, 130],
  [138, 149, 150, 140, 130, 129, 137],
  [118, 128, 130, 122, 124, 132, 145],
  [91, 96, 100, 108, 118, 132, 145],
  [75, 80, 86, 97, 114, 134, 150],
  [65, 70, 78, 92, 111, 133, 153],
];
function basis(t: number) {
  const u = 1 - t;
  return [u * u * u, 4 - 6 * t * t + 3 * t * t * t, 4 - 6 * u * u + 3 * u * u * u, t * t * t].map(
    (w) => w / 6,
  );
}

// Fit once in the neutral thorax. Applying only the resulting offsets
// lets inertia and contact change the section in motion.
export function chestLoft(v: Float32Array, asset: Asset, s: Shape) {
  const offsets: number[] = [];
  const support = supportStrength(s);

  const c = asset.chart;

  const base = new Vector3(),
    p = new Vector3();
  let count = 0,
    width = 0;
  for (let i = 0; i < c.length; i += 3) {
    if (!atPole(c, i)) continue;
    base.add(p.fromArray(v, i));
    count++;
    width += Math.abs(v[i]);
  }
  if (!count) return offsets;
  base.divideScalar(count);
  const scale = s.height / 170;
  const lateral = MathUtils.clamp(1 + (width / count / scale - 0.055) * 1.45, 0.94, 1.14);
  const height = 1 + 0.12 * (s.cupsize - 0.67) + 0.09 * s.projection;
  base.y += 0.006 * scale;
  base.z -= 0.175 * scale;
  const samples = [];
  const columns = meridians[0].length;
  const sums = new Float64Array(columns * meridians.length),
    mass = new Float64Array(sums.length);
  for (let i = 0; i < c.length; i += 3) {
    const x = Math.abs(c[i]),
      y = c[i + 1],
      z = c[i + 2];
    if (x > 0.18 || z < 0.015 || Math.abs(y - 0.36) > 0.16) continue;
    p.fromArray(v, i).sub(base).divideScalar(scale);
    const angle = Math.atan2(Math.abs(p.x) / lateral, p.z),
      u = angle / 0.22,
      h = p.y / (height * 0.02) + 4;
    if (u >= 5.7 || h < -1 || h >= 10) continue;
    const a = Math.floor(u),
      b = Math.floor(h);
    const t =
      support *
      MathUtils.smoothstep(h, -1, 1.75) *
      (1 - MathUtils.smoothstep(h, 8, 10)) *
      (1 - MathUtils.smoothstep(u, 4.3, 5.7)) *
      MathUtils.smoothstep(z, 0.02, 0.071);
    const d = Math.hypot(p.x / lateral, p.z);
    if (d < 1e-6) continue;
    const bins = [];
    const U = basis(u - a),
      H = basis(h - b);
    let r = 0;
    for (let j = 0; j < 4; j++)
      for (let k = 0; k < 4; k++) {
        const row = Math.max(0, b + j - 1),
          column = Math.min(columns - 1, Math.abs(a + k - 1)),
          w = U[k] * H[j];
        r += w * meridians[row][column] * 0.001;
        bins.push({ n: row * columns + column, w });
      }
    // Estimate how much of the residual is shared by the neighborhood.
    // Preserve broad differences in build while removing local ridges.
    const error = MathUtils.clamp(r - d, -0.024, 0.024);
    for (const { n, w } of bins) {
      sums[n] += w * error;
      mass[n] += w;
    }
    samples.push({ i, t, bins, r, d, angle, y: p.y / height, dx: p.x / d, dz: p.z / d });
  }
  for (const { i, t, bins, r, d, angle, y, dx, dz } of samples) {
    let shift = 0;
    for (const { n, w } of bins) shift += (w * sums[n]) / (mass[n] + 0.2);

    // Round each lower pole independently on the rib cage. The soft
    // ellipse rises laterally and fades to the loft toward the clavicle.
    // Smooth the mirrored angle so the sternum has a shared tangent.
    const center = 0.462 + 0.044 * s.bustGap - 0.035 * MathUtils.smoothstep(y, 0, 0.075);
    const z =
      (y + 0.001 - 0.004 * MathUtils.smoothstep(angle, 0.43, 0.94) - 0.005 * bell(angle / 0.27)) /
      (0.05 + 0.03 * MathUtils.smoothstep(y, -0.024, 0.04));
    const a = (Math.hypot(angle, 0.146) - center) / (0.311 + 0.065 * s.bustWidth);
    const mound = Math.pow(0.33 * Math.log1p(Math.exp((1 - z * z - a * a) / 0.33)), 0.64);
    const radial =
      0.137 -
      0.002 * angle +
      0.003 * bell((y + 0.051) / 0.028) * bell((angle - 0.24) / 0.42) +
      0.05 * mound -
      0.008 * bell((angle - 0.58) / 0.21) * bell((y + 0.032) / 0.04);
    const w =
      (1 - MathUtils.smoothstep(y, -0.016, 0.06)) *
      MathUtils.smoothstep(y, -0.085, -0.05) *
      (1 - MathUtils.smoothstep(angle, 0.79, 1.14));
    const delta = r + (radial - r) * w - d - (0.72 - 0.4 * w) * shift;
    // Blend toward a shared sternal plane before the two arcs meet.
    const mid = 0.14 + 0.018 * bell((y - 0.007) / 0.05);
    const blend =
      0.8 *
      (1 - MathUtils.smoothstep(s.muscle, 0.48, 0.8)) *
      (1 - MathUtils.smoothstep(Math.abs(dx * d), 0.009, 0.068)) *
      MathUtils.smoothstep(y, -0.085, -0.048) *
      (1 - MathUtils.smoothstep(y, 0.017, 0.068));
    const fit = delta + blend * (mid / Math.max(dz, 0.5) - d - delta);
    const move = (t * scale * fit) / Math.pow(1 + (fit / 0.032) ** 4, 0.25);
    // Lower the lateral turn in the thorax frame. Taper width below
    // the widest point so the outer arc can overhang the ribs.
    const fall = t * scale * 0.023 * bell((angle - 0.89) / 0.36) * bell((y + 0.008) / 0.082);
    offsets.push(
      i,
      dx * move +
        t *
          scale *
          Math.sign(dx) *
          (0.005 + 0.018 * s.bustArc) *
          MathUtils.smoothstep(angle, 0.56, 1.01) *
          (bell((y - 0.006) / 0.049) - 0.28 * bell((y + 0.039) / 0.031)),
      -fall,
      dz * move + t * scale * 0.01 * bell((angle - 0.68) / 0.28) * bell((y - 0.047) / 0.038),
    );
  }
  return offsets;
}

export function atPole(c: Float32Array, i: number) {
  return (
    Math.abs(Math.abs(c[i]) - 0.101) < 0.01 &&
    Math.abs(c[i + 1] - 0.365) < 0.009 &&
    c[i + 2] > 0.112
  );
}
export function suspendChest(
  v: Float32Array,
  chart: Float32Array,
  loft: number[],
  thorax: Quaternion,
  shape: Shape,
) {
  // Use depth and height so the underside can double back after skin relaxation.
  const factor = shape.height / 170;
  const strength =
    supportStrength(shape) *
    MathUtils.smoothstep(1 - 2 * (thorax.x ** 2 + thorax.z ** 2), 0.18, 0.92);
  if (loft.length && strength) {
    const size = shape.cupsize + 0.48 * shape.projection;
    const compact =
      (1 - MathUtils.smoothstep(size, 0.66, 0.775)) *
      Math.min(shape.gender, 1 - (1 - strength) ** 4);
    const hanging = strength * (1 - MathUtils.smoothstep(shape.muscle, 0.48, 0.78));
    if (!compact && !hanging) return;
    const centers = [new Vector3(), new Vector3()],
      p = new Vector3();
    const counts = [0, 0];
    for (let j = 0; j < loft.length; j += 4) {
      const i = loft[j];
      if (atPole(chart, i)) {
        const side = Number(chart[i] > 0);
        centers[side].add(p.fromArray(v, i));
        counts[side]++;
      }
    }
    for (const [j, center] of centers.entries()) center.divideScalar(Math.max(1, counts[j]));
    const center = centers[0].clone().lerp(centers[1], 0.5);
    // A sheared ellipsoid follows each moving pole. Its target volume is
    // proportional to rx * ry * rz, so spreading or lifting it redistributes
    // depth. The attachment and existing contact constraints limit the fit.
    const support = shape.bustLift + shape.firmness - 1;
    const rx = 0.054 + 0.007 * shape.bustWidth;
    const ry = 0.044 + 0.005 * shape.lowerPole - 0.003 * support;
    const rz = ((0.045 + 0.012 * shape.projection) * 0.061 * 0.049) / (rx * ry);
    const free = MathUtils.smoothstep(shape.bustGap - shape.bustFold, 0, 1.4);
    const limit = (0.3 + 0.2 * shape.firmness) * (1 - 0.8 * free);
    const inverse = thorax.clone().invert();
    const change = new Vector3();
    const halfSpan = Math.abs(p.copy(centers[1]).sub(center).applyQuaternion(inverse).x) / factor;
    const spread = 0.55 * halfSpan + 0.029 + shape.bustGap * 0.003;
    for (let j = 0; j < loft.length; j += 4) {
      const i = loft[j];
      p.fromArray(v, i).sub(center).applyQuaternion(inverse).divideScalar(factor);
      const side = Number(chart[i] > 0);
      const x = Math.abs(p.x);
      p.fromArray(v, i).sub(centers[side]).applyQuaternion(inverse).divideScalar(factor);
      const y = p.y;
      const depth = p.z + 3.85 * x * x;
      const root =
        MathUtils.smoothstep(x, 0.003, 0.037) *
        (1 - MathUtils.smoothstep(x, 0.11, 0.155)) *
        MathUtils.smoothstep(chart[i + 2], 0.05, 0.092);
      const w =
        root *
        MathUtils.smoothstep(y, -0.063, -0.041) *
        (1 - MathUtils.smoothstep(y, -0.021, 0.022)) *
        MathUtils.smoothstep(depth, -0.048, -0.015);
      const dy = 5.4 * (x - 0.071) ** 2;
      const a = MathUtils.clamp((y + 0.036 - dy) * 18 + (depth + 0.014) * 20, -1.15, 1.57);
      const height =
        0.008 * (shape.firmness - 0.5) -
        0.004 * shape.bustFold -
        0.008 -
        0.044 * Math.cos(a) +
        0.002 * MathUtils.smoothstep(-a, 0, 0.7) +
        dy;
      const forward = -0.021 + 0.032 * Math.sin(a);
      // The fold may already lie behind the apex on a deep fitted cap.
      // Limit additional retraction before weighting so the moving edge
      // of the fold cannot carve a second hollow across the lower pole.
      const draw = forward - depth - 0.014 * MathUtils.smoothstep(x, 0.055, 0.105);
      change
        .set(
          -Math.sign(chart[i]) *
            0.004 *
            MathUtils.smoothstep(x, 0.087, 0.14) *
            MathUtils.smoothstep(-y, 0.015, 0.048),
          height - y,
          draw < 0 ? MathUtils.lerp(draw, 0.003 * Math.tanh(draw / 0.003), free) : draw,
        )
        .multiplyScalar(w);
      const u = x - 0.05 - 0.006 * shape.bustGap;
      const h = y + change.y + 0.006 - 0.006 * support - 0.07 * rz;
      const d = p.z + change.z + rz - 0.012;
      const radius = Math.hypot(u / rx, (h - 0.118 * u + 0.07 * d) / ry, d / rz);
      // Taper the radial correction at the chest wall and clavicle.
      const tension =
        root *
        MathUtils.smoothstep(depth, -0.048, -0.014) *
        MathUtils.smoothstep(d, -0.022, 0.014) *
        (1 - MathUtils.smoothstep(h, 0.01, 0.065)) *
        MathUtils.smoothstep(y, -0.071, -0.045);

      const stretch = tension * limit * Math.tanh((1 - radius) / limit);
      change.x += Math.sign(chart[i]) * stretch * u;
      change.y += stretch * h;
      change.z += stretch * d;
      change.multiplyScalar(hanging);
      if (compact) {
        // A shallow cap needs a wider return below the apex. Fit around
        // the moving pole and taper to the rib cage before the crease.
        const across = x - spread,
          vertical = y - 0.002 + 0.002 * shape.bustFold;
        const axial = p.z + 0.046 + 0.155 * across;
        const length =
          ((across / (0.064 + 0.005 * shape.bustWidth)) ** 2 +
            Math.abs(vertical / (0.046 + 0.004 * shape.lowerPole)) ** 2.22 +
            Math.abs(axial / (0.051 + 0.004 * shape.lowerPole)) ** 2.22) **
          (1 / 2.22);
        const mask =
          root *
          MathUtils.smoothstep(chart[i + 1], 0.272, 0.312) *
          MathUtils.smoothstep(axial, -0.014, 0.012) *
          (1 - MathUtils.smoothstep(y, 0.012, 0.075));
        const m = 0.38 * Math.tanh((1 / Math.max(length, 0.001) - 1) / 0.38);
        p.set(Math.sign(chart[i]) * across, vertical, p.z + 0.046).multiplyScalar(m);
        const lower = MathUtils.smoothstep(-y, -0.008, 0.045);
        p.z += 0.005 * lower - 0.002;
        p.x += Math.sign(chart[i]) * 0.003 * lower * MathUtils.smoothstep(x, 0.02, 0.098);
        change.lerp(p, compact * mask);
        // Spread around the moving pole while anchoring the return at the ribs.
        const fill =
          compact *
          (shape.bustRound ?? 0) *
          root *
          MathUtils.smoothstep(chart[i + 1], 0.27, 0.32) *
          MathUtils.smoothstep(axial, -0.036, 0.031);
        change.y +=
          fill * bell((x - 0.071) / 0.068) * bell((y - 0.008) / 0.069) * (0.005 + 0.31 * y);
        change.z +=
          fill *
          (0.014 * bell((x - 0.071) / 0.073) * bell((y - 0.027) / 0.047) +
            0.006 * bell((x - 0.038) / 0.046) * bell((y + 0.02) / 0.029));
      }
      change.applyQuaternion(thorax);
      p.fromArray(v, i).addScaledVector(change, factor).toArray(v, i);
    }
  }
}
