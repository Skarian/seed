import { roundChest } from './strain.ts';
import { supportStrength } from './chest.ts';

import { MathUtils, Vector3 } from 'three';
import type { Asset, Evaluated, Prepared, Shape } from './types.ts';

// Follow material points on the same neutral mesh under every proportion
// change. Using the deformed height here would slide the masks across skin.
export function tissueChart(
  meta: typeof import('./character/anny.json'),
  arrays: Record<string, Float32Array | Uint32Array>,
) {
  const id = meta.knots.findIndex(
    ([g, m, w, c, age]) =>
      g === 1 && m === 0.5 && w === 0.5 && c === 0.5 && age === meta.knots[0][4],
  );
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
const ease = (n: number) => MathUtils.smoothstep(n, 0, 1);
const falloff = (t: number) => ease(1 - Math.abs(t));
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
    const wall = falloff((y - 0.245) / 0.156) * ease((0.183 - x) / 0.117) * ease(z / 0.09);
    v[i + 1] -= 0.028 * s.bustWall * wall;
    const swell = 0.044 * drive + 0.019 * bias;
    const width = 0.32 * s.bustWidth + 0.26 * drive + 0.08 * bias;
    const upper = falloff((y - 0.387) / 0.093) * pad;
    const grow = drive * 0.34;
    const arc = 0.74 * mobile + 0.26 * envelope;
    v[i] += density * tissue[i] + side * (width * (x - 0.084) * envelope + 0.009 * drive * arc);
    v[i + 1] +=
      density * tissue[i + 1] -
      swell * (0.34 * mobile + 0.66 * envelope) -
      0.018 * s.upperPole * upper -
      0.012 * density * ease((cup - 0.25) / 0.48) * upper;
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
  const strength = ease(
    1.08 * size + 1.57 * drive + 0.29 * s.upperPole + 0.19 * s.gender * ease(2 * s.cupsize),
  );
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
  const height = 0.066 + 0.025 * drive + 0.014 * size + 0.009 * Math.max(0, s.bustLift);
  const centerX = Math.max(width + 0.003, side * apex.x - 0.009);
  const centerZ = apex.y + 0.0005 - depth - 0.018 * drive;
  const compliance = 0.76 - 0.59 * s.firmness;
  const centerY = apex.z + 0.007 - 0.011 * compliance;
  for (let i = 0; i < v.length; i += 3) {
    const x = side * chart[i],
      y = chart[i + 1];
    if (x <= 0 || x > 0.229 || y < 0.189 || y > 0.546 || chart[i + 2] < 0.006) continue;
    const dx = side * v[i] - centerX,
      dy = v[i + 2] - centerY,
      dz = -v[i + 1] - centerZ;
    const top = ease((dy / height + 0.12) / 1.02);
    // A broader lower pole feeds into a sloping chest wall. Preserve
    // the rib attachment as tissue moves down and slightly outward.
    const lower = ease((0.3 - dy / height) / 0.86);
    const span = width * (1 + 0.23 * compliance * lower - (0.12 - 0.1 * s.upperPole) * top);
    const ratio = Math.hypot(
      (dx - 0.009 * compliance * lower) / span,
      dy / (height * (1 + 0.14 * top)),
      dz / (depth * (1 + 0.14 * compliance * lower)),
    );
    const transition = ease((dz / depth + 0.66) / 0.7) * ease((1.62 - ratio) / 0.53);
    const border =
      ease(x / 0.049) * ease((0.206 - x) / 0.069) * ease((chart[i + 2] - 0.006) / 0.069);
    const w = strength * transition * border * (0.95 - (0.81 - 0.16 * s.upperPole) * top);
    const correction = w * (1 / Math.max(0.52, ratio) - 1);
    v[i] += side * dx * correction;
    // Spread high fullness over the ascending slope, away from the apex.
    const rise = falloff((dy / height - 0.83) / 1.14) * falloff(dx / (1.4 * span));
    const amount = 0.037 * ease(s.upperPole) + 0.034 * drive;
    const fill = amount * strength * border * rise * ease(dz / depth + 0.86);
    // Shape the underside relative to this side's apex. The footprint
    // follows material coordinates so a change of lift cannot detach it.
    const root =
      border * ease((0.19 - x) / 0.07) * ease((y - 0.195) / 0.09) * ease((0.51 - y) / 0.115);
    const pole = root * falloff(dx / (1.32 * span)) * ease(dz / depth + 0.7);
    const round = pole * falloff((dy / height + 0.54) / 0.8);
    const fold = root * falloff((y - 0.296) / 0.082);
    v[i + 1] -= dz * correction + fill + 0.024 * s.lowerPole * round;
    v[i + 2] +=
      dy * correction +
      0.028 * s.bustRoot * root +
      0.021 * s.bustFold * fold -
      0.008 * s.lowerPole * round;
    // Use one continuous cap across the apex and both poles.
    const vertical = (v[i + 2] - centerY - 0.028 * s.bustRoot * root - 0.016) / height;
    const lateral = (side * v[i] - centerX) / span;
    const forward = -v[i + 1] - centerZ;
    const radial = Math.hypot(lateral, vertical / (1 + (0.14 + 0.2 * s.upperPole) * top));
    const cap =
      strength * border * ease((forward / depth + 0.04) / 0.56) * ease((1.06 - radial) / 0.42);
    const target = depth * (1 - 0.68 * radial ** 2) + 0.01 + 0.01 * s.lowerPole * lower;
    v[i + 1] -= 0.74 * cap * (target - forward);
  }
}

