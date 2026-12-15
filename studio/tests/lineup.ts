import { standingMeasures } from '../measure.ts';
import { breathe, inertia, replayContact } from '../dynamics.ts';
import { asset, assertClear, sub, enclosed } from './model.ts';
import { library } from '../library.ts';
import { compose, pinsFor, sway } from '../poses.ts';
import { contactHistory, surface } from '../surface.ts';
import { Quaternion, Vector3 } from 'three';
import { prepare } from '../cast.ts';
import { defaults } from '../panel.ts';
import assert from 'node:assert/strict';
import test from 'node:test';
import { evaluatePose, presetPose, handPose, setFingerCurl } from '../character/posing.ts';
import { lineup } from '../lineup.ts';
import { applyBuild, initial } from '../study.ts';
import type { Shape } from '../types.ts';

// Fixed orthographic landmarks, relative to chin-to-crown height.
// Slice edges rather than picking a vertex at a convenient height.
function profile(shape: Shape) {
  const { prepared } = prepare(asset, { shape });
  const { vertices: v, joints } = evaluatePose(prepared, presetPose());
  const root = joints[prepared.index.root][1],
    scale = shape.height / 170;
  const head = shape.height / 100 / prepared.standingHeads;
  const shoulder = joints[prepared.index['upperarm01.L']][1];
  const hip = joints[prepared.index['upperleg01.L']][1];
  const knee = joints[prepared.index['lowerleg01.L']][1];
  const foot = joints[prepared.index['foot.L']][1];
  const depths = [
    [0.23, 0.44],
    [0.05, 0.16],
    [-0.14, 0.015],
  ].map(([low, high]) => {
    let front = -Infinity,
      back = Infinity;
    for (let i = 0; i < v.length; i += 3) {
      const y = asset.chart[i + 1];
      if (Math.abs(asset.chart[i]) > 0.16 || y <= low || y >= high) continue;
      front = Math.max(front, v[i + 2]);
      back = Math.min(back, v[i + 2]);
    }
    return (front - back) / head;
  });
  const planes = [
    shoulder - 0.03 * scale,
    root + 0.14 * scale,
    root - 0.068 * scale,
    hip * 0.66 + knee * 0.34,
    knee * 0.65 + foot * 0.35,
    root + 0.33 * scale,
  ];
  const lo = planes.map(() => Infinity),
    hi = planes.map(() => -Infinity);
  const edges = asset.pairs;
  for (let j = 0; j < edges.length; j += 3) {
    const a = edges[j],
      b = edges[j + 1],
      ay = v[a + 1],
      by = v[b + 1];
    for (let k = 0; k < planes.length; k++) {
      const h = planes[k];
      if (ay > h === by > h) continue;
      if (k !== 0 && Math.abs(asset.chart[a]) > 0.222) continue;
      if (k === 5 && asset.dominant[a / 3].includes('arm')) continue;
      if ((k === 3 || k === 4) && asset.chart[a] < 0) continue;
      const x = v[a] + ((v[b] - v[a]) * (h - ay)) / (by - ay);
      lo[k] = Math.min(lo[k], x);
      hi[k] = Math.max(hi[k], x);
    }
  }
  return {
    depths,
    widths: [
      prepared.standingHeads,
      ...hi.map((x, i) => (x - lo[i]) / head),
      prepared.measures.arm / (Math.PI * head * 100),
    ],
  };
}

