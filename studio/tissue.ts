import { Vector3 } from 'three';
import type { Asset, Shape, Rig } from './types.ts';

// Follow material points on the same neutral mesh under every proportion
// change. Using the deformed height here would slide the masks across skin.
export function tissueChart(
  meta: typeof import('./character/anny.json'),
  arrays: Record<string, Float32Array | Uint32Array>,
) {
  const id = meta.knots.findIndex(([g, m, w, c]) => g === 1 && m === 0.5 && w === 0.5 && c === 0.5);
  if (id < 0) throw Error('Missing neutral anatomical reference.');
  const chart = new Float32Array(meta.vertexCount * 3);
  const start = id * meta.vertexCount * 3,
    root = id * meta.boneCount * 3;
  for (let i = 0; i < chart.length; i += 3) {
    chart[i] = arrays.vertices[start + i] - arrays.heads[root];
    chart[i + 1] = arrays.vertices[start + i + 2] - arrays.heads[root + 2];
    chart[i + 2] = arrays.heads[root + 1] - arrays.vertices[start + i + 1];
  }
  return chart;
}
function ease(n: number) {
  const t = Math.min(1, Math.max(0, n));
  return t * t * (3 - 2 * t);
}
function falloff(t: number) {
  return ease(1 - Math.abs(t));
}
export function tissueMasks(out: Float32Array, i: number, chart: Float32Array, core: number) {
  const x = Math.abs(chart[i * 3]),
    y = chart[i * 3 + 1],
    z = chart[i * 3 + 2];
  out[4 * i] = core * falloff((y - 0.098) / 0.202) * ease((z + 0.015) / 0.105);
  out[4 * i + 1] = core * falloff((y + 0.059) / 0.209) * ease((0.011 - z) / 0.104);
  out[4 * i + 2] =
    core *
    ease((y - 0.23) / 0.093) *
    ease((0.5 - y) / 0.119) *
    ease((z - 0.005) / 0.093) *
    ease((0.207 - x) / 0.079) *
    ease(x / 0.052);
}

// Blend authored chest offsets in material space, independently of limb shape.
function chest(asset: Asset, v: Float64Array, s: Shape) {
  const { chestIndices: indices, chestOffsets: offsets } = asset.arrays;
  const bracket = (a: number, b: number) => Math.max(0, 1 - 2 * Math.abs(a - b));
  const drive = s.projection;
  const cup = Math.min(1, s.cupsize + 0.46 * drive + 0.12 * s.adipose * s.gender * s.cupsize);
  const tone = Math.max(0, Math.min(1, s.firmness + 0.12 * s.upperPole + 0.24 * s.bustLift));
  // Use the flat sample as a per-vertex chest wall. Tangential expansion
  // therefore follows the authored axillary fold, including on broad torsos.
  const flat = new Float64Array(v.length);
  const tissue = new Float64Array(v.length);
  asset.meta.chest.forEach(([muscle, weight, size, firm], k) => {
    const w = bracket(muscle, s.muscle) * bracket(weight, s.weight) * bracket(firm, tone);
    if (!w) return;
    const blend = bracket(size, cup);
    for (let i = 0; i < indices.length; i++) {
      const a = indices[i],
        delta = w * offsets[indices.length * k + i];
      tissue[a] += delta * blend;
      if (size === 0) flat[a] += delta;
    }
  });
  const density = s.gender + (1 - s.gender) * ease((cup - 0.5) * 2);
  for (let i = 0; i < v.length; i += 3) {
    const x = Math.abs(asset.chart[i]),
      y = asset.chart[i + 1],
      z = asset.chart[i + 2];
    if (z < -0.01 || y > 0.59 || y < 0.125 || x > 0.26) continue;
    const side = Math.sign(asset.chart[i]),
      bias = side * s.bustBias;
    const pad = ease((z - 0.004) / 0.09) * ease((0.215 - x) / 0.082) * ease(x / 0.038);
    const base = pad * falloff((y - 0.352) / 0.154);
    const projection = Math.max(0, flat[i + 1] - tissue[i + 1]);
    const mobile = ease(projection / 0.052);
    const envelope = pad * ease((y - 0.257) / 0.078) * ease((0.481 - y) / 0.101);
    const swell = 0.051 * drive + 0.019 * bias;
    const width = 0.32 * s.bustWidth + 0.26 * drive + 0.08 * bias;
    const upper = falloff((y - 0.387) / 0.093) * pad;
    const grow = drive * 0.43;
    const arc = 0.74 * mobile + 0.26 * envelope;
    v[i] += density * tissue[i] + side * (width * (x - 0.084) * envelope + 0.009 * drive * arc);
    v[i + 1] +=
      density * tissue[i + 1] -
      swell * (0.34 * mobile + 0.66 * envelope) -
      0.025 * s.upperPole * upper;
    v[i + 2] +=
      density * tissue[i + 2] +
      0.029 * s.bustLift * base +
      grow * (y - 0.349) * envelope +
      0.009 * drive * mobile;
  }
}

