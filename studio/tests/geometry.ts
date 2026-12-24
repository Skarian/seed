import { fitMeasures } from '../measure.ts';
import { trial } from '../correctives.ts';
import assert from 'node:assert/strict';
import test from 'node:test';
import { Triangle, Vector3 } from 'three';
import {
  asset,
  sub,
  assertClear,
  navelDepth,
  builds,
  presetCount,
  studies,
  enclosed,
} from './model.ts';
import { config, createRestModel } from '../character/kernel.ts';
import { redistributeThighs } from '../tissue.ts';
import {
  evaluatePose,
  prepareCharacter,
  presetPose,
  mirrorPose,
  CHAINS,
} from '../character/posing.ts';
import { library } from '../library.ts';
import { compose, dragJoint, freeArms, pinsFor } from '../poses.ts';
import { surface, yieldArm } from '../surface.ts';
import { applyBuild, readStudy, initial } from '../study.ts';
import { prepare } from '../cast.ts';
import { tissueContact, touching } from '../contacts.ts';
import { defaults } from '../panel.ts';
import { body } from '../build.ts';
import type { Entry } from '../types.ts';

trial.contact = trial.joints = process.argv.includes('--candidate');
await test('Surface detail follows in-place dial edits and actor switches', () => {
  const shape = { ...defaults };
  sub.update(asset.chart, shape);
  const first = sub.positions.slice();
  shape.muscle = shape.muscle > 0.5 ? 0 : 1;
  sub.update(asset.chart, shape);
  const second = sub.positions.slice();
  assert.ok(second.some((v, i) => Math.abs(v - first[i]) > 0.0001));
  sub.update(asset.chart, { ...defaults });
  assert.ok(sub.positions.every((v, i) => v === first[i]));
  sub.update(asset.chart, shape);
  assert.ok(sub.positions.every((v, i) => v === second[i]));
});
for (const [i, { label, target }] of config.survey.entries()) {
  await test('Standing circumferences for ' + label, () => {
    const shape = applyBuild(defaults, config.builds.length + i);
    const { waist, hip, arm } = prepare(asset, { shape }).prepared.measures;
    for (const [j, n] of [waist, hip, arm].entries())
      assert.ok(Math.abs(n - target[j]) < 0.3, label + ' ' + n + ' vs ' + target[j]);
  });
}
await test('Fitting returns residuals and preserves unrelated settings', async () => {
  const input = applyBuild(defaults, 0);
  const fit = await fitMeasures(asset, input, [92, 102, 32], () => true);
  assert.ok(fit && fit.error < 0.5);
  for (const k of ['gender', 'height', 'muscle', 'maturity', 'headSize', 'cupsize'])
    assert.equal(fit.shape[k], input[k]);
  const impossible = await fitMeasures(asset, input, [12, 300, 4], () => true);
  assert.ok(impossible && impossible.error > 1 && Number.isFinite(impossible.error));
});

await test('Same tape fit with different tissue distributions', async () => {
  const shape = applyBuild(defaults, config.builds.length + 1);
  for (const composition of ['soft', 'strong']) {
    const fit = await fitMeasures(asset, shape, [101.5, 103.3, 34.3], () => true, composition);
    assert.ok(fit && fit.error < 0.5, composition + ' residual ' + fit?.error);
    assert.equal(fit.shape.muscle, composition === 'soft' ? 0.24 : 0.92);
  }
});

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
for (const [index, shape] of builds.entries()) {
  await test('all poses for build ' + index, () => {
    const { prepared: prep, rig, mask: m } = prepare(asset, { shape });
    for (const entry of library) {
      const pose = compose(prep, entry, shape, m);
      const { vertices, seat } = surface(prep, rig, pose, m, shape, entry.seat);
      sub.update(vertices, shape, seat, rig.position('root'));
      if (studies.includes(shape)) assertClear('Body');
      assert.ok(sub.positions.every(Number.isFinite), entry.name);
      const depth = (navelDepth() * 170) / shape.height;
      assert.ok(depth > 0.0005 && depth < 0.016, entry.name + ' navel depth ' + depth);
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
          if (/^(root|pelvis|upperleg)/.test(label))
            hip = Math.min(hip, sub.positions[3 * i + 1] - seat);
        }
        if (index < presetCount)
          assert.ok(
            Math.max(heel, tips) < (0.01 * shape.height) / 170,
            'Hand contact ' + [heel, tips],
          );
        assert.ok(Math.abs(palm) < 0.005, entry.name + ' support gap ' + palm);
        assert.ok(Math.abs(hip) < 0.003, entry.name + ' seat gap ' + hip);
      }
      if (entry.floor && index < presetCount) {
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
    // Garment loading is applied only after posing. Rest geometry must stay identical.
    if (key === 'bustSupport') assert.equal(maximum, 0);
    else assert.ok(maximum > 0.00001, key + ' had no effect');
  }
});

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
      sub.update(result.vertices, shape, result.seat, rig.position('root'));
      assertClear();
    });
  }
}