// Approximate design ratios, with unscored dimensions left blank.
const targets = [
  [7.5, 2.31, 1.31, 1.55, 0.74, 0.47, 1.54, 0.49],
  [null, 2.07, 1.6, 1.66, null, null, 1.51, 0.44],
  [null, 2.45, 1.7, 1.78, null, null, 1.68, 0.59],
  [7.45, 1.91, 1.11, 1.74, 0.81, 0.46, 1.24, 0.34],
  [7.65, 1.9, 1.18, 1.88, 0.88, 0.48, 1.3, 0.36],
  [null, null, 1.34, 1.94, 0.91, null, 1.37, 0.42],
  [7.3, 1.82, 1.05, 1.58, 0.73, 0.45, 1.2, 0.33],
  [7.4, 1.85, 1.15, 1.64, 0.75, 0.48, null, 0.33],
  [7.1, 1.84, 1.31, 1.67, null, null, 1.26, 0.38],
];
const startingBuilds = [2, 3, 6, 0, 7, 13, 0, 1, 13];
for (const [i, { label }] of lineup.entries()) {
  await test(label + ' silhouette', () => {
    const shape = applyBuild(defaults, 'lineup' + i);
    const errors = (body: Shape) =>
      profile(body).widths.flatMap((v, j) => {
        const target = targets[i][j];
        return target === null ? [] : [Math.abs(v / target - 1)];
      });
    const mean = (ns: number[]) => ns.reduce((a, b) => a + b, 0) / ns.length;
    const fit = errors(shape);
    const before = errors(applyBuild(shape, startingBuilds[i]));
    assert.ok(Math.max(...fit) < 0.08, label + ' largest error ' + Math.max(...fit));
    assert.ok(mean(fit) < mean(before), label + ' fit ' + mean(fit) + ' baseline ' + mean(before));
  });
}

// Separate profile checks so width improvements cannot mask flattened depth.
for (const [i, chest, waist, seat] of [
  [3, 1.1, 0.9, 1.12],
  [6, 1, 0.86, 1.06],
]) {
  await test(lineup[i].label + ' side silhouette', () => {
    const { depths } = profile(applyBuild(defaults, 'lineup' + i));
    for (const [j, target] of [chest, waist, seat].entries()) {
      assert.ok(
        Math.abs(depths[j] / target - 1) < 0.07,
        'depth band ' + j + ' measured ' + depths[j],
      );
    }
  });

  for (const entry of [library[3], library[9]]) {
    await test(lineup[i].label + ' seat pressure in ' + entry.name, () => {
      const shape = applyBuild(defaults, 'lineup' + i);
      const { prepared, rig, mask } = prepare(asset, { shape });
      const pose = compose(prepared, entry, shape, mask);
      sub.update(asset.chart);
      const material = sub.positions.slice();
      const footprint = (gluteSoft: number) => {
        const result = surface(prepared, rig, pose, mask, { ...shape, gluteSoft }, true);
        assert.ok(result.seat !== null);
        const root = rig.position('root');
        sub.update(result.vertices, result.settings);
        const free = enclosed(sub.positions, sub.triangles);
        sub.update(result.vertices, result.settings, result.seat, root);
        const drift = Math.abs(enclosed(sub.positions, sub.triangles) - free);
        assert.ok(drift < 1, 'contact changed volume by ' + drift + ' mL');
        assertClear('Body');
        let low = Infinity,
          span = 0;
        for (let j = 0; j < material.length; j += 3) {
          if (Math.abs(material[j]) > 0.21 || material[j + 1] < -0.21 || material[j + 1] > 0.03)
            continue;
          const gap = sub.positions[j + 1] - result.seat;
          low = Math.min(low, gap);
          if (gap < 0.004) span = Math.max(span, Math.abs(sub.positions[j] - root.x));
        }
        assert.ok(Math.abs(low) < 0.001, 'seat clearance ' + low);
        return span;
      };
      assert.ok(footprint(1) > footprint(0) + 0.004);
    });
  }
  await test(lineup[i].label + ' close stance', () => {
    const shape = applyBuild(defaults, 'lineup' + i);
    const { prepared, rig, mask } = prepare(asset, { shape });
    const pose = compose(
      prepared,
      {
        name: 'Open',
        group: 'Standing',
        joints: {
          'upperleg01.L': [0, 0, -5.8],
          'upperleg01.R': [0, 0, 5.8],
          'upperarm01.L': [12],
          'upperarm01.R': [12],
          'lowerarm01.L': [19],
          'lowerarm01.R': [19],
        },
      },
      shape,
      mask,
    );
    sub.update(asset.chart);
    const material = sub.positions.slice();
    sub.update(surface(prepared, rig, pose, mask, shape, false).vertices, shape);
    assertClear('Body');
    // Check the final, subdivided inner contour on both sides, in metres.
    for (const side of [-1, 1]) {
      let gap = Infinity;
      for (let j = 0; j < material.length; j += 3) {
        if (material[j] * side <= 0 || Math.abs(material[j + 1] + 0.19) > 0.012) continue;
        gap = Math.min(gap, side * sub.positions[j]);
      }
      assert.ok(gap > 0 && gap < 0.012, 'medial thigh clearance ' + gap);
    }
  });
}

