import assert from 'node:assert/strict';
import test from 'node:test';
import { Vector3 } from 'three';
import { asset } from './model.ts';
import { config } from '../character/kernel.ts';
import { AnnyRig, prepareCharacter, mirrorPose, CHAINS } from '../character/posing.ts';
import { library, compose, dragJoint, pinsFor } from '../poses.ts';
import { surface, weights, subdivision } from '../surface.ts';
import { applyBuild, readStudy, initial } from '../study.ts';
import { defaults } from '../panel.ts';

const sub = subdivision(asset.arrays.triangles, asset.meta.vertexCount);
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
  let seed = 83;
  const random = () => (seed = (Math.imul(1664525, seed) + 1013904223) >>> 0) / 4294967296;
  for (let i = 0; i < 72; i++) {
    const shape: Record<string, number> = {
      ...defaults,
      gender: random(),
      weight: random(),
      muscle: random(),
      cupsize: random(),
      height: 130 + 100 * random(),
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
    const prep = prepareCharacter(asset, shape),
      m = weights(prep),
      rig = new AnnyRig(prep);
    for (const entry of library) {
      const pose = compose(prep, entry, shape, m);
      const { vertices, seat } = surface(prep, rig, pose, m, shape, entry.seat);
      sub.update(vertices);
      assert.ok(sub.positions.every(Number.isFinite), entry.name);
      if (entry.seat)
        assert.ok(seat !== null && seat > 0.15 && seat < 0.9, entry.name + ' seat ' + seat);
      else assert.equal(seat, null);
      if (entry.support && seat !== null) {
        let palm = Infinity,
          hip = Infinity;
        for (const [i, label] of asset.dominant.entries()) {
          const height = vertices[3 * i + 1] - seat;
          if (label.endsWith(entry.support) && /^(wrist|finger|metacarpal)/.test(label))
            palm = Math.min(palm, height);
          if (/^(root|pelvis|upperleg)/.test(label)) hip = Math.min(hip, height);
        }
        assert.ok(Math.abs(palm) < 0.005, entry.name + ' support gap ' + palm);
        assert.ok(Math.abs(hip) < 0.003, entry.name + ' seat gap ' + hip);
      }
      const { low, stretch } = measure(vertices, prep.edges);
      assert.ok(Math.abs(low) < 0.01, entry.name + ' floor ' + low);
      assert.ok(stretch < 2, entry.name + ' edge strain ' + stretch);
      assert.deepEqual(mirrorPose(mirrorPose(pose)), pose);
    }
  });
}
await test('arm and leg drags preserve segment length and planted feet', () => {
  const prep = prepareCharacter(asset, defaults),
    rig = new AnnyRig(prep);
  const pose = compose(prep, library[8], defaults, weights(prep));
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
  assert.equal(result.state.shape.height, 230);
});

await test('each tissue control deforms the surface without moving the skeleton', () => {
  const prep = prepareCharacter(asset, defaults),
    rig = new AnnyRig(prep),
    mask = weights(prep);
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
  const prep = prepareCharacter(asset, defaults),
    rig = new AnnyRig(prep),
    mask = weights(prep);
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
