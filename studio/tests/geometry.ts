import assert from 'node:assert/strict';
import test from 'node:test';
import { Ray, Vector3 } from 'three';
import { asset } from './model.ts';
import { config, createRestModel } from '../character/kernel.ts';
import { evaluatePose, prepareCharacter, mirrorPose, CHAINS } from '../character/posing.ts';
import { library, compose, dragJoint, pinsFor } from '../poses.ts';
import { surface, subdivision } from '../surface.ts';
import { applyBuild, readStudy, initial } from '../study.ts';
import { prepare } from '../cast.ts';
import { tissueContact } from '../contacts.ts';
import { defaults } from '../panel.ts';

const sub = subdivision(asset.arrays.triangles, asset.chart);
for (const [label, indices, count] of [
  ['base', asset.arrays.triangles, asset.meta.vertexCount],
  ['smooth', sub.triangles, sub.positions.length / 3],
] as const) {
  await test(label + ' topology is closed and consistently wound', () => {
    const seen = new Set<number>();
    for (let i = 0; i < indices.length; i++) {
      const a = indices[i],
        b = indices[i % 3 === 2 ? i - 2 : i + 1];
      assert.ok(a < count && b < count && a !== b);
      assert.ok(!seen.has(a * count + b));
      seen.add(a * count + b);
    }
    for (const k of seen) assert.ok(seen.has((k % count) * count + Math.floor(k / count)));
  });
}
function measure(vertices: Float32Array, edges: Float32Array) {
  let low = Infinity,
    stretch = 0;
  for (let i = 1; i < vertices.length; i += 3) low = Math.min(low, vertices[i]);
  for (let j = 0; j < edges.length; j += 3) {
    const a = edges[j],
      b = edges[j + 1];
    const length = Math.hypot(
      vertices[a] - vertices[b],
      vertices[a + 1] - vertices[b + 1],
      vertices[a + 2] - vertices[b + 2],
    );
    stretch = Math.max(stretch, length / Math.sqrt(edges[j + 2]));
  }
  return { low, stretch };
}
const builds = [
  defaults,
  ...config.builds.flatMap((_, index) =>
    [0, 1].map((gender) => applyBuild({ ...defaults, gender, height: gender ? 154 : 194 }, index)),
  ),
];
if (process.argv.includes('--stress')) {
  for (const [i, profile] of config.profiles.entries()) {
    if (!Object.keys(profile.values).length) continue;
    for (const gender of [0, 1])
      builds.push(applyBuild(applyBuild({ ...defaults, gender }, 0), 'region' + i));
  }
  const groups = new Set([...config.regions.map((r) => r.group), 'All']);
  const ends = [0, 1].flatMap((gender) =>
    (['min', 'max'] as const).map((limit) => ({ gender, limit })),
  );
  for (const { gender, limit } of ends)
    for (const group of groups) {
      const max = limit === 'max';
      const shape = applyBuild({ ...defaults, gender }, 0);
      for (const r of config.regions.filter((item) => group === 'All' || item.group === group))
        shape[r.key] = r[limit];
      if (group === 'All' || group === 'Bust')
        Object.assign(shape, { cupsize: Number(max), bustSoft: Number(max) });
      if (group === 'All')
        Object.assign(shape, {
          height: max ? 265 : 95,
          headSize: max ? 1.65 : 0.78,
          weight: Number(max),
          muscle: Number(max),
          gluteSoft: Number(max),
          bellySoft: Number(max),
        });
      builds.push(shape);
    }
  let seed = 83;
  const random = () => (seed = (Math.imul(1664525, seed) + 1013904223) >>> 0) / 4294967296;
  for (let i = 0; i < 72; i++) {
    const shape: Record<string, number> = {
      ...defaults,
      gender: random(),
      weight: random(),
      muscle: random(),
      cupsize: random(),
      height: 95 + 170 * random(),
      headSize: 0.78 + random() * 0.87,
      bustSoft: random(),
      bellySoft: random(),
      gluteSoft: random(),
    };
    for (const { key, min, max } of config.regions) shape[key] = min + (max - min) * random();
    builds.push(shape);
  }
}
for (const [index, shape] of builds.entries()) {
  await test('all poses for build ' + index, () => {
    const { prepared: prep, rig, mask: m } = prepare(asset, { shape });
    for (const entry of library) {
      const pose = compose(prep, entry, shape, m);
      const { vertices, seat } = surface(prep, rig, pose, m, shape, entry.seat);
      sub.update(vertices, shape);
      assert.ok(sub.positions.every(Number.isFinite), entry.name);
      if (entry.seat)
        assert.ok(seat !== null && seat > 0.15 && seat < 0.9, entry.name + ' seat ' + seat);
      else assert.equal(seat, null);
      if (entry.support && seat !== null) {
        let palm = Infinity,
          heel = Infinity,
          tips = Infinity,
          hip = Infinity;
        for (const [i, label] of asset.dominant.entries()) {
          const height = vertices[3 * i + 1] - seat;
          if (label.endsWith(entry.support) && /^(wrist|finger|metacarpal)/.test(label))
            palm = Math.min(palm, height);
          if (label === 'wrist.' + entry.support) heel = Math.min(heel, height);
          if (label === 'finger2-3.' + entry.support) tips = Math.min(tips, height);
          if (/^(root|pelvis|upperleg)/.test(label)) hip = Math.min(hip, height);
        }
        if (index < 43)
          assert.ok(
            Math.max(heel, tips) < (0.01 * shape.height) / 170,
            'Hand contact ' + [heel, tips],
          );
        assert.ok(Math.abs(palm) < 0.005, entry.name + ' support gap ' + palm);
        assert.ok(Math.abs(hip) < 0.003, entry.name + ' seat gap ' + hip);
      }
      if (entry.floor && index < 43) {
        const contact = [Infinity, Infinity, Infinity, Infinity];
        for (const [i, n] of asset.dominant.entries()) {
          const zone = ['head', 'spine', 'foot.L', 'foot.R'].indexOf(
            n.replace(/spine\d+/, 'spine'),
          );
          if (zone >= 0) contact[zone] = Math.min(contact[zone], vertices[i * 3 + 1]);
        }
        assert.ok(
          Math.max(...contact) < (0.012 * shape.height) / 170,
          'Recline support ' + contact,
        );
      }
      const { low, stretch } = measure(vertices, prep.edges);
      assert.ok(Math.abs(low) < 0.01, entry.name + ' floor ' + low);
      assert.ok(stretch < 2, entry.name + ' edge strain ' + stretch);
      assert.deepEqual(mirrorPose(mirrorPose(pose)), pose);
    }
  });
}
await test('arm and leg drags preserve segment length and planted feet', () => {
  const { prepared: prep, rig, mask } = prepare(asset, { shape: defaults });
  const pose = compose(prep, library[8], defaults, mask);
  const pins = pinsFor(rig, pose, ['foot.L', 'foot.R']);
  for (const [tip, { root, mid, kind }] of Object.entries(CHAINS)) {
    rig.apply(pose);
    const length = rig.position(mid).distanceTo(rig.position(root));
    const origin = rig.position(tip);
    for (let i = 0; i < 20; i++) {
      const target = origin.clone().add(new Vector3(0.08 * Math.sin(i), 0.12, 0.12 * Math.cos(i)));
      const next = dragJoint(rig, pose, tip, target, kind === 'arm' ? pins : {}, false, false);
      rig.apply(next);
      assert.ok(Math.abs(rig.position(mid).distanceTo(rig.position(root)) - length) < 1e-6);
      assert.ok(
        rig.position(tip).distanceTo(target) < 0.002,
        tip + ' target ' + rig.position(tip).distanceTo(target),
      );
      if (kind === 'arm')
        for (const [key, value] of Object.entries(pins))
          assert.ok(rig.position(key).distanceTo(new Vector3(...value)) < 0.002);
    }
  }
});
await test('study input is bounded and unknown fields cannot become markup', () => {
  assert.throws(() => readStudy('{}'));
  const prep = prepareCharacter(asset, defaults);
  const data = {
    format: 'forma-1',
    title: 'x'.repeat(120),
    camera: { aspect: 1, position: [1, 1, 1], target: [0, 0, 0], fov: 42 },
    state: {
      ...initial,
      shape: { ...defaults, height: 890 },
      color: '<invalid>',
      pins: { invalid: [1, 0, 0] },
      pose: compose(prep, library[0]),
    },
  };
  const result = readStudy(JSON.stringify(data));
  assert.equal(result.title.length, 64);
  assert.equal(result.state.color, initial.color);
  assert.deepEqual(result.state.pins, {});
  assert.equal(result.state.shape.height, 265);
});