for (const i of lineup.keys()) {
  await test(lineup[i].label + ' volume across poses and softness settings', () => {
    const shape = applyBuild(defaults, 'lineup' + i);
    const { prepared, rig, mask } = prepare(asset, { shape });
    const focused = i === 3 || i === 6;
    const softness = focused ? [0, 0.25, 0.5, 0.75, 1] : [0.5];
    const across: number[][] = softness.map(() => []);
    for (const entry of library) {
      const pose = compose(prepared, entry, shape, mask);
      const samples = softness.map((soft) => {
        const result = surface(
          prepared,
          rig,
          pose,
          mask,
          { ...shape, bustSoft: soft, gluteSoft: soft, bellySoft: soft },
          entry.seat,
        );
        sub.update(result.vertices, result.settings, result.seat, rig.position('root'));
        return enclosed(sub.positions, sub.triangles);
      });
      const drift = Math.max(...samples) - Math.min(...samples);
      assert.ok(drift < 0.0015 * samples[0], entry.name + ' volume range ' + drift + ' mL');
      samples.forEach((v, j) => across[j].push(v));
    }
    across.forEach((samples, j) => {
      const drift = Math.max(...samples) - Math.min(...samples);
      assert.ok(
        drift < (focused ? 0.0035 : 0.02) * Math.min(...samples),
        'softness ' + softness[j] + ' pose range ' + drift + ' mL',
      );
    });
  });
}

