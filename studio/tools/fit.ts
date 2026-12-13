import { asset } from '../tests/model.ts';
import { dials, sculpt } from '../creator.ts';
import { Matrix } from 'ml-matrix';
import fs from 'node:fs';
import { Type as S } from 'typebox';
import { Check } from 'typebox/value';
const schema = S.Record(
  S.String(),
  S.Array(
    S.Object({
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
  return target.map((v, i) => (v == null ? 0 : pred[i] - v));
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
  const target = views[0].values.concat(views[1].values);
  const { stance, reach } = views[0];
  const sample = (x: number[]) => sculpt(asset, g, h, x, { stance, reach }).profile;
  const neutral = dials.map(() => 0);
  const base = sample(neutral);
  const lambda = 0.000023;
  const cost = (a: number[], p: number[]) =>
    error(p, target).reduce((v, r) => v + Math.min(r * r, 0.03 * Math.abs(r)), 0) +
    lambda * a.reduce((v, r) => v + r * r, 0);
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
        .add(Matrix.eye(x.length).mul(lambda * 1.5))
        .to2DArray();
      const b = jt
        .mmul(Matrix.columnVector(error(pred, target)))
        .add(Matrix.columnVector(x).mul(lambda))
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
  const first = refine(neutral);
  const second = refine(neutral.map((_, i) => (i === 0 ? 0.7 : i === 1 ? 0.85 : 0)));
  const { x, pred } = first.loss <= second.loss ? first : second;
  const result = {
    id,
    name: names[idx],
    gender: g,
    stance,
    reach,
    height: h,
    values: x,
    target,
    pred,
    base,
    back: views[2].values,
    boxes: views.map((v) => v.box),
  };
  console.log(
    id,
    [score(base, target), score(pred, target), score(pred, views[2].values)].map((v) =>
      (v * 100).toFixed(2),
    ),
    x.map((v) => Math.round(v * 100)).join(' '),
  );
  fs.writeFileSync('.local/creator/' + id + '.json', JSON.stringify(result));
}