await test('each tissue control deforms the surface without moving the skeleton', () => {
  const { prepared: prep, rig, mask } = prepare(asset, { shape: defaults });
  const pose = compose(prep, library[3], defaults, mask);
  for (const key of ['bellySoft', 'bustSoft', 'gluteSoft']) {
    const a = surface(prep, rig, pose, mask, { ...defaults, [key]: 0 }, true);
    const b = surface(prep, rig, pose, mask, { ...defaults, [key]: 1 }, true);
    assert.deepEqual(a.joints, b.joints);
    assert.ok(
      b.vertices.some((v, i) => Math.abs(v - a.vertices[i]) > 0.006),
      key,
    );
  }
});
await test('singular, folded and unreachable limb targets remain finite', () => {
  const { prepared: prep, rig, mask } = prepare(asset, { shape: defaults });
  const p = compose(prep, library[8], defaults, mask);
  for (const [tip, chain] of Object.entries(CHAINS)) {
    rig.apply(p);
    const start = rig.position(chain.root),
      axis = rig.position(tip).sub(start).normalize();
    for (const distance of [-5, -0.01, 0, 0.001, 4]) {
      const result = dragJoint(
        rig,
        p,
        tip,
        start.clone().addScaledVector(axis, distance),
        {},
        true,
        true,
      );
      const v = surface(prep, rig, result, mask, defaults, false).vertices;
      assert.ok(v.every(Number.isFinite));
      assert.ok(rig.position(tip).distanceTo(rig.position(chain.root)) < 1.1);
    }
  }
});