await test('Motion lags acceleration, follows steady motion and settles across frame rates', () => {
  const shape = { ...defaults, bellySoft: 1, gluteSoft: 1, bustSoft: 1, firmness: 0 };
  const reference: number[] = [];
  for (const fps of [15, 30, 60, 120]) {
    const { rig } = prepare(asset, { shape });
    const pose = presetPose();
    const traces: number[] = [];
    for (let j = 0; j <= fps * 0.8; j++) {
      pose.position[0] = 0.04 * Math.min(1, (j * 5) / fps);
      const motion = inertia(
        rig,
        { shape, pose, seated: false },
        j === 0 || j > fps / 5,
        false,
        (j * 1000) / fps,
      );
      if (j % (fps / 15) !== 0) continue;
      const sample = motion.offsets.map((v) => v.x);
      if (j === fps / 15) assert.ok(sample.every((x) => x < -0.0005));
      if (j === fps / 5) assert.ok(sample.every((x) => Math.abs(x) < 0.0003));
      if (j === (4 * fps) / 15) assert.ok(sample.every((x) => x > 0.0005));
      if (j === fps * 0.8) assert.ok(!motion.active && sample.every((x) => x === 0));
      traces.push(...sample);
    }
    if (!reference.length) reference.push(...traces);
    assert.ok(traces.every((x, i) => Math.abs(x - reference[i]) < 0.0002));
  }
});
await test('One-sided pressure creeps under load, releases without suction and respects firmness', () => {
  const shape = defaults;
  const { rig } = prepare(asset, { shape });
  const actor = { shape, pose: presetPose(), seated: false };
  let last = 0;
  for (let j = 0; j <= 25; j++) {
    const motion = inertia(rig, actor, j === 0 || j >= 5, false, j * 33);
    const load = j > 0 && j < 5 ? 0.02 : 0;
    const force = new Vector3(load, 0, 0),
      other = new Vector3(),
      firm = force.clone();
    motion.respond(force, 0, 1);
    motion.respond(other, 1, 1);
    motion.respond(firm, 2, 0);
    assert.equal(other.length(), 0);
    assert.equal(firm.x, load);
    assert.ok(force.x >= 0 && force.x <= 0.02);
    if (load) assert.ok(force.x > last && force.x < load);
    if (j === 5) assert.ok(force.x > 0.002);
    if (j >= 5) assert.ok(force.x <= last);
    last = force.x;
  }
  assert.equal(last, 0);
});
await test('Fingertips clear the displayed outer thigh during an oblique press', () => {
  for (const id of [3, 6]) {
    const shape = {
      ...applyBuild(defaults, 'lineup' + id),
      bellySoft: 1,
      gluteSoft: 1,
      bustSoft: 1,
    };
    const { prepared, rig, mask } = prepare(asset, { shape });
    const pose = presetPose();
    for (const rotation of [
      [0.1047864234, -0.4376610241, -0.2079318672, 0.8684681756],
      [0.1011317564, -0.4223965916, -0.2097336972, 0.8759938718],
    ]) {
      pose.rotations['upperarm01.R'] = rotation;
      const result = surface(prepared, rig, pose, mask, shape, false);
      sub.update(result.unloaded, result.settings);
      const initial = enclosed(sub.positions, sub.triangles);
      assert.throws(() => assertClear('Body'), /Body crossing/);
      sub.update(result.vertices, result.settings);
      assertClear('Body');
      const change = Math.abs(enclosed(sub.positions, sub.triangles) - initial);
      assert.ok(change < 1, 'volume drift in mL ' + change);
      const first = sub.positions.slice();
      sub.update(asset.chart);
      sub.update(result.vertices, result.settings);
      assert.deepEqual(sub.positions, first);
    }
  }
});
await test('Staggered thighs close without crossing or losing bulk through the stride', () => {
  for (const weight of [0.55, 0.78, 1]) {
    const shape = { ...defaults, gender: 1, weight, thighs: 0.7, adipose: 0.33 };
    const { prepared, rig, mask } = prepare(asset, { shape });
    const volumes = [];
    for (const turn of [0, -5, -9, -12, -16, -20]) {
      let pose = presetPose();
      for (const [key, angles] of Object.entries({
        'upperleg01.L': [-16, 5, turn],
        'upperleg01.R': [-8, 4, turn - 5],
        'lowerleg01.L': [105, 13, 9],
        'lowerleg01.R': [32, 0, 2],
      }))
        pose = rig.setAngles(pose, key, angles, false);
      const result = surface(prepared, rig, pose, mask, shape, false);
      sub.update(result.vertices, result.settings);
      assertClear('Body');
      volumes.push(enclosed(sub.positions, sub.triangles));
    }
    assert.ok(Math.max(...volumes) - Math.min(...volumes) < 65);
  }
});
await test('Pressure release is independent of tick subdivision and settles without a long tail', () => {
  for (const height of [155, 195]) {
    const shape = { ...defaults, height };
    const { rig } = prepare(asset, { shape });
    const actor = { shape, pose: presetPose(), seated: false };
    const scale = height / 170;
    const sample = (steps: number[]) => {
      let tick = inertia(rig, actor, false, true, 0);
      tick.pressure.set(0, -0.05 * scale);
      tick.pressure.set(3, -0.002 * scale);
      for (const time of steps) tick = inertia(rig, actor, false, false, time);
      assert.ok(!tick.pressure.has(3));
      const load = tick.pressure.get(0);
      return load === undefined ? 0 : -load / scale;
    };
    const depth = sample([20]);
    assert.ok(depth > 0.02 && depth < 0.03);
    assert.ok(Math.abs(depth - sample([2, 7, 13, 20])) < 1e-12);
    assert.equal(sample([20, 50, 100]), 0);
  }
});
await test('Thigh indentation recovers after the hand leaves and holding still settles', () => {
  const shape = applyBuild(defaults, 'lineup3');
  const { prepared, rig, mask } = prepare(asset, { shape });
  const press = presetPose(),
    open = presetPose();
  press.rotations['upperarm01.R'] = [0.0795191753, -0.3922804074, -0.1820609891, 0.8981350561];
  const poses = [press, press, ...Array.from({ length: 12 }, () => open)];
  const h = contactHistory(rig, mask, shape, poses);
  const depths = h.pressure.map((row) => Math.max(0, ...row.map(([, x]) => -x)));
  assert.equal(depths[0], 0);
  assert.ok(depths[2] > 0.01);
  assert.equal(depths.at(-1), 0);
  for (let t = 3; t < depths.length; t++) assert.ok(depths[t] <= depths[t - 1]);
  const still = { shape, pose: press, seated: false };
  for (let j = 0; j < 3; j++) {
    const tick = inertia(rig, still, false, j === 0, 10 * j);
    surface(prepared, rig, press, mask, shape, false, tick);
    assert.equal(tick.active, false);
  }
  const tick = inertia(rig, { ...still, pose: open }, false, false, 30);
  const end = surface(prepared, rig, open, mask, shape, false, tick);
  assert.ok(tick.active);
  const render = (i: number) =>
    surface(
      prepared,
      rig,
      open,
      mask,
      shape,
      false,
      replayContact(tick, [h], i, 0),
    ).vertices.slice();
  const first = render(2);
  const rested = render(13);
  assert.deepEqual(render(2), first);
  assert.ok(first.some((x, i) => Math.abs(x - rested[i]) > 0.005));
  assert.ok(end.vertices.every(Number.isFinite));
  assert.equal(inertia(rig, still, false, true, 40).pressure.size, 0);
});
await test('Clip pressure builds up and releases identically across seeks and skipped draws', () => {
  const shape = { ...applyBuild(defaults, 'lineup3'), bellySoft: 1, gluteSoft: 1, bustSoft: 1 };
  const { prepared, rig, mask } = prepare(asset, { shape });
  const open = compose(prepared, library[8], shape, mask);
  const loaded = compose(prepared, library[4], shape, mask);
  const poses = [open, loaded, loaded, loaded, open, open, open, open, open];
  const h = contactHistory(rig, mask, shape, poses);
  assert.ok(h.forces.slice(0, 18).every((x) => x === 0));
  assert.ok(h.forces.slice(18, 36).some((x) => Math.abs(x) > 0.001));
  assert.ok(h.forces.slice(72, 90).some((x) => Math.abs(x) > 0.00015));
  const expected = new Map<number, Float32Array>();
  for (const order of [
    poses.map((_, j) => j),
    [0, 2, 4, 6, 8],
    [0, 4, 8],
    [0, 8],
    [8, 6, 4, 3, 3, 2, 0, 3, 8],
  ]) {
    let last = -1;
    let motion: ReturnType<typeof inertia> | undefined;
    for (const i of order) {
      if (i < last) last = -1;
      for (let j = last + 1; j <= i; j++)
        motion = inertia(
          rig,
          { shape, pose: poses[j], seated: false },
          false,
          j === 0,
          (j * 1000) / 120,
        );
      last = i;
      assert.ok(motion);
      const o = surface(
        prepared,
        rig,
        poses[i],
        mask,
        shape,
        false,
        replayContact(motion, [h], i, 0),
      );
      sub.update(o.vertices, o.settings);
      if (expected.has(i)) assert.deepEqual(sub.positions, expected.get(i));
      else expected.set(i, sub.positions.slice());
    }
  }
});
for (const i of [3, 6]) {
  await test(
    lineup[i].label + ' transient twists preserve volume, clear folds and export settled',
    () => {
      const shape = {
        ...applyBuild(defaults, 'lineup' + i),
        bellySoft: 1,
        gluteSoft: 1,
        bustSoft: 1,
        firmness: 0,
      };
      const { rig, mask, prepared } = prepare(asset, { shape });
      for (const j of [8, 3, 9]) {
        const entry = library[j],
          pose = compose(prepared, entry, shape, mask);
        const actor = { shape, pose, seated: !!entry.seat };
        const rest = surface(prepared, rig, pose, mask, shape, entry.seat);
        sub.update(rest.vertices, rest.settings, rest.seat, rig.position('root'));
        const volume = enclosed(sub.positions, sub.triangles);
        const rotated = {
          ...pose,
          rotations: { ...pose.rotations, root: [0, Math.sin(0.05), 0, Math.cos(0.05)] },
        };
        inertia(rig, { ...actor, pose: rotated }, true, true, 0);
        for (const t of [16, 49, 115, 214, 415, 650]) {
          const m = inertia(rig, actor, t !== 16, false, t);
          const result = surface(prepared, rig, pose, mask, shape, entry.seat, m);
          sub.update(result.vertices, result.settings, result.seat, rig.position('root'));
          const drift = Math.abs(enclosed(sub.positions, sub.triangles) / volume - 1);
          assert.ok(drift < 0.0015, entry.name + ' drift ' + drift);
          assertClear('Body');
          if (t === 16) {
            assert.ok(m.offsets[4].distanceTo(m.offsets[5]) > 0.003);
            assert.ok(result.vertices.some((v, n) => Math.abs(v - rest.vertices[n]) > 0.001));
          }
          if (t === 650) assert.deepEqual(result.vertices, rest.vertices);
        }
        inertia(rig, { ...actor, pose: rotated }, false, false, 680);
        const stopped = inertia(rig, actor, true, true, 696);
        assert.deepEqual(
          surface(prepared, rig, pose, mask, shape, entry.seat, stopped).vertices,
          rest.vertices,
        );
      }
    },
  );
}

