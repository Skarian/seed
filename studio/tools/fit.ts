import { asset, assertClear, sub } from '../tests/model.ts';
import { dials, sculpt } from '../creator.ts';
import { Matrix } from 'ml-matrix';
import fs from 'node:fs';
import { Type as S } from 'typebox';
import { Check } from 'typebox/value';
const schema = S.Record(
  S.String(),
  S.Array(
    S.Object({
      extra: S.Array(S.Number()),
      stance: S.Number(),
      reach: S.Number(),
      box: S.Array(S.Number(), { minItems: 4, maxItems: 4 }),
      values: S.Array(S.Union([S.Number(), S.Null()])),
    }),
    { minItems: 3, maxItems: 3 },
  ),
);
const targets: unknown = JSON.parse(fs.readFileSync('.local/creator/targets.json', 'utf8'));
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
  return target.map((v, i) =>
    v == null ? 0 : (pred[i] - v) * (i < 21 ? 1 : i >= 31 ? 0.96 : i % 2 === 0 ? 0.88 : 0.55),
  );
}
function score(pred: number[], target: Target) {
  return (
    error(pred, target).reduce((a, b) => a + Math.abs(b), 0) /
    target.filter((v) => v != null).length
  );
}
for (const [id, views] of Object.entries(targets)) {
  if (!/^[FM](0[1-9]|10)$/.test(id)) throw Error('Invalid subject');
  const g = Number(id.startsWith('F')),
    idx = +id.slice(1) - 1 + 10 * (1 - g),
    h = heights[idx];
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
  if (g) {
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
  const { stance, reach } = views[0];
  const sample = (x: number[]) => {
    const { profile, extra } = sculpt(asset, g, h, x, { stance, reach });
    return profile.concat(extra);
  };
  const neutral = dials.map(() => 0);
  const base = sample(neutral);
  // Approximate tone from the art direction of each synthetic sheet. A
  // silhouette alone cannot distinguish a muscular frame from a softer one.
  const tone = [
    0.32, -0.42, 0.85, -0.23, -0.45, 0.18, -0.48, 0.03, 0.74, 0.08, 0.78, -0.29, 0.34, 0.81, -0.15,
    0.98, -0.05, -0.48, 0.65, 0.55,
  ][idx];
  const prior = neutral.slice();
  prior[1] = tone;
  // The front width is usually occluded by the arms. Use a soft size
  // estimate from each sheet alongside the measured profile.
  if (g) prior[3] = [0.28, 0.06, 0.22, 0.51, 0.04, 0.49, 0.22, 0.17, 0.32, 0.76][idx];
  prior[12] = [
    0.08, -0.34, -0.35, 0.56, -0.19, 0.05, 0.48, -0.25, 0.13, -0.07, -0.45, 0.72, -0.51, -0.24, 0.1,
    -0.55, 0.21, -0.33, 0.47, -0.27,
  ][idx];
  const penalty: number[] = neutral.map((_, i) =>
    i === 1 ? 0.0024 : i === 12 ? 0.00095 : 0.00004,
  );
  if (g) penalty[3] = 0.0019;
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
  const first = refine(prior);
  const second = refine(neutral.map((_, i) => (i === 0 ? 0.7 : i === 1 ? 0.85 : 0)));
  const { x, pred } = first.loss <= second.loss ? first : second;
  const { result: mesh } = sculpt(asset, g, h, x, { stance, reach });
  sub.update(mesh.vertices, mesh.settings);
  assertClear('Body');
  const result = {
    id,
    name: names[idx],
    gender: g,
    stance,
    reach,
    height: h,
    values: x,
    target: measured.slice(0, 21),
    pred: pred.slice(0, 21),
    base: base.slice(0, 21),
    back: views[2].values,
    boxes: views.map((v) => v.box),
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
  fs.writeFileSync('.local/creator/' + id + '.json', JSON.stringify(result));
}