for (const index of [0, 12, 15, 17]) {
  await test('Seated hip and abdomen clearance on build ' + index, () => {
    const s = applyBuild({ ...defaults, gender: Number(index !== 12) }, index);
    const { prepared: prep, mask, rig } = prepare(asset, { shape: s });
    const pose = compose(prep, library[3], s, mask);
    const { vertices, seat } = surface(prep, rig, pose, mask, s, true);
    sub.update(vertices, s, seat, rig.position('root'));
    assertClear('Hip');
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

for (const [build, index, gender, maturity = 0] of [
  [15, 3, 0, 1],
  [15, 9, 0, 1],
  [9, 1, 1, 1],
  [19, 4, 1, 1],
  [4, 9, 1, 1],
  [9, 1, 1],
  [9, 12, 1],
  [10, 3, 1],
  [13, 1, 0],
  [15, 4, 0],
  [15, 9, 0],
  [15, 12, 0],
  [19, 4, 1],
  [19, 7, 1],
  [19, 10, 1],
  [0, 4],
  [12, 0],
  [15, 4],
  [16, 3],
  [18, 1],
  [19, 7],
  [8, 12],
  [15, 12],
  [19, 12],
]) {
  const entry = library[index];
  await test(`Body clearance in ${entry.name} on build ${build}/${gender ?? 'base'}/${maturity}`, () => {
    const shape = applyBuild(
      { ...defaults, maturity, gender: gender ?? Number(build === 15 || build === 18) },
      build,
    );
    const { prepared, rig, mask } = prepare(asset, { shape });
    const pose = compose(prepared, entry, shape, mask);
    const { vertices, seat } = surface(prepared, rig, pose, mask, shape, entry.seat);
    sub.update(vertices, shape, seat, rig.position('root'));
    assertClear('Body');
  });
}

await test('seat controls move the lower pad monotonically without affecting the fingers', () => {
  const { chart, dominant } = asset;
  for (const gender of [0, 1]) {
    const shape = { ...defaults, gender, seatDepth: 0.36, thighs: 0.44 };
    const base = createRestModel(asset, shape).vertices;
    for (const key of ['seatFullness', 'foldHeight']) {
      let previous = -Infinity;
      for (let j = -10; j <= 10; j++) {
        const { vertices } = createRestModel(asset, { ...shape, [key]: j / 10 });
        let sum = 0,
          n = 0;
        for (let i = 0; i < vertices.length; i += 3) {
          if (dominant[i / 3].startsWith('finger')) {
            for (let k = i; k < i + 3; k++) assert.equal(vertices[k], base[k]);
          }
          if (
            chart[i] < 0.07 ||
            chart[i] > 0.14 ||
            chart[i + 1] < -0.13 ||
            chart[i + 1] > -0.08 ||
            chart[i + 2] > -0.045
          )
            continue;
          sum += vertices[i + (key === 'seatFullness' ? 1 : 2)];
          n++;
        }
        assert.ok(n && sum / n > previous, key + ' at ' + j / 10);
        previous = sum / n;
      }
    }
  }
});

await test('the thigh transition moves depth toward the knee without transferring volume across legs', () => {
  const { chart, arrays } = asset;
  for (const gender of [0, 1]) {
    const { vertices, heads } = createRestModel(asset, {
      ...defaults,
      gender,
      adipose: 0.9,
      thighs: 0.35,
      legBias: 0.42,
    });
    const after = vertices.slice();
    redistributeThighs(asset, after, vertices.slice(), 1, heads[2]);
    const original = enclosed(Float32Array.from(vertices), arrays.triangles);
    for (const sign of [-1, 1]) {
      const half = Float32Array.from(vertices);
      let proximal = 0,
        distal = 0;
      for (let i = 0; i < chart.length; i += 3) {
        if (sign * chart[i] <= 0) continue;
        half[i] = after[i];
        half[i + 1] = after[i + 1];
        assert.equal(after[i + 2], vertices[i + 2]);
        const depth = vertices[i + 1] - after[i + 1];
        if (chart[i + 1] > -0.2) proximal = Math.min(proximal, depth);
        if (chart[i + 1] < -0.25) distal = Math.max(distal, depth);
      }
      assert.ok(proximal < -0.012 && distal > 0.008);
      assert.ok(Math.abs(enclosed(half, arrays.triangles) - original) < 0.01);
    }
  }
});

function squatAt(t: number): Entry {
  const joints: Record<string, number[]> = { spine03: [21 * t] };
  for (const side of ['L', 'R']) {
    const turn = side === 'L' ? t : -t;
    joints['upperleg01.' + side] = [-90 * t, 0, 15 * turn];
    joints['lowerleg01.' + side] = [118 * t];
    joints['foot.' + side] = [-28 * t];
    joints['upperarm01.' + side] = [-62 * t, 0, 10 * turn];
  }
  return { name: 'Squat', group: 'Standing', joints };
}

await test('small changes in bend keep the displayed knee and arm contact continuous', () => {
  const shape = body(
    0,
    190,
    [
      1, 0.63, -0.01, 0.95, 0.85, 0.86, -0.54, 0.73, 0.84, 0.58, 0.63, 0.36, 0.68, 0.13, 0.04,
      -0.38, 0, -0.36, 0, 0.05, -0.66, 0.375, -0.9375,
    ],
  );
  const second = body(
    1,
    170,
    [
      0.95, 0.24, -0.83, 0.58, -0.93, 0.06, 0.09, 0.7, 0.9, 0.61, -0.22, -0.55, 0.2, 1, 0.22, -0.04,
      0, 0.03, -0.68, 0.08, -0.93, -0.92, -0.45, -0.76, 0.08, -0.96, 0.25, 0.78, -0.24, 0.99, 0.17,
      0,
    ],
  );
  for (const start of [60, 400, 470, 710]) {
    const current = start < 470 ? shape : second;
    const { prepared, rig, mask } = prepare(asset, { shape: current });
    let prior: Float32Array | undefined;
    for (let j = start; j <= start + 30; j++) {
      const pose = compose(prepared, squatAt(j / 1000), current, mask);
      const { vertices } = surface(prepared, rig, pose, mask, current, false);
      sub.update(vertices, current);
      const v = sub.positions;
      if (prior) {
        let peak = 0;
        for (let i = 0; i < v.length; i += 3) {
          peak = Math.max(
            peak,
            (prior[i] - v[i]) ** 2 +
              (prior[i + 1] - v[i + 1]) ** 2 +
              (prior[i + 2] - v[i + 2]) ** 2,
          );
        }
        assert.ok(peak < 0.0015 ** 2, `step ${j} moved ${Math.sqrt(peak) * 1000} mm`);
      }
      prior = v.slice();
    }
  }
});

await test('the elbow clears the rising thigh and shoulder folds stay open in a squat', () => {
  const builds = [
    body(0, 190, [1, 0.6, 0, 1, 0.9, 0.9, -0.5, 0.7, 0.8, 0.6, 0.6, 0.4, 0.7, 0.1, 0, -0.4]),
    body(
      1,
      170,
      [
        1, 0.205, -0.338, 0.334, -0.81, 0.4, -0.1, 0, 0.97, 0.42, -0.99, 0.107, 0.411, -0.203,
        -0.397, -0.26, 0, -0.06, -1, 0.3, -0.66, 0.923, -1, -0.458, -0.751, -1, 0.688, 1, 0.728, 1,
        0.157,
      ],
    ),
    body(
      0,
      173,
      [
        0.88, -0.87, 0.83, 0.47, 0.08, 0.96, -0.88, 0.86, 1, 1, 0.05, 0.8, 0.85, 0, 0.05, -0.63, 0,
        -0.27, 0, -0.25, -0.92, -0.0625, 0.34,
      ],
    ),
    body(
      1,
      162,
      [0.9, 0.5, -0.8, 0.3, 0.4, 0.5, -0.1, 0.2, 0.7, 0.7, -0.6, 0.4, 0.6, -0.5, -0.6, -0.5],
    ),
  ];
  for (const shape of builds) {
    const { prepared, rig, mask } = prepare(asset, { shape });
    for (const t of [0.2, 0.225, 0.25, 0.5, 0.65, 0.675, 0.75, 0.9, 0.925, 0.95, 0.98, 1]) {
      const pose = compose(prepared, squatAt(t), shape, mask);
      const { vertices, unloaded } = surface(prepared, rig, pose, mask, shape, false);
      const { triangles } = asset.arrays;
      assert.ok(Math.abs(enclosed(vertices, triangles) - enclosed(unloaded, triangles)) < 2);
      sub.update(vertices, shape);
      assertClear('Body');
    }
  }
});

await test('flank compression clears the arm and preserves volume through a forward bend', () => {
  for (const build of [12, 13, 15, 16, 18]) {
    const shape = applyBuild({ ...defaults, gender: Number(build !== 16) }, build);
    const { prepared, rig, mask } = prepare(asset, { shape });
    for (const bend of [0, 0.15, 0.2, 0.5, 0.9, 1]) {
      const pose = compose(
        prepared,
        {
          name: 'Bend',
          group: 'Standing',
          joints: { spine05: [24 * bend], spine03: [26 * bend], spine02: [12 * bend] },
        },
        shape,
        mask,
      );
      const { unloaded, vertices } = surface(prepared, rig, pose, mask, shape, false);
      const triangles = asset.arrays.triangles;
      assert.ok(Math.abs(enclosed(vertices, triangles) - enclosed(unloaded, triangles)) < 2);
      for (const [i, bone] of asset.dominant.entries()) {
        if (!/^(finger|wrist|metacarpal)/.test(bone)) continue;
        for (let j = i * 3; j < i * 3 + 3; j++) assert.equal(vertices[j], unloaded[j], bone);
      }
      sub.update(unloaded, shape);
      const volume = enclosed(sub.positions, sub.triangles);
      sub.update(vertices, shape);
      assert.ok(Math.abs(enclosed(sub.positions, sub.triangles) / volume - 1) < 0.001);
      assertClear('Body');
    }
  }
});

await test('a second hand transfers local pressure without moving the receiving skeleton', () => {
  const shape = { ...defaults, gender: 1, bellySoft: 1 };
  const { prepared, rig, mask } = prepare(asset, { shape });
  const pose = compose(prepared, library[8], shape, mask);
  const other = prepare(asset, { shape }).rig;
  const arm = structuredClone(pose);
  const base = surface(prepared, rig, pose, mask, shape, false);
  const target = rig.position('spine03').add(new Vector3(0.081, 0, 0.142));
  other.apply(arm);
  arm.position = target
    .sub(other.position('wrist.R'))
    .add(new Vector3(...arm.position))
    .toArray();
  other.apply(arm);
  assert.ok(touching(other, rig));
  const press = surface(prepared, rig, pose, mask, shape, false, undefined, other);
  assert.deepEqual(press.joints, base.joints);
  let depth = 0;
  for (let i = 0; i < mask.length; i += 4) {
    if (mask[i] < 0.2) continue;
    const k = (i / 4) * 3;
    depth = Math.max(depth, Math.abs(press.vertices[k + 2] - base.vertices[k + 2]));
  }
  assert.ok(depth > 0.003, 'displacement ' + depth);
  arm.position[0] += 2;
  other.apply(arm);
  assert.ok(!touching(other, rig));
  assert.deepEqual(
    surface(prepared, rig, pose, mask, shape, false, undefined, other).vertices,
    base.vertices,
  );
});

await test('a sliding wrist stays on the displayed abdomen and releases without memory', () => {
  const shape = applyBuild({ ...defaults, gender: 1, bellySoft: 0.7 }, 13);
  const { prepared, rig, mask } = prepare(asset, { shape });
  const pose = compose(prepared, library[8], shape, mask);
  const partner = prepare(asset, { shape: { ...shape, height: 176 } }).rig;
  const arm = structuredClone(pose);
  const base = surface(prepared, rig, pose, mask, shape, false);
  const radius = (0.022 * 176) / 170;
  const triangle = new Triangle(),
    nearest = new Vector3();
  const { triangles, positions } = sub;
  sub.update(asset.chart);
  const faces: number[] = [];
  for (let j = 0; j < triangles.length; j += 3) {
    const i = 3 * triangles[j];
    if (
      Math.abs(positions[i]) < 0.21 &&
      positions[i + 1] > 0 &&
      positions[i + 1] < 0.28 &&
      positions[i + 2] > 0
    )
      faces.push(j);
  }
  sub.update(base.vertices, base.settings);
  const volume = enclosed(positions, triangles);
  let target = -1;
  for (let i = 0; i < asset.chart.length; i += 3) {
    if (
      mask[(4 * i) / 3] > 0.7 &&
      asset.chart[i] > 0.035 &&
      (target < 0 || positions[i + 2] > positions[target + 2])
    )
      target = i;
  }
  assert.ok(target >= 0);
  const origin = new Vector3().fromArray(positions, target);
  const unloaded = positions.slice();
  let previous: Float32Array | undefined;
  function checkStep() {
    let peak = 0;
    if (previous)
      for (let i = 0; i < positions.length; i += 3)
        peak = Math.max(
          peak,
          Math.hypot(
            positions[i] - previous[i],
            positions[i + 1] - previous[i + 1],
            positions[i + 2] - previous[i + 2],
          ),
        );
    assert.ok(peak < 0.0015, 'peak travel ' + peak);
    const drift = enclosed(positions, triangles) - volume;
    assert.ok(Math.abs(drift) < 4, 'net volume drift ' + drift + ' mL');
    previous = positions.slice();
  }
  partner.apply(arm);
  for (const offset of [-4, -3, -2, -1, 0, 1, 2, 3, 4]) {
    const wrist = origin.clone().add(new Vector3(offset * 0.001, 0, radius - 0.012));
    arm.position = wrist
      .clone()
      .sub(partner.position('wrist.R'))
      .add(new Vector3(...arm.position))
      .toArray();
    partner.apply(arm);
    const result = surface(prepared, rig, pose, mask, shape, false, undefined, partner);
    assert.deepEqual(result.joints, base.joints);
    sub.update(result.vertices, result.settings);
    let distance = Infinity;
    for (const j of faces) {
      triangle.a.fromArray(positions, 3 * triangles[j]);
      triangle.b.fromArray(positions, 3 * triangles[j + 1]);
      triangle.c.fromArray(positions, 3 * triangles[j + 2]);
      distance = Math.min(distance, triangle.closestPointToPoint(wrist, nearest).distanceTo(wrist));
    }
    assert.ok(result.settled);
    if (offset === 0) {
      // The elbow points into the receiver. Six centimetres along its
      // projected axis the skin must yield too, even with wrist clearance.
      const axis = partner.position('lowerarm01.R').sub(wrist);
      axis.z = 0;
      const goal = origin.clone().addScaledVector(axis.normalize(), 0.06);
      let sum = 0,
        count = 0;
      for (let i = 0; i < unloaded.length; i += 3) {
        if (
          Math.hypot(unloaded[i] - goal.x, unloaded[i + 1] - goal.y) >= 0.02 ||
          Math.abs(unloaded[i + 2] - goal.z) >= 0.08
        )
          continue;
        sum += unloaded[i + 2] - positions[i + 2];
        count++;
      }
      assert.ok(count >= 4 && sum / count > 0.01 && sum / count < 0.022);
    }
    assert.ok(Math.abs(distance - radius) < 0.0005, 'surface clearance ' + (distance - radius));
    checkStep();
  }
  // Sweep through the forearm, heel and wrist pressure transitions.
  // A changing smoothing neighbourhood can pop even at a slow approach.
  previous = undefined;
  arm.position[0] += origin.x - partner.position('wrist.R').x;
  const maximum = origin.z + radius;
  const source = surface(partner.prepared, partner, arm, mask, { ...shape, height: 176 }, false);
  assert.ok(source.vertices.every(Number.isFinite));
  const home = partner.position('wrist.R');
  const lastOffset = new Vector3();
  let prior: Float32Array | undefined,
    peak = 0;
  for (let depth = -94; depth <= 20; depth++) {
    arm.position[2] += maximum - depth * 0.001 - partner.position('wrist.R').z;
    partner.apply(arm);
    const contact = surface(prepared, rig, pose, mask, shape, false, undefined, partner);
    assert.ok(contact.settled);
    const skin = source.vertices.slice();
    const delta = partner.position('wrist.R').sub(home);
    for (let i = 0; i < skin.length; i += 3) nearest.fromArray(skin, i).add(delta).toArray(skin, i);
    const original = skin.slice();
    yieldArm(partner, skin, rig, shape, contact.vertices, mask);
    if (depth === -94) assert.deepEqual(skin, original);
    for (let i = 0; i < skin.length; i++) skin[i] -= original[i];
    for (let i = 0; i < skin.length; i += 3) {
      peak = Math.max(peak, nearest.fromArray(skin, i).length());
      if (prior)
        assert.ok(
          nearest.fromArray(skin, i).distanceTo(lastOffset.fromArray(prior, i)) < 0.0015,
          'forearm pop at ' + depth,
        );
    }
    prior = skin;
    sub.update(contact.vertices, contact.settings);
    checkStep();
  }
  assert.ok(peak > 0.001 && peak < 0.025);
  arm.position[2] += 1;
  partner.apply(arm);
  assert.deepEqual(
    surface(prepared, rig, pose, mask, shape, false, undefined, partner).vertices,
    base.vertices,
  );
});

// Integrate intervals with multiple layers of solid along lateral rays.
// Count only the outer hip and hand region, in millimetres around the root.
function armOverlap(root: Vector3, h: number) {
  const t = sub.triangles,
    p = sub.positions,
    grid = new Map<number, [number, number][]>();

  for (let j = 0; j < t.length; j += 3) {
    const a = t[j] * 3,
      b = t[j + 1] * 3,
      c = t[j + 2] * 3;
    const y = ((p[a + 1] - root.y) * 1000) / h,
      z = ((p[a + 2] - root.z) * 1000) / h;
    const by = ((p[b + 1] - p[a + 1]) * 1000) / h,
      bz = ((p[b + 2] - p[a + 2]) * 1000) / h;
    const cy = ((p[c + 1] - p[a + 1]) * 1000) / h,
      cz = ((p[c + 2] - p[a + 2]) * 1000) / h;
    const den = by * cz - bz * cy;
    if (!den) continue;
    const max = Math.min(200 / h, Math.floor(y + Math.max(0, by, cy)));
    const end = Math.floor(z + Math.max(0, bz, cz));
    for (let k = Math.max(-450 / h, Math.ceil(y + Math.min(0, by, cy))); k <= max; k++)
      for (let l = Math.ceil(z + Math.min(0, bz, cz)); l <= end; l++) {
        const u = ((k - y) * cz - (l - z) * cy) / den,
          w = ((l - z) * by - (k - y) * bz) / den;
        if (u < 0 || w < 0 || u + w > 1) continue;
        const key = k * 4096 + l;
        let ray = grid.get(key);
        if (!ray) {
          ray = [];
          grid.set(key, ray);
        }
        ray.push([(p[a] + u * (p[b] - p[a]) + w * (p[c] - p[a]) - root.x) * 1000, Math.sign(den)]);
      }
  }
  let volume = 0,
    peak = 0,
    invalid = 0;
  for (const list of grid.values()) {
    if (list.length < 4) continue;
    list.sort((a, b) => a[0] - b[0]);
    let level = 0,
      last = 0,
      local = 0,
      deep = 0;
    for (const [x, sgn] of list) {
      if (Math.abs(level) > 1 && Math.abs((x + last) / 2) > 115) {
        local += x - last;
        deep = Math.max(deep, x - last);
      }
      level += sgn;
      last = x;
    }
    if (level) {
      invalid++;
      continue;
    }
    volume += (local * h * h) / 1000;
    peak = Math.max(peak, deep);
  }
  assert.equal(invalid, 0);
  return { volume, peak };
}

await test('Free arm edit clears raised thighs without rewriting the leg or pinned hand', () => {
  const audit = process.argv.includes('--arm-overlap');
  let total = 0,
    peak = 0,
    edited = 0;
  for (const gender of [0, 1])
    for (const weight of [0.45, 0.7, 1]) {
      const shape = {
        ...defaults,
        gender,
        weight,
        adipose: weight,
        thighs: 0.7,
        belly: 0.67,
        roundBelly: 0.35,
        quadMass: 0.42,
        hips: -0.2,
      };
      const { prepared, rig, mask } = prepare(asset, { shape });
      for (const x of [30, 40, 50, 60, 70, 80, 90, 100]) {
        let pose = presetPose();
        for (const side of ['R', 'L']) {
          pose = rig.setAngles(pose, 'upperleg01.' + side, [-x, 0, side === 'R' ? 16 : -16], false);
          pose = rig.setAngles(pose, 'lowerleg01.' + side, [x * 0.55, 0, 0], false);
        }
        const actor = { pose, shape, seated: false, pins: {} };
        const initial = structuredClone(pose);
        // Score light contact on the original joint transforms separately.
        const clear =
          x <= 50 ||
          (weight < 1 && x === 60) ||
          (gender === 1 && weight < 1 && x === 70) ||
          (gender === 1 && weight === 0.45 && x === 80);
        if (clear || audit) {
          const fixed = surface(prepared, rig, pose, mask, shape, false);
          sub.update(fixed.vertices, fixed.settings);
          if (clear) assertClear('Body');
          if (audit) {
            const overlap = armOverlap(rig.position('root'), 2);
            total += overlap.volume;
            peak = Math.max(peak, overlap.peak);
          }
        }
        const next = freeArms(rig, actor, mask);
        assert.deepEqual(pose, initial);
        if (x === 30) assert.equal(next, pose);
        for (const [key, value] of Object.entries(next.rotations))
          if (!key.startsWith('upperarm01.')) assert.deepEqual(value, pose.rotations[key]);
        const result = surface(prepared, rig, next, mask, shape, false);
        sub.update(result.vertices, result.settings);
        assertClear('Body');
        if (audit) edited += armOverlap(rig.position('root'), 2).volume;
        if (x === 90) {
          const pins = pinsFor(rig, pose, ['wrist.R']);
          const pinned = freeArms(rig, { ...actor, pins }, mask);
          rig.apply(pinned);
          assert.ok(rig.position('wrist.R').distanceTo(new Vector3(...pins['wrist.R'])) < 1e-6);
          assert.deepEqual(pinned.rotations['upperarm01.L'], next.rotations['upperarm01.L']);
        }
      }
    }
  if (audit) {
    console.log({ fixedOverlapMl: total, peakSpanMm: peak, editedOverlapMl: edited });
    assert.ok(total < 7300 && peak < 73 && edited < 1);
  }
});

await test('Clearing free arms respects existing skin contact in an asymmetric stance', () => {
  const shape = {
    ...defaults,
    gender: 1,
    weight: 0.93,
    adipose: 0.93,
    thighs: 0.7,
    belly: 0.67,
    roundBelly: 0.35,
    quadMass: 0.42,
    hips: -0.2,
  };
  const { prepared, rig, mask } = prepare(asset, { shape });
  for (const x of [45, 65, 75, 85, 95]) {
    let pose = presetPose();
    for (const side of ['R', 'L']) {
      pose = rig.setAngles(pose, 'upperleg01.' + side, [-x, 0, side === 'R' ? 10 : -20], false);
      pose = rig.setAngles(pose, 'lowerleg01.' + side, [x * 0.55, 0, 0], false);
    }
    const next = freeArms(rig, { pose, shape, seated: false, pins: {} }, mask);
    if (x === 45) assert.equal(next, pose);
    const result = surface(prepared, rig, next, mask, shape, false);
    sub.update(result.vertices, result.settings);
    assertClear('Body');
  }
});