// Bring the inner contour toward the sternum without translating the
// ribcage. The bounded map keeps both sides ordered even at minimum spacing.
function spacing(asset: Asset, v: Float64Array, s: Shape) {
  const { chart } = asset;
  const fullness = ease((s.cupsize - 0.46) * 1.91 + 0.8 * s.projection + 0.21 * s.gender);
  const distance =
    (0.023 + 0.014 * s.weight + 0.007 * s.adipose) * fullness -
    0.035 * s.bustSeparation -
    0.017 * s.bustGap;
  for (let i = 0; i < v.length; i += 3) {
    const x = Math.abs(chart[i]),
      y = chart[i + 1],
      z = chart[i + 2];
    if (y < 0.21 || y > 0.54 || z < 0.02 || x > 0.227) continue;
    const w =
      ease((y - 0.231) / 0.076) *
      ease((0.468 - y) / 0.117) *
      ease((z - 0.023) / 0.076) *
      ease((0.224 - x) / 0.115);
    const medial = Math.tanh(v[i] / (Math.abs(distance) + 0.006));
    v[i] -= distance * medial * w * (0.72 + 0.28 * ease((z - 0.096) / 0.032));
    v[i + 1] -= 0.19 * Math.max(0, distance) * w * ease((0.099 - x) / 0.064) * ease(x / 0.042);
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
  // Carry the proximal quadriceps through the front of a full thigh.
  const quad = falloff((x - 0.108) / 0.072) * falloff((y + 0.116) / 0.127) * ease(z / 0.068);
  v[i + 1] -= 0.022 * quad * s.gender * ease((s.thighs - 0.25) / 0.5) * ease((0.17 - x) / 0.06);
  const u = (x - 0.088) / 0.123,
    h = (y + 0.047) / 0.17;
  const r = Math.hypot(u, h);
  if (r >= 1.38) return;
  const w = ease((1.38 - r) / 0.62) * ease((0.008 - z) / 0.091);
  const angle = Math.min(1, r) * Math.PI * 0.5;
  const roll = Math.sin(angle) / Math.max(0.0001, r) - 1;
  const bias = s.seatBias * side * ease(x / 0.064);
  const volume = s.seatDepth + 0.32 * bias;
  const dome = Math.hypot(u, (y + 0.041 - 0.031 * s.seatLift) / 0.155);
  const rear = 0.071 * volume * falloff(dome / 1.22) * (0.51 + 0.49 * ease(x / 0.067));
  v[i] += side * w * ease(x / 0.07) * (0.019 * volume + 0.047 * volume * roll * u);
  // A broad upper attachment continues onto the lateral hip. Carry a
  // smaller share of the added depth down through the proximal hamstring.
  const iliac = falloff((x - 0.12) / 0.105) * falloff((y - 0.014) / 0.126);
  const thigh = falloff((x - 0.123) / 0.096) * falloff((y + 0.154) / 0.115);
  v[i + 1] += w * (rear + volume * (0.017 * iliac + 0.05 * thigh));
  // Move the fold along the posterior thigh, fading out before the cleft
  // and the lateral seam. Follow the slope so the apex stays in place.
  const pad = ease((x - 0.022) / 0.055) * ease((0.202 - x) / 0.065) * ease(-z / 0.046);
  const travel = s.foldHeight * (s.foldHeight > 0 ? 0.52 : 1);
  const fold = pad * travel * ease((-y - 0.018) / 0.093) * ease((y + 0.28) / 0.133);
  const fullness = pad * s.seatFullness * falloff((y + 0.097) / 0.085);
  v[i + 1] += 0.04 * fold + 0.026 * fullness;
  v[i + 2] += 0.071 * fold + w * (0.051 * volume * roll * h + 0.032 * s.seatLift);
}
export function fitTissue(asset: Asset, v: Float64Array, heads: Float64Array, s: Shape) {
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
  shapeChest(asset, v, s, work);

  // Blend the clavicular slope into the pectoral plane after fitting the
  // mobile surface. The two overlap on muscular builds. Preserve the lower
  // outline of the muscle and let the covering layer soften the transition.
  const tone = ease((s.muscle - 0.43) / 0.39);
  const layer = ease((0.28 - s.projection) / 0.09) * ease((s.adipose - 0.05) / 0.4);
  const thick = ease((s.adipose - 0.58) / 0.32);
  const length = ease((s.torsoLength + 0.03) / 0.315);
  const collar =
    s.gender *
    (12 * length * ease((s.muscle - 0.18) / 0.36) + 8 * tone * layer) *
    ease((s.bustWall + 1) / 0.96);
  const pec = (1 - s.gender) * tone;
  const breadth = ease((s.ribcage + 0.06) / 0.36);
  for (let i = 0; i < chart.length; i += 3) {
    const x = Math.abs(chart[i]),
      y = chart[i + 1],
      z = chart[i + 2];
    if (y < 0.09 || y > 0.69 || x > 0.23) continue;
    const band = (center: number, radius: number) => Math.exp(-(((y - center) / radius) ** 2));
    const core = ease((0.16 - x) / 0.089) * ease((z - 0.006) / 0.052);
    v[i + 1] +=
      0.001 *
      core *
      (collar * band(0.518, 0.052) +
        pec * (14 * (1 - thick) * band(0.384, 0.089) - 10 * breadth * band(0.5, 0.052)));
    // Raise the axillary transition and carry width lower onto the ribs.
    const side = ease((x - 0.118) / 0.038) * ease((0.216 - x) / 0.054) * ease((z + 0.13) / 0.065);
    const ribs =
      ease((x - 0.04) / 0.08) *
      ease((0.19 - x) / 0.035) *
      ease((z + 0.12) / 0.08) *
      ease((0.131 - z) / 0.051);
    v[i] +=
      0.001 *
      s.gender *
      Math.sign(chart[i]) *
      layer *
      (-13 * side * band(0.412, 0.046) * (1 - 0.75 * thick) +
        8 * ribs * band(0.285 + 0.09 * thick, 0.061));
    v[i + 2] += 0.009 * s.gender * layer * side * band(0.41, 0.064);
  }

  // Redistribute posterior depth between the upper attachment, seat and
  // hamstring as the fold or fullness changes. The neutral blend leaves
  // the measured base intact. Offsets below are in millimetres.
  const blend = ease(Math.hypot(s.seatFullness, s.foldHeight) / 0.62);
  const transfer = MathUtils.smoothstep(s.thighs, 0.36, 0.7) * s.adipose;
  if (!blend && !transfer) return;
  const curve = s.seatFullness - 0.6 * s.foldHeight;
  const projection = s.hipDepth + s.seatDepth;
  const dome = -3 - 2 * projection - 3 * curve - 2 * s.seatLift;
  const thigh = 5 + 2 * projection + 4 * curve - 3 * s.foldHeight + 3 * s.thighs;
  const upper = -2 + 2 * projection + 8 * curve + 4 * s.seatLift + 3 * s.thighs;
  const slide = s.seatLift - 5 * curve;
  const legs = ['L', 'R'].map((side) => {
    const hip = 3 * asset.meta.boneLabels.indexOf('upperleg01.' + side);
    const knee = 3 * asset.meta.boneLabels.indexOf('lowerleg01.' + side);
    return { hip, knee };
  });
  for (let i = 0; blend && i < v.length; i += 3) {
    const x = Math.abs(chart[i]),
      y = chart[i + 1];
    if (x > 0.235 || y < -0.44 || y > 0.19) continue;
    const pad = blend * 0.001 * ease(-chart[i + 2] / 0.05) * ease((0.212 - x) / 0.085);
    v[i] +=
      Math.sign(chart[i]) *
      blend *
      0.0045 *
      falloff((y + 0.052) / 0.106) *
      ease((x - 0.086) / 0.085);
    v[i + 1] +=
      pad *
      (dome * falloff((y + 0.04) / 0.214) +
        thigh * falloff((y + 0.173) / 0.136) +
        upper * falloff((y - 0.059) / 0.127));
    v[i + 2] += pad * slide * falloff((y + 0.066) / 0.205);
    // Trade width for depth around the fitted femur. Reciprocal scales
    // preserve sectional area away from the inner-thigh taper.
    if (y >= -0.144) continue;
    const { hip, knee } = legs[Number(chart[i] < 0)];
    const t = (v[i + 2] - heads[hip + 2]) / (heads[knee + 2] - heads[hip + 2]);
    const dx = v[i] - MathUtils.lerp(heads[hip], heads[knee], t);
    const dy = v[i + 1] - MathUtils.lerp(heads[hip + 1], heads[knee + 1], t);
    const m =
      blend *
      0.055 *
      ease(x / 0.058) *
      (1 - MathUtils.smoothstep(Math.abs((y + 0.292) / 0.148), 0.24, 1));
    v[i] -= dx * m;
    // Centre the stretch anterior to the shaft to favour the hamstrings.
    v[i + 1] += ((dy + 0.04) * m) / (1 - m);
  }
  if (transfer) redistributeThighs(asset, v, work, transfer, heads[2]);
}
export function redistributeThighs(
  asset: Asset,
  v: Float64Array,
  work: Float64Array,
  transfer: number,
  pelvis: number,
) {
  const { chart } = asset;
  // Estimate the outer contour at three heights under the pelvis, viewed
  // from 20 degrees. A parabolic window avoids snapping between vertex rows.
  const spans = [
    [0, 0, 0],
    [0, 0, 0],
  ];
  for (let i = 0; i < v.length; i += 3) {
    const x = Math.abs(chart[i]);
    if (x < 0.03 || x > 0.23 || chart[i + 1] > 0.16 || chart[i + 1] < -0.44) continue;
    const span = spans[Number(chart[i] > 0)];
    const radius = Math.abs(v[i]) - 0.36 * v[i + 1];
    for (let j = 0; j < 3; j++) {
      const height = v[i + 2] - pelvis + 0.04 + 0.08 * j;
      span[j] = Math.max(span[j], radius - 12 * height * height);
    }
  }
  const ridge = spans.map(([top, mid, low]) =>
    MathUtils.smoothstep(mid - 0.5 * (top + low), 0.011, 0.021),
  );
  // Carry the mass of the proximal ridge along each thigh. With motion
  // along just one axis, projected triangle areas are invariant, so the
  // signed volume constraint is linear even for large displacements.
  // Recompute areas after widening before redistributing depth.
  const faces = asset.arrays.triangles;
  for (const axis of [0, 1]) {
    work.fill(0);
    const u = (axis + 1) % 3,
      q = (axis + 2) % 3;
    for (let j = 0; j < faces.length; j += 3) {
      const a = 3 * faces[j],
        b = 3 * faces[j + 1],
        c = 3 * faces[j + 2];
      const area =
        (v[b + u] - v[a + u]) * (v[c + q] - v[a + q]) -
        (v[c + u] - v[a + u]) * (v[b + q] - v[a + q]);
      work[a] += area;
      work[b] += area;
      work[c] += area;
    }
    const swept = [0, 0],
      capacity = [0, 0];
    for (let i = 0; i < v.length; i += 3) {
      const x = Math.abs(chart[i]),
        y = chart[i + 1],
        z = chart[i + 2];
      if (y < -0.45 || y > 0.15 || x > 0.26) continue;
      const band = (center: number, radius: number) => Math.exp(-(((y + center) / radius) ** 2));
      const side = Number(chart[i] > 0);
      const region =
        axis === 0
          ? -Math.sign(chart[i]) *
            ridge[side] *
            ease((x - 0.101) / 0.073) *
            ease((z + 0.084) / 0.074)
          : ease(z / 0.076) * ease((x - 0.022) / 0.068);
      const weight =
        transfer *
        region *
        ease((0.26 - x) / 0.05) *
        ease((0.15 - y) / 0.09) *
        ease((y + 0.45) / 0.09);
      const delta = weight * (axis === 0 ? 0.009 * band(0.108, 0.065) : 0.021 * band(0.137, 0.106));
      const returnWeight =
        weight * (axis === 0 ? band(0.195, 0.078) : band(0.313, 0.12) + 0.36 * band(0.012, 0.088));
      work[i + 1] = delta;
      work[i + 2] = returnWeight;
      swept[side] += work[i] * delta;
      capacity[side] += work[i] * returnWeight;
    }
    for (let i = 0; i < v.length; i += 3) {
      const side = Number(chart[i] > 0);
      if (Math.abs(capacity[side]) > 1e-10)
        v[i + axis] += work[i + 1] - (work[i + 2] * swept[side]) / capacity[side];
    }
  }
}
function shapeChest(asset: Asset, v: Float64Array, s: Shape, work: Float64Array) {
  const { chart } = asset;
  const size = s.cupsize + 0.48 * s.projection;
  const strength = s.gender * ease((size - 0.18) / 0.48);
  if (!strength) return;
  const weight = new Float64Array(v.length);
  for (let i = 0; i < v.length; i += 3) {
    const x = Math.abs(chart[i]),
      y = chart[i + 1],
      z = chart[i + 2];
    if (y < 0.21 || y > 0.497 || z < 0.019 || x > 0.204) continue;
    const band = strength * ease((y - 0.21) / 0.08) * ease((0.497 - y) / 0.09);
    const patch = band * ease((z - 0.019) / 0.06) * ease((0.204 - x) / 0.054);
    weight[i] = patch * (0.28 + 0.72 * ease(x / 0.048));
    const outer = patch * ease((x - 0.041) / 0.069) * falloff((y - 0.356) / 0.142);
    v[i] += Math.sign(chart[i]) * outer * (0.004 + 0.008 * s.adipose + 0.017 * s.bustArc);
  }

  roundChest(asset, v, work, weight);
  // Let outer fullness widen the base without pushing the entire free
  // surface outwards. The largest shapes already overhang the rib cage.
  const sweep =
    strength *
    ease((size - 0.32) / 0.26) *
    ease((1.23 - size) / 0.31) *
    Math.max(0, s.bustArc) *
    ease((s.adipose - 0.35) / 0.55);
  for (const side of [-1, 1]) {
    const tip = new Vector3();
    let mass = 0;
    for (let i = 0; i < v.length; i += 3) {
      if (!weight[i] || side * chart[i] < 0.04 || chart[i + 1] < 0.314 || chart[i + 1] > 0.385)
        continue;
      const q = Math.exp(-v[i + 1] / 0.005) * weight[i];
      mass += q;
      tip.set(0, tip.y - q * v[i + 1], tip.z + q * v[i + 2]);
    }
    if (!mass) continue;
    tip.divideScalar(mass);
    // Fit the two sides independently. Preserve the sternum and fade the
    // lower radius change out above the apex.
    const radius = 0.067 + 0.016 * s.adipose + 0.015 * s.projection + 0.007 * s.bustWidth;
    const compact = 1 - ease((size - 0.68) / 0.24);
    const depth = radius * 0.91;
    // As the compact correction fades, shape the vertical radius in the rest mesh.
    const height = 1 + 0.15 * (s.bustRound ?? 0) * MathUtils.smoothstep(size, 0.66, 0.775);
    const center = 0.076 + 0.01 * s.adipose + 0.006 * s.bustGap;
    for (let i = 0; i < v.length; i += 3) {
      if (!weight[i] || side * chart[i] <= 0) continue;
      const dx = side * v[i] - center,
        dy = v[i + 2] - tip.z - 0.015;
      const dz = -v[i + 1] - tip.y + depth + 0.012;
      const above = ease(dy / radius);
      const r = Math.hypot(
        dx / (radius + 0.003 + 0.016 * s.bustArc),
        dy / (radius * height * (1.0 - 0.19 * s.bustFold * ease(-dy / radius) + 0.13 * above)),
        dz / depth,
      );
      const w =
        ease(weight[i] * 2) *
        ease((dz / depth + 1.0) / 0.79) *
        ease((2.08 - r) / 0.74) *
        (1 - 0.2 * above) *
        ease((side * v[i]) / 0.032);
      const delta = w * (1 / Math.max(0.58, r) - 1);

      // A depth-dependent shear draws the free surface inward. The lateral
      // root stays fixed and the midline remains ordered at full support.
      const guide = s.bustGuide * weight[i] * ease(((dz * (1 + delta)) / depth + 0.24) / 0.85);
      const offset = guide * (guide > 0 ? 0.041 : 0.017);
      v[i] += side * dx * delta;
      // Ease inward support off the lower medial arc before it squares off.
      const lower = compact * ease(-dy / radius) * ease(-dx / radius);
      v[i] -= offset * Math.tanh(v[i] / 0.055) * (1 - lower);

      // Carry the lateral attachment up toward the anterior axillary fold.
      // The hanging pole turns inward below it rather than flaring into the arm.
      const lateral = weight[i] * ease(dx / (radius * 0.94));
      const tail = lateral * falloff((dy / radius - 0.64) / 1.2);
      const returnArc = lateral * ease((0.15 - dy / radius) / 0.92);
      v[i] += side * (0.011 * tail - 0.006 * returnArc);
      v[i + 1] -= dz * delta + 0.003 * tail;
      v[i + 2] += dy * delta + 0.003 * returnArc;

      // Measure from the fitted tip after the inward shear. Gradually
      // reverse the lateral displacement as the surface turns forward.
      const rise = (v[i + 2] - tip.z) / radius;
      const forward = (-v[i + 1] - tip.y + depth) / depth;
      const across = (side * v[i] - center) / radius;
      const reach = sweep * ease(weight[i] * 2);
      const pad = reach * Math.exp(-(((rise + 0.01) / 1.08) ** 2)) * ease((across + 0.05) / 1.15);
      const turn = ease((forward + 0.34) / 1.58);
      const bottom =
        reach *
        ease((side * chart[i]) / 0.046) *
        ease((forward + 0.1) / 0.8) *
        Math.exp(-(((rise + 0.52) / 0.38) ** 2));
      v[i] += side * 0.018 * pad * (1 - 2 * turn);
      v[i + 1] += 0.024 * pad * turn * (1.25 - turn) - 0.008 * bottom;
    }
  }
  // Separate the width of the attachment from projection of the outer
  // quadrant. In the authored mesh +Y points back and +Z points up.
  const spread = (s.bustArc + s.bustWidth) * 0.5;
  const broad = ease((s.adipose - 0.23) / 0.65) * ease((0.71 - s.projection) / 0.46);
  // The suspended compact surface already supplies its own attachment.
  // Crossfade before applying the free shape to avoid a double lift.
  const frame =
    0.001 *
    strength *
    ease((size - 0.32) / 0.25) *
    ease(Math.hypot(s.bustArc, s.bustWidth) / 0.7) *
    ease(1 - supportStrength(s) / 0.42) *
    (1 - 0.87 * ease((s.bustLift - 0.12) / 0.43) * ease(-s.torsoLength / 0.16));
  // A wider attachment wraps around the ribs. Move the axillary crease up
  // and spread the base below it, returning the outside quadrant in
  // depth independently of the apex. Fade on lifted and projecting caps.
  const wrap =
    0.001 *
    strength *
    ease((1.35 - size) / 0.44) *
    ease((0.4 - s.bustLift) / 0.28) *
    ease((s.bustWidth + 0.12) / 0.82);
  if (!frame && !wrap) return;
  const wide = ease((s.adipose - 0.54) / 0.36);
  const lift = ease((s.bustLift + 0.08) / 0.6);
  const breadth = 8 * ease((s.adipose + 0.15) / 0.57) + 5 * wide;
  const gather = ease((s.bustGuide + 1) / 0.82);
  const slope = 1 + 7 * spread + 3 * broad + 3 * (s.bustWall - s.bustRoot);
  for (let i = 0; i < v.length; i += 3) {
    const x = Math.abs(chart[i]),
      y = chart[i + 1],
      z = chart[i + 2];
    if (x > 0.24 || y < 0.09 || y > 0.63) continue;
    const band = (center: number, radius: number) => Math.exp(-(((y - center) / radius) ** 2));
    if (wrap) {
      const lateral =
        ease((x - 0.06) / 0.065) *
        ease((0.206 - x) / 0.051) *
        ease((z + 0.125) / 0.094) *
        ease((0.131 - z) / 0.065);
      const outer = ease((x - 0.075) / 0.05) * ease((0.193 - x) / 0.06) * ease((z - 0.045) / 0.065);
      const face = ease((0.116 - x) / 0.054) * ease((z - 0.045) / 0.063);
      const top = ease((0.137 - x) / 0.09) * ease((z - 0.01) / 0.05);
      const axilla = ease((x - 0.11) / 0.05) * ease((0.238 - x) / 0.065) * ease((z + 0.138) / 0.06);
      v[i] +=
        Math.sign(chart[i]) *
        wrap *
        (breadth * lateral * band(0.312 + 0.045 * wide, 0.071) +
          5 * wide * outer * band(0.35, 0.067) -
          8 * axilla * band(0.414, 0.032));
      v[i + 1] +=
        wrap *
        ((4 * (1 - lift) + 13 * wide) * outer * band(0.347, 0.067) -
          7 * face * band(0.329, 0.048) +
          10 * (1 - 0.5 * lift) * top * band(0.503, 0.051));
      v[i + 2] += wrap * (wide * 6 * outer * band(0.346, 0.062) + 10 * axilla * band(0.41, 0.06));
    }
    if (!frame || x > 0.21 || y < 0.11 || y > 0.59) continue;
    const side =
      ease((x - 0.066) / 0.063) *
      ease((0.21 - x) / 0.06) *
      ease((z + 0.133) / 0.1) *
      ease((0.135 - z) / 0.073);
    const rim =
      gather * ease((x - 0.06) / 0.064) * ease((0.19 - x) / 0.05) * ease((z - 0.048) / 0.057);
    const front = ease((0.149 - x) / 0.058) * ease((z - 0.019) / 0.076) * ease((0.59 - y) / 0.055);
    const cup =
      ease((0.197 - x) / 0.067) *
      ease((z - 0.015) / 0.087) *
      ease((y - 0.212) / 0.108) *
      ease((0.493 - y) / 0.109);
    v[i] +=
      Math.sign(chart[i]) *
      frame *
      (side * (1 + 1.5 * spread + broad) * band(0.35, 0.061) +
        rim * ((spread + 3 * broad) * band(0.335, 0.068) + spread * band(0.394, 0.047)));
    v[i + 1] +=
      frame *
      cup *
      (-2 -
        2 * spread +
        s.bustRoot +
        (6 + 8 * spread + 5 * broad) * ease((x - 0.05) / 0.07) -
        (4 + 4 * spread) * band(0.303, 0.067));
    v[i + 2] +=
      frame *
      (front *
        (-slope * band(0.485, 0.069) +
          2 * band(0.41, 0.064) -
          1.5 * spread * band(0.347, 0.062) -
          2 * band(0.273, 0.067)) +
        rim * ((1 + 1.5 * spread) * band(0.375, 0.052) + (3 + 5 * spread) * band(0.43, 0.052)));
  }
}

// The authored finger influences switch very sharply at the knuckles.
// Use continuous sections along the digit, preserving the original
// transition from palm to proximal phalanx and the total skin weight.
export function fingerWeights(asset: Asset, v: Float64Array, heads: Float64Array) {
  const { meta, arrays } = asset;
  const weights = arrays.weights.slice(),
    boneIndices = arrays.boneIndices.slice();
  const chains = meta.boneLabels.map((name, first) => {
    if (!/^finger.-1/.test(name)) return undefined;
    const middle = meta.boneLabels.indexOf(name.replace('-1', '-2'));
    const last = meta.boneLabels.indexOf(name.replace('-1', '-3'));
    const joint = (index: number) => new Vector3().fromArray(heads, index * 3);
    const base = joint(first),
      hinge = joint(middle),
      end = joint(last);
    const axis = end.clone().sub(base).normalize();
    const length = end.distanceTo(hinge);
    return { first, middle, last, hinge, end, axis, length, base };
  });
  const groups = new Map<string, { i: number; weight: number; travel: number }[]>();
  const point = new Vector3();
  for (const [i, label] of asset.dominant.entries()) {
    if (!label.startsWith('finger')) continue;
    const chain = chains[meta.boneLabels.indexOf(label.replace(/-./, '-1'))];
    if (!chain) continue;
    const { first, middle, last, hinge, end, axis, length } = chain;
    const u = point.fromArray(v, 3 * i).dot(axis);
    if (!label.startsWith('finger1')) {
      const t = (u - chain.base.dot(axis)) / chain.base.distanceTo(end);
      const group = groups.get(label) ?? [];
      group.push({ i: 3 * i, weight: ease((t - 0.22) / 0.33), travel: ease((t - 0.22) / 0.44) });
      groups.set(label, group);
    }
    const proximal = ease(0.5 + (u - hinge.dot(axis)) / (1.6 * length));
    const distal = Math.min(proximal, ease(0.5 + (u - end.dot(axis)) / (1.36 * length)));
    const start = i * meta.influences;
    let total = 0,
      next = start;
    for (let j = start; j < start + meta.influences; j++) {
      const bone = boneIndices[j];
      if (bone === first || bone === middle || bone === last) total += weights[j];
      else if (weights[j] > 0) {
        boneIndices[next] = bone;
        weights[next++] = weights[j];
      }
    }
    if (next + 3 > start + meta.influences) throw Error('Finger influence budget exceeded');
    weights.fill(0, next, start + meta.influences);
    boneIndices.set([first, middle, last], next);
    weights.set([total * (1 - proximal), total * (proximal - distal), total * distal], next);
  }
  const hands = ['L', 'R'].map((side) =>
    [2, 3, 4, 5].map((finger) => {
      const parts = [1, 2, 3].map((j) => groups.get(`finger${finger}-${j}.${side}`) ?? []);
      return { parts, vertices: parts.flat(), centers: parts.map(() => new Vector3()) };
    }),
  );
  const a = new Vector3(),
    b = new Vector3(),
    p = new Vector3(),
    q = new Vector3(),
    d = new Vector3();
  // Closest point on the posed digit axis. Use skin centroids so the
  // bisector follows the pads on thick fingers even in deep flexion.
  function nearest(centers: Vector3[], out: Vector3) {
    let best = Infinity;
    for (let j = 1; j < centers.length; j++) {
      const start = centers[j - 1];
      d.subVectors(centers[j], start);
      const t = MathUtils.clamp(
        q.subVectors(p, start).dot(d) / Math.max(d.lengthSq(), 1e-12),
        0,
        1,
      );
      const distance = q.copy(start).addScaledVector(d, t).distanceToSquared(p);
      if (distance < best) {
        out.copy(q);
        best = distance;
      }
    }
  }
  type Digit = (typeof hands)[number][number];
  function pressure(skin: Float32Array, self: Digit, other: Digit, scale: number) {
    let load = 0;
    for (const { i, weight } of self.vertices) {
      if (!weight) continue;
      p.fromArray(skin, i);
      nearest(self.centers, a);
      nearest(other.centers, b);
      const span = a.distanceTo(b);
      if (span < 0.005 * scale) continue;
      const gap = q.subVectors(p, b).dot(d.subVectors(a, b)) / span - span * 0.5;
      load = Math.max(load, weight * (0.00024 * scale - gap));
    }
    return Math.min(load, 0.003 * scale);
  }
  function spread(skin: Float32Array, scale: number) {
    for (const hand of hands) {
      for (const { parts, centers } of hand)
        for (const [j, part] of parts.entries()) {
          const center = centers[j].setScalar(0);
          for (const { i } of part) center.add(q.fromArray(skin, i));
          center.divideScalar(Math.max(1, part.length));
        }
      for (let j = 1; j < hand.length; j++) {
        const left = hand[j - 1],
          right = hand[j];
        const distance = left.centers[2].distanceTo(right.centers[2]) / scale;
        if (distance >= 0.036) continue;
        const l = pressure(skin, left, right, scale),
          r = pressure(skin, right, left, scale);
        const gain =
          ease((0.036 - distance) / 0.004) * ease((Math.max(l, r) / scale - 0.00022) / 0.00046);
        if (!gain) continue;
        // Distribute pressure along the digit, leaving the web fixed.
        d.subVectors(left.centers[2], right.centers[2]).normalize();
        for (const digit of [left, right]) {
          const shift = gain * (digit === left ? l : -r);
          for (const { i, travel } of digit.vertices)
            p.fromArray(skin, i)
              .addScaledVector(d, shift * travel)
              .toArray(skin, i);
        }
      }
    }
  }
  return { boneIndices, weights, spread };
}

// Fitted training wear, drawn per pixel. Its pattern is cut once on the
// standing figure, so edges run straight on every build and move with the skin.
export function pattern({ asset, index }: Prepared, { vertices, joints }: Evaluated) {
  const at = (name: string) => joints[index[name]];
  const shoulder = at('upperarm01.L'),
    levels = [at('lowerleg01.L')[1], at('upperleg01.L')[1], shoulder[1]],
    chart = [-0.433, -0.013, 0.467];
  const fit = vertices.slice(),
    { boneIndices, weights: skin } = asset.arrays,
    { influences, boneLabels } = asset.meta;
  const arm = boneLabels.map((name) => /^(upperarm|lowerarm|wrist|metacarpal|finger)/.test(name));
  for (let i = 0; i < fit.length; i += 3) {
    const k = vertices[i + 1] < levels[1] ? 0 : 1;
    let limb = 0;
    for (let b = 0, at = (i / 3) * influences; b < influences; b++)
      if (arm[boneIndices[at + b]]) limb += skin[at + b];
    // Sleeves are cut away: the arm lies outside every panel.
    fit[i] =
      (vertices[i] * 0.169) / shoulder[0] +
      Math.sign(asset.chart[i]) * 0.3 * MathUtils.smoothstep(limb, 0.45, 0.9);
    fit[i + 1] =
      chart[k] +
      ((vertices[i + 1] - levels[k]) * (chart[k + 1] - chart[k])) / (levels[k + 1] - levels[k]);
    fit[i + 2] = asset.chart[i + 2];
  }
  return fit;
}
