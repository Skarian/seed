import { applyBuild } from '../study.ts';
import { library } from '../library.ts';
import { asset, sub, assertClear, enclosed } from './model.ts';
import { defaults } from '../panel.ts';
import { surface, resolvePalm } from '../surface.ts';
import { prepare } from '../cast.ts';
import { compose } from '../poses.ts';
import { Vector3, Ray, Triangle } from 'three';

import { indentation } from '../volume.ts';
import fs from 'node:fs';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
const root = '.local/forma-gates/';
function read(file, sha) {
  const data = fs.readFileSync('.local/abdomen-' + file + '.csv');
  assert.equal(createHash('sha256').update(data).digest('hex').toUpperCase(), sha);
  const [header, ...rows] = data.toString().trim().split(/\r?\n/);
  const keys = header.split(',');
  return rows.map((row) => {
    const values = row.split(',');
    return Object.fromEntries(keys.map((key, i) => [key, values[i]]));
  });
}
const input = read('S1', 'CE9E4039EA5F7D3141C3158C0653DCFB98646CF5B00842FA02357CFA79907E17');
const profiles = read(
  'screened',
  '0DA088361CCC7A5168AE56F79ACE6290BC1ED71A366241F568C5D452E70BDA91',
);
const people = input.filter((x) => /^P\d\d$/.test(x.id));
assert.equal(people.length, 118);
assert.equal(profiles.length, 46);
const mean = (x) => x.reduce((a, b) => a + b, 0) / x.length;
const sort = (x) => x.slice().sort((a, b) => a - b);
const force = (row, d) => {
  assert.ok(d <= +row.fitMaxDispl);
  let f = 0;
  for (let i = 1; i <= Number(row.fitModel.at(-1)) + 1; i++) f = f * d + Number(row['p' + i]);
  assert.ok(Number.isFinite(f));
  return f;
};
const curves = [];
let missed = 0;
for (const row of people) {
  const max = +input.find((r) => r.id === 'rangeMean' && r.position === row.position).fitMaxDispl;
  const training = people.filter((r) => r.id !== row.id && r.position === row.position);
  const grid = [0.25, 0.5, 0.75, 1].map((t) => t * max);
  let xy = 0,
    xx = 0;
  for (const r of training)
    for (const d of grid)
      if (d <= +r.fitMaxDispl) {
        xy += d * force(r, d);
        xx += d * d;
      }
  const samples = [];
  for (const d of grid) {
    const a = sort(training.filter((r) => d <= +r.fitMaxDispl).map((r) => force(r, d)));
    if (a.length < 5 || d > +row.fitMaxDispl) {
      missed++;
      continue;
    }
    samples.push({
      d,
      force: force(row, d),
      trim: mean(a.slice(1, -1)),
      linear: (d * xy) / xx,
      median: mean([a[Math.floor((a.length - 1) / 2)], a[Math.floor(a.length / 2)]]),
    });
  }
  assert.ok(samples.length);
  curves.push({
    id: row.id,
    site: row.position,
    samples,
    ...Object.fromEntries(
      ['linear', 'median', 'trim'].map((k) => [
        k,
        mean(samples.map((s) => Math.abs(s.force - s[k]))),
      ]),
    ),
  });
}
const subjects = Object.entries(Object.groupBy(curves, (r) => r.id)).map(([id, rows]) => ({
  id,
  trim: mean(rows.map((r) => r.trim)),
  linear: mean(rows.map((r) => r.linear)),
  median: mean(rows.map((r) => r.median)),
}));
assert.equal(subjects.length, 10);
const skin = profiles.map((row) => {
  const samples = Array.from({ length: 21 }, (_, i) => {
    const x = +row.x_min_mm + ((row.x_max_mm - row.x_min_mm) * i) / 20;
    const u = [3, 2, 1, 0].reduce((v, j) => v * x + Number(row['u' + j]), 0);
    const kernel = -row.depth_mm * Math.max(0, 1 - (x / 111) ** 2) ** 4;
    return { x, u, kernel };
  });
  return {
    site: row.site,
    depth: +row.depth_mm,
    samples,
    zero: mean(samples.map((s) => Math.abs(s.u))),
    kernel: mean(samples.map((s) => Math.abs(s.u - s.kernel))),
  };
});