await test('Weight shift keeps support points in reach and returns the original pose', () => {
  for (const i of [3, 6]) {
    const shape = applyBuild(defaults, 'lineup' + i);
    const { rig, prepared, mask } = prepare(asset, { shape });
    for (const j of [3, 8, 9]) {
      const pose = compose(prepared, library[j], shape, mask);
      const seated = !!library[j].seat;
      const actor = { ...initial, pose, shape, seated, pins: {} };
      const keys = seated ? ['wrist.L', 'wrist.R'] : ['foot.L', 'foot.R'];
      const original = structuredClone(pose);
      const anchors = pinsFor(rig, pose, keys);
      for (let t = 0; t < 0.57; t += 0.033) {
        const sample = sway(rig, actor, t);
        rig.apply(sample);
        for (const key of keys) {
          const error = rig.position(key).distanceTo(new Vector3(...anchors[key]));
          assert.ok(error < 0.003, key + ' moved ' + error);
        }
      }
      assert.deepEqual(sway(rig, actor, 0.65), original);
      assert.deepEqual(pose, original);
    }
  }
});
await test('Upward acceleration compresses and releases the two sides symmetrically', () => {
  const shape = applyBuild(defaults, 'lineup3');
  const { rig } = prepare(asset, { shape });
  const pose = presetPose();
  // An abrupt stop should produce visible lag without stretching the
  // attachment as far as the previous linear response.
  const actor = { shape, pose, seated: false };
  inertia(rig, actor, false, true, -20);
  pose.position[1] = 0.08;
  const impact = inertia(rig, actor, false, false, -10).offsets[4].length();
  assert.ok(impact > 0.008 && impact < 0.016);
  const history: Vector3[] = [];
  for (let j = 0; j <= 100; j++) {
    pose.position[1] = j < 20 ? 0.02 * (1 - Math.cos((j * Math.PI) / 20)) : 0.04;
    const m = inertia(rig, { shape, pose, seated: false }, false, j === 0, j * 10);
    const a = m.offsets[4],
      b = m.offsets[5];
    assert.ok(Math.abs(a.x + b.x) < 1e-5 && Math.abs(a.z - b.z) < 1e-5);
    history.push(b);
  }
  assert.ok(history.some((p) => p.x > 0.0005 && p.y > 0 && p.z < 0));
  assert.ok(history.some((p) => p.x < -0.0005 && p.y < 0 && p.z > 0));
  assert.ok(
    history.findIndex((p) => Math.abs(p.y) > 0.0005) <
      history.findIndex((p) => Math.abs(p.x) > 0.0005),
  );
  // Exponential recovery is asymptotic. At one second the remaining
  // displacement must be below one nanometre and rendering settled.
  assert.ok(history[100].length() < 1e-9);
  assert.equal(inertia(rig, { shape, pose, seated: false }, false, false, 1010).active, false);
});