await test('region profiles preserve unrelated settings and round trip independently', () => {
  const base = { ...defaults, gender: 0.65, height: 196, glutes: 0.34, bustBias: 0.15 };
  for (const [i, profile] of config.profiles.entries()) {
    const value = applyBuild(base, 'region' + i);
    assert.equal(value.height, base.height);
    assert.equal(value.gender, base.gender);
    if (profile.group === 'Bust') assert.equal(value.glutes, base.glutes);
    assert.equal(value.bustBias, base.bustBias);
    for (const [key, setting] of Object.entries(profile.values)) assert.equal(value[key], setting);
  }
});
await test('sweeping chest controls preserves bone positions and continuous surface motion', () => {
  const s = applyBuild({ ...defaults, gender: 1, cupsize: 0.91 }, 17);
  const base = createRestModel(asset, s);
  const steps = process.argv.includes('--stress') ? 100 : 12;
  for (const { key, min, max } of [
    ...config.regions.filter((r) => r.group === 'Bust'),
    { key: 'cupsize', min: 0, max: 1 },
  ]) {
    let last;
    let maximum = 0;
    for (let i = 0; i <= steps; i++) {
      const { vertices, heads } = createRestModel(asset, {
        ...s,
        [key]: min + ((max - min) * i) / steps,
      });
      if (!config.regions.find((r) => r.key === key)?.targets.length)
        assert.deepEqual(heads, base.heads);
      if (last)
        for (let j = 0; j < vertices.length; j++)
          maximum = Math.max(maximum, Math.abs(last[j] - vertices[j]));
      last = vertices;
    }
    assert.ok(maximum * steps < 0.58, key + ' discontinuity ' + maximum);
    assert.ok(maximum > 0.00001, key + ' had no effect');
  }
});

// Check the actual shaded surface, including subdivision and muscle relief.
// Sweep the triangle bounds and test each candidate in both directions.
const chart = (() => {
  sub.update(asset.chart);
  return sub.positions.slice();
})();
const faces: { region: boolean; indices: number[] }[] = [];
for (let i = 0; i < sub.triangles.length; i += 3) {
  const a = sub.triangles[i] * 3;
  if (chart[a + 1] < -0.24 || chart[a + 1] > 0.625 || Math.abs(chart[a]) > 0.51) continue;
  const region =
    Math.abs(chart[a]) < 0.21 &&
    chart[a + 1] > 0.16 &&
    chart[a + 1] < 0.505 &&
    chart[a + 2] > -0.07;
  faces.push({ region, indices: [a, sub.triangles[i + 1] * 3, sub.triangles[i + 2] * 3] });
}
const ray = new Ray(),
  point = new Vector3();