function membrane(depth, length, h) {
  const end = 110 / h,
    u = indentation(depth, length, h, 10, end);
  for (let i = 1; i < end; i++) {
    const residual =
      (2 * i + i * (h / length) ** 2) * u[i] - (i - 0.5) * u[i - 1] - (i + 0.5) * u[i + 1];
    assert.ok(residual >= -1e-8);
    if (i * h > 10 || u[i] > depth - 10 + Math.sqrt(100 - (i * h) ** 2) + 1e-9)
      assert.ok(Math.abs(residual) < 1e-8);
  }
  return (x) => {
    assert.ok(x >= 0 && x < 110);
    const i = Math.floor(x / h);
    return -u[i] - (x / h - i) * (u[i + 1] - u[i]);
  };
}
const dev = skin.filter((r) => /^R[1-4]$/.test(r.site));
assert.equal(dev.length, 15);
const candidates = Array.from({ length: 79 }, (_, j) => {
  const length = j + 2;
  return {
    length,
    error: mean(
      dev.map((r) => {
        const predict = membrane(r.depth, length, 0.125);
        return mean(r.samples.map((s) => Math.abs(predict(s.x) - s.u)));
      }),
    ),
  };
});
const best = candidates.reduce((a, b) => (a.error <= b.error ? a : b));
console.log('development', best);
assert.equal(missed, 39);
console.table(subjects);
console.log('omitted', missed);
for (const key of ['linear', 'median', 'trim'])
  console.log(key, mean(subjects.map((r) => r[key])), Math.max(...subjects.map((r) => r[key])));
if (process.argv.includes('--dev')) process.exit(0);
for (const r of skin) {
  const coarse = membrane(r.depth, best.length, 0.125),
    fine = membrane(r.depth, best.length, 0.0625);
  for (const s of r.samples) {
    s.gaussian = -r.depth * Math.exp((-s.x * s.x) / (20 * r.depth));
    s.membrane = coarse(s.x);
    s.fine = fine(s.x);
  }
  for (const key of ['gaussian', 'membrane', 'fine'])
    r[key] = mean(r.samples.map((s) => Math.abs(s[key] - s.u)));
}
const groups = {
  dev,
  lateralAndBack: skin.filter((r) => /^R[56]$/.test(r.site)),
  active: skin.filter((r) => r.site.startsWith('A')),
  transfer: skin.filter((r) => !dev.includes(r)),
  all: skin,
};
assert.equal(groups.transfer.length, 31);
const transfer = sort(groups.transfer.map((r) => r.membrane));
for (const key of ['zero', 'kernel']) {
  const baseline = sort(groups.transfer.map((r) => r[key]));
  const tail = Math.ceil(0.9 * transfer.length) - 1;
  assert.ok(mean(transfer) < mean(baseline) && transfer[tail] < baseline[tail]);
}
for (const [name, rows] of Object.entries(groups)) {
  console.log(name, rows.length);
  for (const key of ['zero', 'kernel', 'gaussian', 'membrane', 'fine']) {
    const a = sort(rows.map((r) => r[key]));
    console.log(key, mean(a), a[Math.ceil(0.9 * a.length) - 1]);
  }
}
console.log(
  'max step difference',
  Math.max(...skin.flatMap((r) => r.samples.map((s) => Math.abs(s.fine - s.membrane)))),
);
console.log(
  'worst',
  skin
    .slice()
    .sort((a, b) => b.membrane - a.membrane)
    .slice(0, 3)
    .map((r) => [r.site, r.depth, r.membrane]),
);

// Synthetic supine torso, approximate chart landmarks, no activation
// model. Keep the two-sided axial average of the radial1 diagnostic.
const rows = skin.filter((r) => /^[AR][1-4]$/.test(r.site));
const shape = { ...defaults, gender: 0, height: 170, bellySoft: 0.5 };
const { prepared, mask, rig } = prepare(asset, { shape });
const pose = compose(
  prepared,
  { name: 'Supine', group: 'Low', joints: { root: [-90] } },
  shape,
  mask,
);
const rest = surface(prepared, rig, pose, mask, shape, false);
const center = new Vector3();
const partner = {
  prepared: { model: { settings: { height: (170 * 10) / 22 } } },
  position: (key) => (key === 'wrist.L' ? center : new Vector3(0, 20, 0)),
};
const x = sub.positions,
  t = sub.triangles,
  q = new Vector3(),
  tri = new Triangle();