await test('Breath follows waist tape excursions on both builds', () => {
  for (const id of ['lineup3', 'lineup6']) {
    const shape = applyBuild(defaults, id);
    const { rig, prepared, mask } = prepare(asset, { shape });
    const base = surface(prepared, rig, presetPose(), mask, shape, false);
    const ref = standingMeasures(prepared, base);
    for (const mm of [0, 6, 24, 41]) {
      const vertices = base.vertices.slice();
      breathe(rig, vertices, mm);
      const { waist, arm } = standingMeasures(prepared, { ...base, vertices });
      assert.ok(Math.abs(10 * (waist - ref.waist) - mm) < 1.5);
      assert.equal(arm, ref.arm);
      if (!mm) assert.deepEqual(vertices, base.vertices);
    }
  }
});

await test('Fitted finger pads stay clear in closed grips without moving the open hand', () => {
  const shape = { ...defaults, gender: 0, height: 173, weight: 1, muscle: 0.065, adipose: 1 };
  const { rig, prepared, mask } = prepare(asset, { shape });
  for (const preset of ['open', 'relaxed', 'point', 'fist', 'curl']) {
    let pose = presetPose();
    for (const side of ['L', 'R']) {
      if (preset === 'curl') {
        for (let f = 1; f <= 5; f++) pose = setFingerCurl(rig, pose, side, f, f === 1 ? 0.4 : 0.8);
      } else pose = handPose(rig, pose, side, preset);
    }
    const result = surface(prepared, rig, pose, mask, shape, false);
    if (preset === 'open' || preset === 'relaxed') {
      const copy = result.vertices.slice();
      prepared.model.skin.spread(copy, shape.height / 170);
      assert.deepEqual(copy, result.vertices);
    }
    sub.update(result.vertices, result.settings);
    assertClear('Body');
  }
});

