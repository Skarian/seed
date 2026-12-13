import { inertia } from '../dynamics.ts';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import assert from 'node:assert/strict';
import { Matrix, SVD } from 'ml-matrix';
import { Matrix4, Matrix3, Quaternion, Vector3 } from 'three';
import { asset, sub } from './model.ts';
import { prepare } from '../cast.ts';
import { surface } from '../surface.ts';
import { presetPose } from '../character/posing.ts';
import { applyBuild } from '../study.ts';
import { defaults } from '../panel.ts';

// DynaBreastLite, Liu et al. See LINEUP.md. Only accept the pinned little-endian
// float64 landmark array. No pickle loader, meshes or network access required.
const file = readFileSync(process.argv[2]);
assert.equal(
  createHash('sha256').update(file).digest('hex'),
  '5b3cbc21ff98199775c76ae008ed9db9b01cb586057fb11ec3f08fa91da13f15',
);
const holdout = process.argv.includes('--holdout');
const start = holdout ? 4115 : 0,
  end = holdout ? 6115 : 4000;
const refs = [0, 1, 3, 4, 25, 26, 27];
function point(frame: number, id: number) {
  const offset = 128 + 24 * (frame * 30 + id);
  return new Vector3(
    file.readDoubleLE(offset),
    file.readDoubleLE(offset + 16),
    -file.readDoubleLE(offset + 8),
  );
}
function torso(frame: number) {
  const points = refs.map((id) => point(frame, id));
  const origin = points.reduce((sum, p) => sum.add(p), new Vector3()).divideScalar(points.length);
  return { origin, cloud: new Matrix(points.map((p) => p.sub(origin).toArray())) };
}
const reference = Matrix.zeros(refs.length, 3);
const zero = new Vector3();
for (let i = 0; i < 400; i++) {
  const { cloud, origin } = torso(i);
  reference.add(cloud);
  zero.add(origin);
}
reference.div(400);
zero.divideScalar(400);
const frames = Array.from({ length: end - start }, (_, n) => {
  const frame = n + start;
  const { origin, cloud } = torso(frame);
  const svd = new SVD(cloud.transpose().mmul(reference));
  const rotation = svd.leftSingularVectors.mmul(svd.rightSingularVectors.transpose());
  const matrix = new Matrix4().setFromMatrix3(
    new Matrix3().fromArray(rotation.to1DArray()).transpose(),
  );
  assert.ok(matrix.determinant() > 0.999);
  const q = new Quaternion().setFromRotationMatrix(matrix);
  const inv = q.clone().invert();
  const observed = [29, 28].map((id) => point(frame, id).sub(origin).applyQuaternion(inv));
  return { q, inv, observed, translation: origin.sub(zero).multiplyScalar(0.001) };
});
const conversion = new Quaternion().setFromAxisAngle(new Vector3(1, 0, 0), -Math.PI / 2);
const shape = applyBuild(defaults, process.argv.includes('--second') ? 'lineup6' : 'lineup3');
const { prepared, rig, mask } = prepare(asset, { shape });
const pose = presetPose();
const rest = surface(prepared, rig, pose, mask, shape, false);
sub.update(asset.chart);
const chart = sub.positions.slice();
sub.update(rest.vertices, rest.settings);
const apex = [-1, 1].map((side) => {
  let best = -Infinity,
    index = 0;
  for (let i = 0; i < chart.length; i += 3) {
    if (
      chart[i] * side < 0.043 ||
      chart[i] * side > 0.151 ||
      chart[i + 1] < 0.265 ||
      chart[i + 1] > 0.43
    )
      continue;
    if (sub.positions[i + 2] > best) {
      best = sub.positions[i + 2];
      index = i;
    }
  }
  return index;
});
const root = rig.position('root');
const sample = (idx: number) => new Vector3().fromArray(sub.positions, idx).sub(root);
const initial = apex.map(sample);
// Place the tracker origin above and behind the bilateral apex midpoint.
// Only the seven reference markers feed the moving rigid transform.
const pivot = initial[0]
  .clone()
  .lerp(initial[1], 0.5)
  .add(new Vector3(0, 0.078, -0.078));
const rows: number[][] = [];
const stride = process.argv.includes('--25hz') ? 4 : 1;
for (const [i, { q, inv, translation, observed }] of frames.entries()) {
  if (i % stride !== 0) continue;
  pose.rotations.root = conversion.clone().invert().multiply(q).multiply(conversion).toArray();
  pose.position = pivot.clone().sub(pivot.clone().applyQuaternion(q)).add(translation).toArray();
  const motion = inertia(rig, { pose, shape, seated: false }, false, i === 0, 10 * i);
  if (i < 100) continue;
  const result = surface(prepared, rig, pose, mask, shape, false, motion);
  sub.update(result.vertices, result.settings);
  const estimates = apex.map((idx, k) =>
    sample(idx)
      .sub(new Vector3(...pose.position))
      .applyQuaternion(inv)
      .sub(initial[k])
      .multiplyScalar(1000),
  );
  rows.push([...observed, ...estimates].flatMap((p) => p.toArray()));
}
// Center each trace once to remove the constant shape mismatch. No
// per-stride normalization, fitted gain or time alignment is applied.
const means = rows[0].map((_, k) => rows.reduce((s, r) => s + r[k], 0) / rows.length);
const centered = rows.map((row) => row.map((v, k) => v - means[k]));
const axes = Array.from({ length: 6 }, (_, k) => {
  let measured = 0,
    model = 0,
    cross = 0,
    error = 0;
  for (const row of centered) {
    const a = row[k],
      b = row[k + 6];
    measured += a * a;
    model += b * b;
    cross += a * b;
    error += (a - b) ** 2;
  }
  return {
    measuredRms: Math.sqrt(measured / rows.length),
    modelRms: Math.sqrt(model / rows.length),
    correlation: cross / Math.sqrt(measured * model),
    rmse: Math.sqrt(error / rows.length),
  };
});
const rms3d = (key: 'measuredRms' | 'rmse') =>
  Math.sqrt(axes.reduce((s, a) => s + a[key] ** 2, 0) / 2);
const summary = {
  hz: 100 / stride,
  start: start + 100,
  end,
  count: rows.length,
  apex,
  rigidMm: rms3d('measuredRms'),
  modelMm: rms3d('rmse'),
  axes,
};
console.log(JSON.stringify(process.argv.includes('--trace') ? { ...summary, rows } : summary));
