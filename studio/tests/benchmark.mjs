import { asset, sub } from './model.ts';
import { sculpt } from '../creator.ts';
import { chestSections, silhouette } from '../tools/profile.ts';
import fs from 'node:fs';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
const root = '.local/forma-gates/';
const digest = (s) => createHash('sha256').update(s).digest('hex');
const mean = (a) => a.reduce((x, y) => x + y, 0) / a.length;
const path = root + 'fixed.json';
const label = process.argv[2];
assert.match(label ?? '', /^[a-zA-Z0-9_-]+$/);
for (const file of ['studio/tools/profile.ts', 'studio/tests/model.ts']) {
  const original = execFileSync('git', ['show', '93272af:' + file], { encoding: 'utf8' });
  assert.equal(
    digest(fs.readFileSync(file, 'utf8').replaceAll('\r\n', '\n')),
    digest(original.replaceAll('\r\n', '\n')),
    file,
  );
}
const read = (p) => fs.readFileSync(root + p);
assert.equal(
  digest(read('hashes.json')),
  'f7b9a663d58ef73c21b1da251d52762dbe4e4de3244228ff58e82d5ff4ddae56',
);
for (const [file, hash] of Object.entries(JSON.parse(read('hashes.json'))))
  assert.equal(digest(read(file)), hash, file);
for (const split of ['dev', 'validation']) {
  const result = execFileSync(process.execPath, [
    'studio/tests/pilot.ts',
    '--frozen',
    '--crossings',
    ...(split === 'validation' ? ['--validation'] : []),
  ]);
  fs.writeFileSync(root + split + '-' + label + '.txt', result, { flag: 'wx' });
}
const pack = JSON.parse(fs.readFileSync(path));
const rows = [];
for (const row of pack) {
  const { id, gender, height, values, stance, reach, elbow } = row;
  const { profile, result } = sculpt(asset, gender, height, values.slice(), {
    stance,
    reach,
    elbow,
  });
  sub.update(result.vertices, result.settings);
  const sections = chestSections(asset, result.vertices);
  const scores = { id };
  for (const [key, v] of Object.entries({
    front: profile.slice(0, 11),
    side: profile.slice(11),
    rear: profile.slice(0, 11),
    face: sections.front,
    oblique: sections.diagonal,
    chest: row.chest && silhouette(sub.positions, sub.triangles, 'chest'),
    seat: row.seat && silhouette(sub.positions, sub.triangles, 'seat'),
  })) {
    if (!row[key]) continue;
    assert.equal(row[key].length, v.length);
    const scale = ['front', 'side', 'rear'].includes(key) ? 500 : 1;
    const errors = row[key].flatMap((n, i) => (n == null ? [] : [Math.abs(n - v[i]) * scale]));
    if (!errors.length) continue;
    assert.ok(errors.every(Number.isFinite), id + key);
    scores[key] = mean(errors);
  }
  rows.push(scores);
}
fs.writeFileSync(root + process.argv[2] + '.json', JSON.stringify(rows, null, 2), { flag: 'wx' });
const base = JSON.parse(read('93272af.json')),
  trial = JSON.parse(read(label + '.json'));
assert.equal(trial.length, 62);
for (const [i, row] of trial.entries()) {
  assert.equal(row.id, base[i].id);
  assert.deepEqual(Object.keys(row), Object.keys(base[i]));
}
const gates = [];
function gate(name, score, limit) {
  assert.ok(Number.isFinite(score));
  gates.push(score <= limit);
  console.log(score <= limit ? 'PASS' : 'FAIL', name, score.toFixed(4), 'limit', limit.toFixed(4));
}
for (const key of ['front', 'side', 'rear', 'face', 'oblique', 'chest', 'seat']) {
  const group = (rows) =>
    rows
      .filter((r) => key in r)
      .map((r) => r[key])
      .sort((a, b) => a - b);
  const x = group(base),
    y = group(trial);
  assert.ok(y.every((v) => Number.isFinite(v) && v >= 0));
  const p90 = Math.ceil(x.length * 0.9) - 1;
  const worst = trial
    .flatMap((r, i) => (key in r ? [{ id: r.id, delta: r[key] - base[i][key] }] : []))
    .sort((a, b) => b.delta - a.delta)[0];
  console.log(
    key,
    x.length,
    'baseline',
    mean(x).toFixed(4),
    'error reduction',
    (100 * (1 - mean(y) / mean(x))).toFixed(2) + '%',
    'largest increase',
    worst.id,
    worst.delta.toFixed(4),
  );
  gate(
    key + ' mean',
    mean(y),
    mean(x) * (['face', 'oblique', 'chest', 'seat'].includes(key) ? 0.8 : 1),
  );
  gate(key + ' p90', y[p90], x[p90]);
}
let crossings = 0;
for (const split of ['dev', 'validation']) {
  function load(tag) {
    const b = read(split + '-' + tag + '.txt');
    const lines = b
      .toString(b[0] === 255 ? 'utf16le' : 'utf8')
      .trimStart()
      .split(/\r?\n/);
    const rows = lines.filter((l) => l.startsWith('CASE ')).map((l) => JSON.parse(l.slice(5)));
    assert.equal(rows.length, split === 'dev' ? 60 : 30);
    if (tag === label) {
      const checks = lines.filter((l) => l.startsWith('CHECKED ')).sort();
      const expected = rows
        .flatMap((r) => Array(r.index === 9 ? 5 : 1).fill('CHECKED ' + r.k + ' ' + r.index))
        .sort();
      assert.deepEqual(checks, expected, 'Missing or duplicate crossing check');
    }
    const crossed = new Set(
      lines.filter((l) => l.startsWith('CROSS ')).map((l) => l.split(' ').slice(1, 3).join('/')),
    );
    return {
      rows,
      crossed,
      err: rows
        .filter((r) => r.index === 9)
        .map((r) => {
          assert.ok(Number.isFinite(r.clearanceMm));
          return Math.abs(r.clearanceMm);
        }),
    };
  }
  const a = load('93272af'),
    b = load(label);
  for (const [i, r] of b.rows.entries())
    for (const key of ['k', 'id', 'index', 'pressure', 'delta', 'azimuth'])
      assert.equal(r[key], a.rows[i][key]);
  gate(split + ' mean absolute wrist gap (mm)', mean(b.err), mean(a.err) / 10);
  gate(split + ' worst wrist gap (mm)', Math.max(...b.err), 3);
  gate(split + ' new crossing cases', [...b.crossed].filter((k) => !a.crossed.has(k)).length, 0);
  crossings += b.crossed.size;
}
gate('crossing cases', crossings, 1);
console.log(
  gates.every(Boolean)
    ? 'Geometry passed. Human reference and blind review still required.'
    : 'Geometry target not met.',
);

if (!gates.every(Boolean)) process.exitCode = 1;
