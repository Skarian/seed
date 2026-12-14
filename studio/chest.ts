import { MathUtils, Quaternion, Vector3 } from 'three';
import type { Asset, Shape } from './types.ts';
const bell = (t: number) => Math.exp(-t * t);
function supportStrength(s: Shape) {
  const size = s.cupsize + 0.48 * s.projection;
  return (
    s.gender *
    Math.max(0, s.bustGuide) *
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
      Math.sign(c[i]) * (0.023 + (0.01 + 0.001 * fullness) * pole) * band * flank,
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
  [165, 183, 192, 179, 162, 151, 123],
  [164, 181, 189, 172, 150, 146, 125],
  [151, 167, 173, 157, 141, 137, 130],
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
export function chestLoft(standing: Float32Array, asset: Asset, s: Shape) {
  const offsets: number[] = [];
  const support = supportStrength(s);
  if (!support) return offsets;
  const v = standing.slice(),
    c = asset.chart;
  supportChest(v, asset, s, new Quaternion());
  const base = new Vector3(),
    p = new Vector3();
  let count = 0,
    width = 0;
  for (let i = 0; i < c.length; i += 3) {
    if (
      Math.abs(Math.abs(c[i]) - 0.101) > 0.01 ||
      Math.abs(c[i + 1] - 0.365) > 0.009 ||
      c[i + 2] < 0.112
    )
      continue;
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
    samples.push({ i, t, bins, r, d, dx: p.x / d, dz: p.z / d });
  }
  for (const { i, t, bins, r, d, dx, dz } of samples) {
    let shift = 0;
    for (const { n, w } of bins) shift += (w * sums[n]) / (mass[n] + 0.2);
    const move = t * scale * (0.022 * Math.tanh((r - d) / 0.022) - 0.69 * shift);
    offsets.push(i, dx * move, dz * move);
  }
  return offsets;
}