const ray = new Ray(new Vector3(), new Vector3(0, -1, 0));
function height(a, b) {
  ray.origin.set(a, 4, b);
  let y = -Infinity,
    dist = Infinity;
  for (let j = 0; j < t.length; j += 3) {
    const i = t[j] * 3;
    if (Math.abs(x[i] - a) > 0.09 || Math.abs(x[i + 2] - b) > 0.09) continue;
    tri.a.fromArray(x, i);
    tri.b.fromArray(x, t[j + 1] * 3);
    tri.c.fromArray(x, t[j + 2] * 3);
    if (ray.intersectTriangle(tri.a, tri.b, tri.c, false, q)) y = Math.max(y, q.y);
    dist = Math.min(dist, tri.closestPointToPoint(center, q).distanceTo(center));
  }
  return [y, dist];
}
for (const r of rows) {
  const [cx, cy] = [
    [0, 0.228],
    [-0.047, 0.14],
    [-0.047, 0.075],
    [-0.094, 0.14],
  ][Number(r.site[1]) - 1];
  const idx = landmark(cx, cy);
  sub.update(rest.vertices, shape);
  center.fromArray(x, idx);
  const { x: a, z: b } = center;
  const zero = height(a, b)[0];
  center.y = zero + 0.01 - r.depth / 1000;
  const heights = () =>
    r.samples.map(({ x }) => mean([height(a, b + x / 1000)[0], height(a, b - x / 1000)[0]]));
  const old = heights();
  const v = rest.vertices.slice();
  const settled = resolvePalm(v, rig, partner, mask, shape);
  sub.update(v, shape);
  const h = heights();
  const error = mean(h.map((y, i) => Math.abs((y - old[i]) * 1000 - r.samples[i].u)));

  const [peak, dist] = height(a, b);
  assert.ok(settled && Number.isFinite(error) && Math.abs(dist - 0.01) < 0.0005);
  r.mesh = {
    error,
    gap: dist * 1000 - 10,
    depth: (zero - peak) * 1000,
    displacement: h.map((y, i) => (y - old[i]) * 1000),
  };
}

for (const condition of ['R', 'A']) {
  const values = sort(rows.filter((r) => r.site.startsWith(condition)).map((r) => r.mesh.error));
  assert.equal(values.length, 15);
  const tail = Math.ceil(values.length * 0.9) - 1;
  for (const key of ['zero', 'kernel']) {
    const baseline = sort(rows.filter((r) => r.site.startsWith(condition)).map((r) => r[key]));
    assert.ok(mean(values) < mean(baseline) && values[tail] < baseline[tail]);
  }
  console.log(
    'supine mesh',
    condition,
    values.length,
    mean(values),
    values[Math.ceil(values.length * 0.9) - 1],
  );
}
fs.writeFileSync(
  root + 'indentation.json',
  JSON.stringify({
    source:
      'Remus et al. 2024, CC BY 4.0, doi:10.3389/fbioe.2024.1384062, S1 and T5. Screened profiles and derived numerical predictions.',
    subjects,
    curves,
    missed,
    candidates,
    best,
    skin,
  }),
);

function landmark(cx, cy) {
  let best = Infinity,
    idx = 0;
  for (let i = 0; i < asset.chart.length; i += 3) {
    const c = asset.chart;
    if (c[i + 2] < 0.04) continue;
    const d = (c[i] - cx) ** 2 + (c[i + 1] - cy) ** 2;
    if (d < best) {
      idx = i;
      best = d;
    }
  }
  return idx;
}