function pierces(segment: Vector3[], triangle: Vector3[]) {
  for (let k = 0; k < 3; k++) {
    const start = segment[k],
      end = segment[(k + 1) % 3];
    ray.origin.copy(start);
    ray.direction.subVectors(end, start).normalize();
    if (!ray.intersectTriangle(triangle[0], triangle[1], triangle[2], false, point)) continue;
    const along = start.distanceToSquared(point);
    if (along > 1e-14 && along < start.distanceToSquared(end) - 1e-14) return true;
  }
  return false;
}
function assertClear(lap = false) {
  const bounds = faces
    .map(({ region, indices }) => {
      const verts = indices.map((i) => new Vector3().fromArray(sub.positions, i));
      const [a, b, c] = verts;
      const lo = a.clone().min(b).min(c),
        hi = a.clone().max(b).max(c);
      const i = indices[0];
      const hip =
        Math.abs(chart[i]) < 0.196 &&
        chart[i + 1] < 0.165 &&
        chart[i + 1] > -0.16 &&
        chart[i + 2] > 0.014;
      return { region: lap ? hip : region, indices, lo, hi, verts };
    })
    .sort((a, b) => a.lo.y - b.lo.y);
  for (let i = 0; i < bounds.length; i++) {
    const a = bounds[i];
    for (let j = i + 1; j < bounds.length; j++) {
      const b = bounds[j];
      if (a.hi.y < b.lo.y) break;
      if (!a.region && !b.region) continue;
      if (a.hi.x < b.lo.x || a.lo.x > b.hi.x || a.hi.z < b.lo.z || a.lo.z > b.hi.z) continue;
      if (a.indices.some((k) => b.indices.includes(k))) continue;
      if (pierces(a.verts, b.verts) || pierces(b.verts, a.verts))
        assert.fail((lap ? 'Hip' : 'Chest') + ' crossing at ' + a.indices + ' and ' + b.indices);
    }
  }
}
const checks = [
  [0, 1, 0],
  [0, 0.75, 0.5],
  [0, 1, 0.5],
  [0, 1, 1],
  [17, 0.5, 0.85],
  [17, 1, 0.9],
  [15, 1, 0.5],
  [17, 1, 0],
  [17, 1, 1, -0.75],
  [17, 1, 1, 1],
  [15, 0.9, 0.25, -0.55],
  [0, 1, 0.95, -0.6],
  [0, 1, 0.7, 0, 1],
];
for (const [build, cupsize, firmness, bustSeparation = 0, projection] of process.argv.includes(
  '--stress',
)
  ? checks
  : [checks[4]]) {
  const shape = applyBuild({ ...defaults, gender: 1, cupsize }, build);
  Object.assign(shape, { firmness, bustSeparation });
  if (projection) shape.projection = projection;
  const { prepared: prep, mask, rig } = prepare(asset, { shape });
  for (const index of [2, 3, 8, 10]) {
    const entry = library[index];
    await test(`Chest clearance ${entry.name} - ${build} / ${cupsize} / ${firmness} / ${bustSeparation}`, () => {
      const pose = compose(prep, entry, shape, mask);
      const result = surface(prep, rig, pose, mask, shape, entry.seat);
      sub.update(result.vertices, shape);
      assertClear();
    });
  }
}

for (const index of [0, 12, 15, 17]) {
  await test('Seated hip and abdomen clearance on build ' + index, () => {
    const s = applyBuild({ ...defaults, gender: Number(index !== 12) }, index);
    const { prepared: prep, mask, rig } = prepare(asset, { shape: s });
    const pose = compose(prep, library[3], s, mask);
    const { vertices } = surface(prep, rig, pose, mask, s, true);
    sub.update(vertices, s);
    assertClear(true);
  });
}
await test('soft contact moves adjacent abdominal tissue with the same fixed pose', () => {
  const s = applyBuild({ ...defaults, gender: 1 }, 15);
  const { prepared: prep, mask, rig } = prepare(asset, { shape: s });
  const pose = compose(prep, library[3], s, mask);
  rig.apply(pose);
  const { vertices } = evaluatePose(prep, pose);
  const a = vertices.slice(),
    b = vertices.slice();
  tissueContact(a, rig, mask, { ...s, bellySoft: 0 });
  tissueContact(b, rig, mask, { ...s, bellySoft: 1 });
  let shifted = 0;
  for (let j = 0; j < mask.length; j += 4) {
    const i = (j / 4) * 3;
    if (mask[j] < 0.2) continue;
    if (Math.hypot(a[i] - b[i], a[i + 1] - b[i + 1], a[i + 2] - b[i + 2]) > 0.001) shifted++;
  }
  assert.ok(shifted > 10, 'affected vertices ' + shifted);
});
