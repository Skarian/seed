import { asset, assertClear, sub } from '../tests/model.ts';
import { sculpt } from '../creator.ts';
import { dials, foldOffset } from '../build.ts';
import { Matrix } from 'ml-matrix';
import fs from 'node:fs';
import { Type as S } from 'typebox';
import { Check } from 'typebox/value';
import { chestSections, landmarks, silhouette } from './profile.ts';
import { lineup } from './lineup.ts';
const wave = process.argv.includes('--wave2');
const angles = process.argv.includes('--angles');
const folder = angles ? '.local/angles/' : wave ? '.local/wave2/' : '.local/creator/';
const schema = S.Record(
  S.String(),
  S.Array(
    S.Object({
      study: S.Optional(
        S.Object({
          name: S.String(),
          height: S.Number(),
          muscle: S.Number(),
          fat: S.Number(),
          evaluation: S.Boolean(),
          seed: S.Array(S.Number({ minimum: -1, maximum: 1 }), {
            minItems: 31,
            maxItems: dials.length,
          }),
        }),
      ),
      angles: S.Optional(
        S.Array(S.Array(S.Number(), { minItems: 4, maxItems: 4 }), { minItems: 2, maxItems: 2 }),
      ),
      front: S.Optional(S.Array(S.Union([S.Number(), S.Null()]), { minItems: 41, maxItems: 41 })),
      diagonal: S.Optional(
        S.Array(S.Union([S.Number(), S.Null()]), { minItems: 41, maxItems: 41 }),
      ),
      chest: S.Optional(S.Array(S.Number(), { minItems: 91, maxItems: 91 })),
      rear: S.Optional(S.Array(S.Number(), { minItems: 111, maxItems: 111 })),
      outline: S.Optional(S.Array(S.Number(), { minItems: 32, maxItems: 32 })),
      extra: S.Array(S.Number()),
      stance: S.Number(),
      reach: S.Number(),
      box: S.Array(S.Number(), { minItems: 4, maxItems: 4 }),
      values: S.Array(S.Union([S.Number(), S.Null()])),
    }),
    { minItems: 3, maxItems: 3 },
  ),
);
const targets: unknown = JSON.parse(fs.readFileSync(folder + 'targets.json', 'utf8'));
if (!Check(schema, targets)) throw Error('Invalid measurements');
const names = [
  'Marisol',
  'Ingrid',
  'Simone',
  'Nadia',
  'June',
  'Celeste',
  'Tess',
  'Aisha',
  'Jo',
  'Brooke',
  'Dario',
  'Wes',
  'Malik',
  'Ken',
  'Luca',
  'Isaiah',
  'Otto',
  'Amir',
  'Beni',
  'Theo',
];
const heights = [
  164, 182, 177, 168, 156, 171, 166, 184, 160, 173, 183, 178, 192, 166, 176, 185, 190, 172, 186,
  179,
];