await test('A bent elbow keeps wrist contact active as the upper arm swings back', () => {
  for (const weight of [0.65, 0.9, 1]) {
    const shape = { ...defaults, gender: 0, weight, muscle: 0.1, adipose: weight };
    const { prepared, rig, mask } = prepare(asset, { shape });
    for (const x of [0.33, 0.38, 0.42, 0.46]) {
      const pose = handPose(rig, presetPose(), 'R', 'relaxed');
      pose.rotations['upperarm01.R'] = new Quaternion(x, 0, -0.38, 0.82).normalize().toArray();
      pose.rotations['lowerarm01.R'] = new Quaternion(-0.13, -0.26, 0.49, 0.82)
        .normalize()
        .toArray();
      const result = surface(prepared, rig, pose, mask, shape, false);
      sub.update(result.vertices, result.settings);
      assertClear('Body');
    }
  }
});

await test('Deep hip flexion separates the thigh and abdomen without losing volume', () => {
  for (const weight of [0.7, 0.95, 1]) {
    const shape = {
      ...defaults,
      gender: 0,
      weight,
      torsoDepth: 0.35,
      hipDepth: 0.67,
      legFat: 0.28,
      abdomen: 0.44,
      muscle: 0.065,
      lowerFold: 0.27,
      adipose: weight,
      thighs: 0.7,
      belly: 0.67,
      roundBelly: 0.35,
      quadMass: 0.42,
      hips: -0.2,
    };
    const { prepared, rig, mask } = prepare(asset, { shape });
    for (const x of [0.72, 0.74]) {
      let pose = presetPose();
      pose.rotations = {};
      for (const key of ['spine01', 'spine03', 'spine05'])
        pose = rig.setAngles(pose, key, [10, 0, 0], false);
      for (const side of ['R', 'L']) {
        const sign = side === 'R' ? 1 : -1;
        pose.rotations['upperleg01.' + side] = new Quaternion(-x, sign * 0.23, sign * 0.09, 0.66)
          .normalize()
          .toArray();
        pose.rotations['lowerleg01.' + side] = new Quaternion(0.41, 0, 0, 0.91)
          .normalize()
          .toArray();
      }
      const { vertices, settings, unloaded } = surface(prepared, rig, pose, mask, shape, false);
      sub.update(unloaded, settings);
      const ref = enclosed(sub.positions, sub.triangles);
      sub.update(vertices, settings);
      assert.ok(Math.abs(enclosed(sub.positions, sub.triangles) - ref) < 1);
      assertClear('Body');
    }
  }
});
await test('Backward reach clears the shoulder fold without losing display volume', () => {
  for (const gender of [0, 1])
    for (const weight of [0.6, 1]) {
      const shape = {
        ...defaults,
        gender,
        weight,
        adipose: weight * 0.46,
        muscle: 0.84,
        shoulders: 0.55,
        arms: 0.37,
      };
      const { prepared, rig, mask } = prepare(asset, { shape });
      for (const bend of [false, true])
        for (const x of [0.36, 0.42, 0.48]) {
          const pose = presetPose();
          pose.rotations = {};
          if (bend)
            for (const k of ['spine01', 'spine03', 'spine05'])
              pose.rotations[k] = new Quaternion(0.04, 0.01, 0.01, 0.999).normalize().toArray();
          for (const sign of [-1, 1]) {
            const side = sign > 0 ? 'L' : 'R';
            pose.rotations['upperarm01.' + side] = new Quaternion(
              x,
              -0.02 * sign,
              0.395 * sign,
              0.81,
            )
              .normalize()
              .toArray();
            if (bend)
              pose.rotations['lowerarm01.' + side] = new Quaternion(
                -0.155,
                0.216 * sign,
                -0.428 * sign,
                0.864,
              )
                .normalize()
                .toArray();
          }
          const { vertices, settings, unloaded } = surface(prepared, rig, pose, mask, shape, false);
          sub.update(unloaded, settings);
          const ref = enclosed(sub.positions, sub.triangles);
          sub.update(vertices, settings);
          assertClear('Body');
          assert.ok(Math.abs(enclosed(sub.positions, sub.triangles) - ref) < 1);
        }
    }
});