// Test the final surface independently of the contact patch. The solver
// can report success when a triangle was never included in its search.
if (process.argv.includes('--thigh')) {
  const normal = new Vector3(),
    point = new Vector3();
  const wrist = new Vector3(),
    elbow = new Vector3(),
    farAway = new Vector3(0, 20, 0);
  const load = {
    prepared: { model: { settings: { height: 170 } } },
    position: (key) => (key === 'wrist.L' ? wrist : key === 'lowerarm01.L' ? elbow : farAway),
  };
  function signedGap() {
    let closest = Infinity;
    for (let j = 0; j < t.length; j += 3) {
      tri.a.fromArray(x, 3 * t[j]);
      tri.b.fromArray(x, 3 * t[j + 1]);
      tri.c.fromArray(x, 3 * t[j + 2]);
      tri.closestPointToPoint(wrist, q);
      const d = q.distanceTo(wrist);
      if (d < Math.abs(closest)) closest = tri.getNormal(normal).dot(q.sub(wrist)) > 0 ? -d : d;
    }
    return 1000 * closest - 22;
  }
  for (const id of [0, 12, 16, 13, 15, 17, 18, 21, 22]) {
    const build = id ? applyBuild({ ...defaults, gender: Number(id !== 16) }, id) : shape;
    const actor = prepare(asset, { shape: build });
    const flat = compose(
      actor.prepared,
      { name: 'Supine', group: 'Low', joints: { root: [-90] } },
      build,
      actor.mask,
    );
    const unloaded = surface(actor.prepared, actor.rig, flat, actor.mask, build, false);
    sub.update(unloaded.vertices, build);
    const initial = x.slice(),
      volume = enclosed(initial, t);
    for (const [cx, cy] of [
      [-0.082, -0.074],
      [-0.12, -0.14],
      [0.13, -0.21],
      [0.1, -0.015],
      [0.095, 0.045],
    ]) {
      const start = new Vector3().fromArray(initial, landmark(cx, cy));
      if (!id && cy === -0.074) start.set(-0.05, 0.17147419782307205, 0.06);
      if (process.argv.includes('--timing') && [0, 16, 15].includes(id)) {
        wrist.copy(start);
        elbow.copy(start);
        elbow.y += 0.28;
        const samples = [];
        for (let j = 0; j < 110; j++) {
          const input = unloaded.vertices.slice();
          const before = performance.now();
          const solved = resolvePalm(input, actor.rig, load, actor.mask, build);
          const elapsed = performance.now() - before;
          assert.ok(solved);
          if (j >= 30) samples.push(elapsed);
        }
        samples.sort((a, b) => a - b);
        console.log('wrist-ms', id, cy, {
          median: (samples[39] + samples[40]) / 2,
          p95: samples[75],
        });
      }
      let previous,
        gap = 0,
        drift = 0,
        step = 0,
        remote = 0;
      for (let depth = 0; depth <= 36; depth++) {
        wrist.copy(start);
        wrist.y += (22 - depth) / 1000;
        elbow.copy(wrist);
        elbow.y += 0.28;
        const skinVertices = unloaded.vertices.slice();
        assert.ok(
          resolvePalm(skinVertices, actor.rig, load, actor.mask, build),
          [id, cy, depth].join('/'),
        );
        sub.update(skinVertices, build);
        if (depth === 36) assertClear('Body');
        drift = Math.max(drift, Math.abs(enclosed(x, t) - volume));
        for (let i = 0; i < x.length; i += 3) {
          if (previous)
            step = Math.max(
              step,
              point.fromArray(x, i).distanceTo(q.fromArray(previous, i)) * 1000,
            );
          if (point.fromArray(initial, i).distanceToSquared(start) > 0.15 ** 2)
            remote = Math.max(remote, point.distanceTo(q.fromArray(x, i)) * 1000);
        }
        previous = x.slice();
        if (depth < 9) continue;
        gap = Math.max(gap, Math.abs(signedGap()));
      }
      console.log('thigh', id, cy, { gap, drift, step, remote });
      assert.ok(gap <= 1 && drift < 2 && step <= 1.5);
    }
    // The resting forearm already occupies the tangent point on the lap.
    const entry = library[3];
    const seated = compose(actor.prepared, entry, build, actor.mask);
    const lap = surface(actor.prepared, actor.rig, seated, actor.mask, build, entry.seat);
    const rootPosition = actor.rig.position('root');
    sub.update(lap.vertices, build, lap.seat, rootPosition);
    assertClear('Body');
    const target = new Vector3().fromArray(x, landmark(0.14, -0.29));
    const axis = new Vector3();
    for (let j = 0; j < t.length; j += 3) {
      tri.a.fromArray(x, 3 * t[j]);
      tri.b.fromArray(x, 3 * t[j + 1]);
      tri.c.fromArray(x, 3 * t[j + 2]);
      const w = Math.max(0, 1 - tri.getMidpoint(q).distanceToSquared(target) / 0.04 ** 2);
      if (w) axis.addScaledVector(tri.getNormal(normal), tri.getArea() * w * w);
    }
    axis.normalize();
    wrist.copy(target).addScaledVector(axis, 0.022);
    const origin = signedGap();
    assert.ok(origin < -8);
    let blocked = 0;
    for (let depth = 0; depth <= 36; depth++) {
      wrist.copy(target).addScaledVector(axis, (22 - depth) / 1000);
      elbow.copy(wrist).addScaledVector(axis, 0.28);
      const skinVertices = lap.vertices.slice();
      const free = resolvePalm(skinVertices, actor.rig, load, actor.mask, build);
      sub.update(skinVertices, build, lap.seat, rootPosition);
      const gap = signedGap();
      if (!depth) assert.ok(!free && gap > origin + 5);
      if (free) assert.ok(Math.abs(gap) <= 1, [id, depth, gap].join('/'));
      else blocked++;
      if (depth === 36) {
        assert.ok(free);
        assertClear('Body');
      }
    }
    console.log('lap', id, { origin, blocked });
  }
}