type Target = (number | null)[];
function error(pred: number[], target: Target) {
  const residual = target.map((v, i) =>
    v == null ? 0 : (pred[i] - v) * (i < 21 ? 1 : i >= 31 ? 0.96 : i % 2 === 0 ? 0.88 : 0.55),
  );
  // Compare changes in slope along the front and rear profile independently.
  // Position and linear tilt cancel in the second difference.
  if (target.length >= 41)
    for (const [a, b, c, t] of [
      [11, 12, 13, 1 / 3],
      [13, 14, 15, 0.5],
      [14, 15, 16, 5 / 9],
      [15, 16, 17, 2 / 7],
    ]) {
      if ([a, b, c].some((j) => target[j] == null || target[j + 20] == null)) continue;
      for (const side of [-1, 1]) {
        const edge = (j: number) => residual[j] * 0.5 + (side * residual[j + 20]) / 0.96;
        residual.push(0.86 * (edge(b) - (1 - t) * edge(a) - t * edge(c)));
      }
    }
  return residual;
}
function score(pred: number[], target: Target) {
  return (
    error(pred, target).reduce((a, b) => a + Math.abs(b), 0) /
    target.filter((v) => v != null).length
  );
}
for (const [id, views] of Object.entries(targets)) {
  if (angles && process.argv.length > 3 && !process.argv.includes(id)) continue;
  const study = angles ? views[0].study : wave ? lineup.find((x) => x.id === id) : undefined;
  if (angles ? !study || !/^F[0-9]{2}$/.test(id) : wave ? !study : !/^[FM](0[1-9]|10)$/.test(id))
    throw Error('Invalid subject');
  const g = Number(id.startsWith('F')),
    idx = +id.slice(1) - 1 + 10 * (1 - g),
    h = study?.height ?? heights[idx];
  if (
    views[0].extra.length !== 10 ||
    views[1].extra.length !== 10 ||
    views[2].extra.length !== 0 ||
    views[0].values.length !== 11 ||
    views[1].values.length !== 10 ||
    views[2].values.length !== 11
  )
    throw Error('Invalid measurement count for ' + id);
  const measured = views[0].values.concat(views[1].values, views[0].extra, views[1].extra);
  // Art direction for the swimwear studies. Add fullness only on the
  // anterior surface. Leave the measured back and reported errors intact.
  const target = measured.slice();
  if (views[1].outline) target.push(...views[1].outline);
  else if (g) {
    for (const [level, depth] of [
      [11, 0.004],
      [12, 0.007],
    ]) {
      const width = measured[level],
        center = measured[level + 20];
      if (width != null) target[level] = width + depth;
      if (center != null) target[level + 20] = center + depth / 2;
    }
  }
  const { reach } = views[0];
  let stance = views[0].stance;
  const sample = (x: number[]) => {
    const { profile, extra, outline } = sculpt(asset, g, h, x, { stance, reach });
    return profile.concat(extra, views[1].outline ? outline : []);
  };
  const neutral = dials.map(() => 0);
  const base = sample(neutral);
  // Approximate tone from the art direction of each synthetic sheet. A
  // silhouette alone cannot distinguish a muscular frame from a softer one.
  const tone =
    study?.muscle ??
    [
      0.32, -0.42, 0.85, -0.23, -0.45, 0.18, -0.48, 0.03, 0.74, 0.08, 0.78, -0.29, 0.34, 0.81,
      -0.15, 0.98, -0.05, -0.48, 0.65, 0.55,
    ][idx];
  const prior = neutral.slice();
  prior[1] = tone;
  // The front width is usually occluded by the arms. Use a soft size
  // estimate from each sheet alongside the measured profile.
  if (g)
    prior[3] = study
      ? Math.min(0.85, Math.max(-0.34, ((measured[12] ?? 0) - (measured[13] ?? 0)) * 10 - 0.04))
      : [0.28, 0.06, 0.22, 0.51, 0.04, 0.49, 0.22, 0.17, 0.32, 0.76][idx];
  prior[12] =
    study?.fat ??
    [
      0.08, -0.34, -0.35, 0.56, -0.19, 0.05, 0.48, -0.25, 0.13, -0.07, -0.45, 0.72, -0.51, -0.24,
      0.1, -0.55, 0.21, -0.33, 0.47, -0.27,
    ][idx];
  const penalty: number[] = neutral.map((_, i) =>
    i === 1 ? 0.0024 : i === 12 ? 0.00095 : 0.00004,
  );
  if (g) penalty[3] = 0.0019;
  penalty[13] = 0.00034;
  penalty[14] = 0.00036;
  penalty[15] = 0.00021;
  // Firmness is a dynamic property. Keep it neutral in a static fit.
  penalty[16] = 1;
  penalty[17] = 0.00026;
  penalty[18] = 0.00024;
  penalty[19] = 0.00022;
  penalty[20] = 0.00014;
  penalty[21] = 0.00012;
  penalty[22] = 0.00009;
  // Prefer editable headroom when two silhouettes fit almost equally well.
  const edge = 0.000065;
  const lambda = 0.00003;
  const cost = (a: number[], p: number[]) =>
    error(p, target).reduce((v, r) => v + Math.min(r * r, 0.03 * Math.abs(r)), 0) +
    a.reduce((v, r, i) => v + penalty[i] * (r - prior[i]) ** 2 + edge * r ** 8, 0);
  // The shape basis interpolates across muscle and mass anchors. Check a
  // second basin because similar widths can arise from very different builds.
  const refine = (seed: number[]) => {
    let x = seed,
      pred = sample(x);
    for (let it = 0; it < 7; it++) {
      // Bounded least squares on a local finite-difference approximation. Re-evaluate each proposed step on the actual mesh.
      const cols = x.map((v, i) => {
        if (i === 16 || i >= 23) return error(pred, target).fill(0);
        const u = x.slice(),
          d = v > 0.88 ? -0.1 : 0.1;
        u[i] += d;
        return error(sample(u), target).map((e, j) => (e - error(pred, target)[j]) / d);
      });
      const jt = new Matrix(cols);
      const A = jt
        .mmul(jt.transpose())
        .add(Matrix.diag(x.map((v, i) => penalty[i] + 28 * edge * v ** 6)))
        .add(Matrix.eye(x.length).mul(lambda * 0.5))
        .to2DArray();
      const b = jt
        .mmul(Matrix.columnVector(error(pred, target)))
        .add(Matrix.columnVector(x.map((v, i) => (v - prior[i]) * penalty[i] + 4 * edge * v ** 7)))
        .to1DArray();
      const inc = x.map(() => 0);
      for (let sweep = 0; sweep < 30; sweep++)
        for (let k = 0; k < x.length; k++) {
          const val = inc[k] + (b[k] - A[k].reduce((t, u, i) => t + u * inc[i], 0)) / A[k][k];
          inc[k] = Math.min(x[k] + 1, Math.max(x[k] - 1, val));
        }
      let improved = false;
      for (const step of [1, 0.5, 0.25]) {
        const a = x.map(
          (v, i) => Math.round(Math.max(-1, Math.min(1, v - step * inc[i])) * 100) / 100,
        );
        const p = sample(a);
        if (cost(a, p) < cost(x, pred)) {
          pred = p;
          x = a;
          improved = true;
          break;
        }
      }
      if (!improved) break;
    }
    return { x, pred, loss: cost(x, pred) };
  };
  const seedValues = views[0].study?.seed.slice();
  if (seedValues && seedValues.length < dials.length) seedValues.push(0);
  const first = seedValues ? { x: seedValues, loss: 0 } : refine(prior);
  const second = seedValues
    ? first
    : refine(neutral.map((_, i) => (i === 0 ? 0.7 : i === 1 ? 0.85 : 0)));
  const { x } = first.loss <= second.loss ? first : second;
  // Resolve local curvature on the final subdivided surface. Only these
  // two controls may change here, keeping the upper fit and posture fixed.
  if (!seedValues && views[1].rear) {
    const reference = landmarks(views[1].rear);
    let best = Infinity,
      maxTurn = Infinity;
    const trial = (fullness: number, fold: number) => {
      if (Math.abs(fullness) > 1 || Math.abs(fold) > 1) return;
      const next = x.slice();
      next[21] = fullness;
      next[22] = fold;
      const { result } = sculpt(asset, g, h, next, { stance, reach });
      sub.update(result.vertices, result.settings);
      const shape = landmarks(silhouette(sub.positions, sub.triangles, 'seat'));
      const turn = Math.abs(shape.fold - reference.fold);
      if (turn > maxTurn) return;
      let loss = 0;
      for (let j = reference.peak - 6; j <= reference.fold + 10; j++) {
        loss +=
          (shape.edge[j] - reference.edge[j]) ** 2 +
          28 * (shape.slope[j] - reference.slope[j]) ** 2;
      }
      loss +=
        7 * turn ** 2 + 1.5 * (shape.peak - reference.peak) ** 2 + 5 * (fullness ** 2 + fold ** 2);
      if (loss < best) {
        if (!Number.isFinite(best)) maxTurn = turn;
        best = loss;
        x[21] = fullness;
        x[22] = fold;
      }
    };
    // Include the unshifted attachment as a baseline. A smaller area
    // residual cannot buy a turn regression relative to the baseline.
    const offset = foldOffset(x);
    const seed = x.slice();
    trial(0, offset / (1 + offset));
    trial(seed[21], seed[22]);
    for (const step of [0.5, 0.25, 0.125, 0.0625]) {
      const baseFull = x[21],
        baseFold = x[22];
      for (const [a, b] of [
        [-1, -1],
        [-1, 0],
        [-1, 1],
        [0, -1],
        [0, 1],
        [1, -1],
        [1, 0],
        [1, 1],
      ])
        trial(baseFull + a * step, baseFold + b * step);
    }
  }
  // Match the upper slope, apex and return to the ribcage independently.
  // A side view cannot identify medial spacing or attachment width.
  if (g && views[1].chest) {
    const ref = landmarks(views[1].chest);
    const original = x.slice();
    let best = Infinity,
      peakLimit = Infinity,
      foldLimit = Infinity;
    const evaluate = (index: number, value: number, paired = index, other = value) => {
      if (Math.abs(value) > 1 || Math.abs(other) > 1) return;
      const next = x.slice();
      next[index] = value;
      next[paired] = other;
      const { result } = sculpt(asset, g, h, next, { stance, reach });
      sub.update(result.vertices, result.settings);
      const profile = landmarks(silhouette(sub.positions, sub.triangles, 'chest'));
      const peak = Math.abs(profile.peak - ref.peak),
        fold = Math.abs(profile.fold - ref.fold);
      if (peak > peakLimit || fold > foldLimit) return;
      let loss = 48 * peak ** 2 + 48 * fold ** 2;
      for (let j = 0; j <= 90; j++) {
        const distance = profile.edge[j] - ref.edge[j];
        loss +=
          (j < ref.peak ? 2.5 : 3.2) *
          (distance ** 2 + 0.85 * Math.abs(distance) + 30 * (profile.slope[j] - ref.slope[j]) ** 2);
      }
      if (views[0].front && views[0].diagonal) {
        const sections = chestSections(asset, result.vertices);
        for (const key of ['front', 'diagonal'] as const) {
          const measures = views[0][key] ?? [];
          for (const [j, measure] of measures.entries()) {
            if (measure == null) continue;
            const residual = Math.abs(measure - sections[key][j]);
            loss += (key === 'front' ? 6.2 : 4.6) * residual * (0.55 + Math.min(5, residual));
          }
        }
      }
      loss += 60 * next[30] ** 2 + 185 * next[27] ** 2 + 35 * next[26] ** 2;
      loss += 1800 * (next[3] - original[3]) ** 2;
      loss += next.reduce((sum, v, i) => sum + 14 * (v - original[i]) ** 2 + 35 * v ** 8, 0);
      if (loss >= best) return;
      if (!Number.isFinite(best)) {
        peakLimit = Math.max(peak, 1);
        foldLimit = Math.max(fold, 1);
      }
      best = loss;
      x[index] = value;
      x[paired] = other;
    };
    evaluate(23, x[23]);
    for (const step of [0.43, 0.25, 0.16, 0.12, 0.09, 0.05, 0.03, 0.015]) {
      const indices = [28, 25, 23, 24, 13, 18, 14];
      if (views[0].front && views[0].diagonal) indices.push(29, 30, 26, 27, 3);
      for (const index of indices) {
        const current = x[index];
        evaluate(index, current - step);
        evaluate(index, current + step);
      }
      if (!views[0].front || !views[0].diagonal) continue;
      // Paired steps can preserve a landmark that either dial alone moves.
      for (const [a, b] of [
        [29, 30],
        [13, 18],
        [23, 25],
        [24, 28],
        [13, 24],
        [14, 23],
        [26, 27],
        [3, 13],
      ]) {
        const u = x[a],
          v = x[b];
        evaluate(a, u - step, b, v - step);
        evaluate(a, u - step, b, v + step);
        evaluate(a, u + step, b, v - step);
        evaluate(a, u + step, b, v + step);
      }
    }
  }
  // Resolve contacts at the midline below the pelvis by widening the stance.
  let elbow = 0;
  let pred: number[];
  for (;;) {
    const { result: mesh, profile } = sculpt(asset, g, h, x, { stance, reach, elbow });
    sub.update(mesh.vertices, mesh.settings);
    try {
      assertClear('Body');
      pred = profile;
      break;
    } catch (issue) {
      const hit = issue instanceof Error && /^Body crossing at (\d+)/.exec(issue.message);
      if (!hit) throw issue;
      const k = Number(hit[1]);
      const legs =
        Math.abs(sub.positions[k]) < (0.06 * h) / 170 && sub.positions[k + 1] < (0.94 * h) / 170;
      if (legs ? stance >= 0.2 : elbow >= 0.18) throw issue;
      if (legs) stance += 0.01;
      else elbow += 0.02;
    }
  }

  const result = {
    id,
    evaluation: study?.evaluation,
    elbow,
    name: study?.name ?? names[idx],
    gender: g,
    stance,
    reach,
    height: h,
    values: x,
    target: measured.slice(0, 21),
    pred: pred.slice(0, 21),
    base: base.slice(0, 21),
    back: views[2].values,
    boxes: views.map((v) => v.box).concat(views[0].angles ?? []),
  };
  console.log(
    id,
    [
      score(base, measured.slice(0, 21)),
      score(pred, measured.slice(0, 21)),
      score(pred, views[2].values),
    ].map((v) => (v * 100).toFixed(2)),
    x.map((v) => Math.round(v * 100)).join(' '),
  );
  fs.writeFileSync(folder + id + '.json', JSON.stringify(result));
}