// Match curvature on the mobile side of the fold, preserving the medial
// attachment and axilla. Fit each side to its own sculpted apex, never
// to a world-space mirror of the other side.
function refineProfile(asset: Asset, v: Float64Array, s: Shape, side: number) {
  const { chart } = asset;
  const drive = Math.max(0, s.projection + 0.24 * s.bustBias * side);
  const size = Math.max(0, 2 * s.cupsize - 1);
  const strength = ease(0.74 * size + 1.37 * drive + 0.26 * s.upperPole);
  if (!strength) return;
  // A soft maximum follows the apex continuously across a slider sweep.
  const apex = new Vector3();
  let total = 0;
  for (let i = 0; i < v.length; i += 3) {
    const x = side * chart[i],
      y = chart[i + 1];
    if (x < 0.038 || x > 0.152 || y < 0.304 || y > 0.389 || chart[i + 2] < 0.09) continue;
    const weight = Math.exp(-v[i + 1] / 0.003);
    apex.x += weight * v[i];
    apex.y -= weight * v[i + 1];
    apex.z += weight * v[i + 2];
    total += weight;
  }
  if (!total) return;
  apex.divideScalar(total);
  const width = 0.066 + 0.021 * drive + 0.012 * size + 0.014 * s.bustWidth;
  const depth = 0.058 + 0.015 * drive + 0.008 * size;
  const height = 0.066 + 0.025 * drive + 0.014 * size;
  const centerX = Math.max(width + 0.003, side * apex.x - 0.016);
  const centerZ = apex.y + 0.0025 - depth - 0.007 * drive;
  const centerY = apex.z + 0.011;
  for (let i = 0; i < v.length; i += 3) {
    const x = side * chart[i],
      y = chart[i + 1];
    if (x <= 0 || x > 0.229 || y < 0.189 || y > 0.546 || chart[i + 2] < 0.006) continue;
    const dx = side * v[i] - centerX,
      dy = v[i + 2] - centerY,
      dz = -v[i + 1] - centerZ;
    const top = ease(dy / height);
    const ratio = Math.hypot(dx / width, dy / (height * (1 + 0.14 * top)), dz / depth);
    const transition = ease((dz / depth + 0.66) / 0.7) * ease((1.62 - ratio) / 0.53);
    const border =
      ease(x / 0.049) * ease((0.206 - x) / 0.069) * ease((chart[i + 2] - 0.006) / 0.069);
    const w = strength * transition * border * (0.98 - 0.09 * top);
    const correction = w * (1 / Math.max(0.52, ratio) - 1);
    v[i] += side * dx * correction;
    v[i + 1] -= dz * correction;
    v[i + 2] += dy * correction;
  }
}