await test('A staggered stride clears the opposite groin on both sides', () => {
  for (const gender of [0, 1])
    for (const weight of [0.75, 1]) {
      const shape = {
        ...defaults,
        gender,
        weight,
        adipose: weight,
        hipDepth: 0.67,
        legFat: 0.28,
        hips: -0.22,
        belly: 0.69,
        glutes: 0.27,
        thighs: 0.7,
        quadMass: 0.43,
      };
      const { prepared, rig, mask } = prepare(asset, { shape });
      for (const side of ['L', 'R']) {
        for (const x of [0.44, 0.56, 0.62]) {
          const pose = presetPose();
          pose.rotations = {};
          const sign = side === 'R' ? 1 : -1;
          const other = side === 'R' ? 'L' : 'R';
          pose.rotations['upperleg01.' + side] = new Quaternion(
            -x,
            -0.06 * sign,
            0.08 * sign,
            Math.sqrt(1 - x * x),
          )
            .normalize()
            .toArray();
          pose.rotations['lowerleg01.' + side] = new Quaternion(0.08, -0.03 * sign, -0.01 * sign, 1)
            .normalize()
            .toArray();
          pose.rotations['upperleg01.' + other] = new Quaternion(
            0.09,
            0.06 * sign,
            0.01 * sign,
            0.99,
          )
            .normalize()
            .toArray();
          pose.rotations['lowerleg01.' + other] = new Quaternion(
            0.41,
            0.12 * sign,
            0.06 * sign,
            0.9,
          )
            .normalize()
            .toArray();
          const { vertices, settings, unloaded } = surface(prepared, rig, pose, mask, shape, false);
          sub.update(unloaded, settings);
          const ref = enclosed(sub.positions, sub.triangles);
          sub.update(vertices, settings);
          assert.ok(Math.abs(enclosed(sub.positions, sub.triangles) - ref) < 1);
          assertClear('Body');
        }
      }
    }
});