// Bring the inner contour toward the sternum without translating the
// ribcage. The bounded map keeps both sides ordered even at minimum spacing.
function spacing(asset: Asset, v: Float64Array, s: Shape) {
  const { chart } = asset;
  const fullness = ease((s.cupsize - 0.46) * 1.91 + 0.8 * s.projection + 0.21 * s.gender);
  const distance =
    (0.023 + 0.014 * s.weight + 0.007 * s.adipose) * fullness - 0.035 * s.bustSeparation;
  for (let i = 0; i < v.length; i += 3) {
    const x = Math.abs(chart[i]),
      y = chart[i + 1],
      z = chart[i + 2];
    if (y < 0.21 || y > 0.54 || z < 0.02 || x > 0.227) continue;
    const w =
      ease((y - 0.215) / 0.096) *
      ease((0.528 - y) / 0.125) *
      ease((z - 0.023) / 0.076) *
      ease((0.224 - x) / 0.115);
    const medial = Math.tanh(v[i] / (Math.abs(distance) + 0.006));
    v[i] -= distance * medial * w;
    v[i + 1] -= 0.36 * Math.max(0, distance) * w * ease((0.099 - x) / 0.064) * ease(x / 0.042);
  }
}
function abdomen(
  v: Float64Array,
  i: number,
  s: Shape,
  x: number,
  y: number,
  z: number,
  side: number,
) {
  const radial = ease((z + 0.048) / 0.158);
  const vertical = (y - 0.104) / 0.205;
  const low = (y - 0.056) / 0.17;
  const w = falloff(x / 0.307);
  const round = s.roundBelly,
    lower = s.lowerFold;
  const radius = Math.hypot(x / 0.196, vertical);
  const angle = Math.min(radius, 1) * Math.PI * 0.5;
  const globe = Math.cos(angle) * ease((1.19 - radius) / 0.38);
  const arc = Math.sin(angle) / Math.max(radius, 0.00001);
  const hem = falloff(low) * w;
  const spread = round * ease((1.37 - radius) / 0.62);
  v[i] += side * (spread * x * (0.22 + 0.38 * (arc - 1)) + 0.026 * hem * lower * ease(x / 0.155));
  v[i + 1] -= radial * (0.152 * round * globe + 0.087 * lower * hem);
  v[i + 2] += radial * (spread * vertical * (arc - 1) * 0.129 - 0.047 * lower * hem);
}
function seat(v: Float64Array, i: number, s: Shape, x: number, y: number, z: number, side: number) {
  const u = (x - 0.088) / 0.123,
    h = (y + 0.047) / 0.17;
  const r = Math.hypot(u, h);
  if (r >= 1.38) return;
  const w = ease((1.38 - r) / 0.62) * ease((0.008 - z) / 0.091);
  const angle = Math.min(1, r) * Math.PI * 0.5;
  const roll = Math.sin(angle) / Math.max(0.0001, r) - 1;
  const bias = s.seatBias * side * ease(x / 0.064);
  const volume = s.seatDepth + 0.32 * bias;
  const rear = 0.083 * volume * Math.cos(angle) * (0.51 + 0.49 * ease(x / 0.067));
  v[i] += side * w * ease(x / 0.07) * (0.019 * volume + 0.047 * volume * roll * u);
  v[i + 1] += w * rear;
  v[i + 2] += w * (0.106 * volume * roll * h + 0.036 * s.seatLift);
}
export function fitTissue(asset: Asset, v: Float64Array, s: Shape) {
  const { chart } = asset;
  chest(asset, v, s);
  for (let i = 0; i < chart.length; i += 3) {
    const x = Math.abs(chart[i]),
      side = Math.sign(chart[i]),
      y = chart[i + 1],
      z = chart[i + 2];
    if (x > 0.305 || y < -0.31 || y > 0.59) continue;

    if (y < 0.36) abdomen(v, i, s, x, y, z, side);
    if (y < 0.21) seat(v, i, s, x, y, z, side);
  }

  // Alternating diffusion and a smaller reverse pass fair the transition
  // between regions without flattening the ribcage or erasing landmarks.
  const { folds } = asset;
  const work = v.slice();
  const tension = Math.max(
    s.adipose,
    s.roundBelly,
    s.lowerFold,
    s.projection,
    s.seatDepth,
    s.pecMass,
    s.deltMass,
    2 * s.cupsize - 1,
    Math.abs(s.upperPole),
  );
  const steps = 2 + 6 * tension;
  for (let pass = 0; pass < steps; pass++) {
    for (const step of [0.65, -0.32]) {
      const rate = step * Math.min(1, steps - pass);
      for (let j = 0; j < folds.length;) {
        const a = folds[j++],
          n = folds[j++];
        let dx = 0,
          dy = 0,
          dz = 0;
        for (let k = 0; k < n; k++) {
          const b = folds[j++];
          dx += v[b];
          dy += v[b + 1];
          dz += v[b + 2];
        }
        work[a] = v[a] + rate * (dx / n - v[a]);
        work[a + 1] = v[a + 1] + rate * (dy / n - v[a + 1]);
        work[a + 2] = v[a + 2] + rate * (dz / n - v[a + 2]);
      }
      v.set(work);
    }
  }
  refineProfile(asset, v, s, 1);
  refineProfile(asset, v, s, -1);
  spacing(asset, v, s);
}

// Carry the front wall of the abdomen on a torso frame during hip flexion.
// Blend the supports across the midline so a raised knee can displace
// one side without splitting the crease or pulling the navel along the leg.
export function supportAbdomen(v: Float32Array, rig: Rig, s: Shape) {
  const { asset, model, scale } = rig.prepared;
  const root = rig.position('root');
  const up = rig.position('spine03').sub(root).normalize();
  const left = rig.position('upperleg01.L'),
    right = rig.position('upperleg01.R');
  const front = left.clone().sub(right).cross(up).normalize();
  const across = up.clone().cross(front);
  const thighL = rig.position('lowerleg01.L').sub(left).normalize();
  const thighR = rig.position('lowerleg01.R').sub(right).normalize();
  const flexL = ease((thighL.dot(up) + 0.69) / 0.71) * ease(thighL.dot(front) / 0.6);
  const flexR = ease((thighR.dot(up) + 0.69) / 0.71) * ease(thighR.dot(front) / 0.6);
  if (flexL + flexR < 0.001) return;
  const { vertices, heads } = model;
  const radius =
    0.083 +
    0.035 * s.adipose +
    0.022 * Math.max(0, s.quadMass) +
    0.02 * s.weight +
    0.018 * s.thighs;
  const p = new Vector3();
  const { chart } = asset;
  for (let i = 0; i < chart.length; i += 3) {
    const x = chart[i],
      y = chart[i + 1],
      z = chart[i + 2];
    if (y < -0.109 || y > 0.31 || z < 0.006 || Math.abs(x) > 0.209) continue;
    const side = ease((x + 0.094) / 0.188);
    const flex = flexL * side + flexR * (1 - side);
    const w =
      ease((z - 0.006) / 0.091) * ease((y + 0.109) / 0.109) * ease((0.31 - y) / 0.167) * flex;
    const depth = heads[1] - vertices[i + 1];
    const vertical = vertices[i + 2] - heads[2];
    const shift =
      radius +
      Math.min(
        0.071,
        Math.max(-0.036, (thighL.dot(up) * side + thighR.dot(up) * (1 - side)) * 0.115),
      );
    const h = vertical - shift;
    const pad = ease((depth - 0.095) / 0.139);
    const support =
      shift + 0.5 * (h + Math.sqrt(h * h + 0.0036)) + 0.052 * pad * ease((y + 0.018) / 0.144);

    const rolled =
      depth * (0.7 + 0.248 * ease((y + 0.032) / 0.138)) + 0.022 * falloff((y - 0.125) / 0.152);
    p.copy(root)
      .addScaledVector(across, vertices[i] * scale * 1.035)
      .addScaledVector(up, scale * support)
      .addScaledVector(front, scale * rolled);
    v[i] += w * (p.x - v[i]);
    v[i + 1] += w * (p.y - v[i + 1]);
    v[i + 2] += w * (p.z - v[i + 2]);
  }
}
