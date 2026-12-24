import assert from 'node:assert/strict';
import test from 'node:test';
import { Quaternion, Vector3 } from 'three';
import { chestLoft as fitChest, supportChest } from '../chest.ts';
import { presetPose } from '../character/posing.ts';
import { fairChest, fairThighs } from '../relief.ts';
import { compose } from '../poses.ts';
import { prepare } from '../cast.ts';
import { surface } from '../surface.ts';
import { library } from '../library.ts';
import { asset, sub, enclosed, assertClear } from './model.ts';
import { sculpt } from '../creator.ts';
import { body, dials } from '../build.ts';
import { chestSections, landmarks, silhouette } from '../tools/profile.ts';
import { initial, readStudy } from '../study.ts';
for (const gender of [0, 1]) {
  await test('Character Lab dial endpoints and study round trip, frame ' + gender, () => {
    const alignment = { stance: 0.155, reach: 0.34 };
    const neutral = dials.map(() => 0);
    const { profile, extra } = sculpt(asset, gender, 170, neutral, alignment);
    assert.equal(profile.length, 21);
    assert.equal(extra.length, 20);
    const open = sculpt(asset, gender, 170, neutral, { ...alignment, reach: 0.5 });
    assert.ok(open.extra[7] > extra[7]);
    const wider = neutral.slice();
    wider[6] = 0.5;
    const mid = sculpt(asset, gender, 170, wider, alignment).profile;
    wider[6] = 1;
    const broad = sculpt(asset, gender, 170, wider, alignment).profile;
    assert.ok(broad[6] > mid[6] && mid[6] > profile[6]);
    assert.ok(broad[4] > mid[4] && mid[4] > profile[4]);
    wider[4] = -1;
    assert.ok(sculpt(asset, gender, 170, wider, alignment).profile[4] < broad[4]);
    if (gender) {
      const chest = neutral.slice();
      chest[3] = -1;
      const flat = sculpt(asset, gender, 170, chest, alignment);
      chest[3] = 0.6;
      const full = sculpt(asset, gender, 170, chest, alignment);
      for (const j of [11, 12])
        assert.ok(flat.profile[j] < profile[j] && profile[j] < full.profile[j]);
    }
    const athlete = neutral.slice();
    athlete[0] = 0.76;
    athlete[1] = 0.85;
    athlete[12] = -0.65;
    const defined = sculpt(asset, gender, 170, athlete, alignment).shape;
    athlete[12] = 0.65;
    const soft = sculpt(asset, gender, 170, athlete, alignment).shape;
    assert.equal(soft.muscle, defined.muscle);
    assert.ok(soft.adipose > defined.adipose && soft.relief < defined.relief);
    for (const [index, dial] of dials.entries()) {
      for (const end of dial === 'Support' ? [1] : [-1, 1]) {
        const values = neutral.slice();
        values[index] = end;
        const fit = sculpt(asset, gender, 170, values, alignment);
        assert.ok(
          fit.profile.every((v) => Number.isFinite(v) && v > 0 && v < 0.6),
          dial,
        );
        assert.equal(fit.outline.length, 32);
        assert.ok(fit.outline.every(Number.isFinite));
        if ((dial === 'Fullness' || index >= 23) && !gender) assert.deepEqual(fit.profile, profile);
        else
          assert.ok(
            fit.profile.some((v, i) => Math.abs(v - profile[i]) > 0.0001),
            dial,
          );
        assert.ok(fit.extra.every(Number.isFinite), dial);
        const study = readStudy(
          JSON.stringify({
            format: 'forma-1',
            title: dial,
            state: { ...initial, shape: fit.shape, pose: fit.pose, edited: true },
            camera: { position: [0, 1, 4], target: [0, 1, 0], aspect: 1, fov: 36 },
          }),
        );
        for (const [key, value] of Object.entries(fit.shape))
          assert.ok(study.state.shape[key] === value, key);
      }
    }
  });
}

await test('Heavy creator builds retain volume when folding at the hips', () => {
  for (const values of [
    [1, 0.64, -0.03, 0.79, 0.77, 0.95, -0.58, 0.91, 0.97, 1, 0.65, 0.91, 0.67],
    [0.83, -0.4, 0.7, 0.35, -0.7, 1, -0.85, 0.29, 0.46, 0.11, 0.17, 0.43, 0.71],
  ]) {
    const shape = body(0, 180, values);
    const { prepared, rig, mask } = prepare(asset, { shape });
    const volumes = library.map((entry) => {
      const pose = compose(prepared, entry, shape, mask);
      const r = surface(prepared, rig, pose, mask, shape, entry.seat);
      sub.update(r.vertices, r.settings, r.seat, rig.position('root'));
      return enclosed(sub.positions, sub.triangles);
    });
    assert.ok(Math.max(...volumes) / Math.min(...volumes) < 1.03);
  }
});

await test('Hands clear a broad pelvis in a narrow stance at both firmness limits', () => {
  const values = dials.map(() => 0);
  values[3] = 0.8;
  values[6] = 0.9;
  values[8] = 0.85;
  for (const firmness of [-1, 1]) {
    values[16] = firmness;
    const fit = sculpt(asset, 1, 169, values, { stance: 0.13, reach: 0.25 });
    sub.update(fit.result.vertices, fit.result.settings);
    assertClear('Body');
  }
});

await test('Upper fullness and seat elevation redistribute the profile independently', () => {
  const shape = dials.map(() => 0);
  const profile = (name: string, value: number) => {
    const x = shape.slice();
    x[dials.indexOf(name)] = value;
    return sculpt(asset, 1, 170, x, { stance: 0.155, reach: 0.34 }).outline;
  };
  const high = profile('Seat height', 1),
    low = profile('Seat height', -1);
  // At the rear, more negative means further from the spine.
  assert.ok(high[19] < low[19] && high[23] > low[23]);
  const full = profile('Fullness', 1),
    soft = profile('Fullness', -1);
  assert.ok(full[2] - soft[2] > full[5] - soft[5]);
  assert.ok(full[2] > soft[2] + 0.006);
});

await test('The glute fold moves independently of peak height on a full thigh', () => {
  const x = dials.map(() => 0);
  x[6] = 0.58;
  x[7] = 1;
  x[8] = 1;
  const measure = (height: number, fullness: number) => {
    x[dials.indexOf('Lower fullness')] = fullness;
    x[dials.indexOf('Fold height')] = height;
    const { result } = sculpt(asset, 1, 169, x, { stance: 0.165, reach: 0.35 });
    sub.update(result.vertices, result.settings);
    assertClear('Body');
    return landmarks(silhouette(sub.positions, sub.triangles, 'seat'));
  };
  const low = measure(-1, 0),
    high = measure(1, 0);
  assert.ok(low.fold - high.fold >= 7);
  assert.ok(Math.abs(low.peak - high.peak) <= 8);
  const lean = measure(0, -1),
    full = measure(0, 1);
  assert.ok(full.edge[low.fold - 6] > lean.edge[low.fold - 6] + 1);
  assert.ok(Math.abs(full.fold - lean.fold) <= 4);
});

await test('Bust controls place the apex and fold independently and fill the lower contour', () => {
  const sample = (index: number, value: number) => {
    const x = dials.map(() => 0);
    x[3] = 0.35;
    x[index] = value;
    const { result } = sculpt(asset, 1, 170, x, { stance: 0.155, reach: 0.34 });
    sub.update(result.vertices, result.settings);
    assertClear('Body');
    return landmarks(silhouette(sub.positions, sub.triangles, 'chest'));
  };
  assert.ok(sample(23, -1).peak > sample(23, 1).peak + 8);
  assert.ok(sample(24, 1).edge[55] > sample(24, -1).edge[55] + 1.5);
  const low = sample(25, -1),
    high = sample(25, 1);
  assert.ok(low.fold > high.fold + 4);
  assert.ok(Math.abs(low.peak - high.peak) <= 2);
  assert.ok(sample(28, 1).edge[70] > sample(28, -1).edge[70] + 4);
});

await test('Compact vertical fullness fills the slope with limited forward travel', () => {
  for (const mass of [0, 0.6]) {
    const x = dials.map(() => 0);
    x[0] = mass;
    x[dials.indexOf('Projection')] = -0.5;
    x[dials.indexOf('Inward support')] = 0.75;
    const [start, end] = [0, 1].map((round) => {
      x[dials.indexOf('Vertical fullness')] = round;
      const { result } = sculpt(asset, 1, 170, x, { stance: 0.18, reach: 0.38 });
      sub.update(result.vertices, result.settings);
      assertClear('Body');
      return silhouette(sub.positions, sub.triangles, 'chest');
    });
    assert.ok(end[24] > start[24] + 0.7);
    assert.ok(Math.abs(Math.max(...end) - Math.max(...start)) < 2);
  }
});

await test('Outer fullness changes frontal and oblique support without shifting the apex', () => {
  const sample = (arc: number, guide = 0, mass = 0, lift = 0) => {
    const x = dials.map(() => 0);
    x[0] = mass;
    x[12] = mass ? 0.8 : 0;
    x[3] = 0.35;
    x[14] = lift;
    x[29] = arc;
    x[30] = guide;
    const { result } = sculpt(asset, 1, 170, x, { stance: 0.155, reach: 0.34 });
    sub.update(result.vertices, result.settings);
    assertClear('Body');
    const sections = chestSections(asset, result.vertices);
    return { ...sections, ...landmarks(silhouette(sub.positions, sub.triangles, 'chest')) };
  };
  const narrow = sample(-1),
    wide = sample(1);
  assert.ok(Math.max(...wide.front) > Math.max(...narrow.front) + 0.8);
  assert.ok(Math.max(...wide.diagonal) > Math.max(...narrow.diagonal) + 1);
  assert.ok(Math.abs(wide.peak - narrow.peak) <= 2);
  const inward = sample(0, 1),
    outward = sample(0, -1);
  assert.ok(Math.max(...outward.diagonal) - Math.max(...inward.diagonal) > 5);
  assert.ok(Math.abs(inward.peak - outward.peak) <= 2);

  // On fuller builds the ribs share the outline, so the front gains less.
  // Check intermediate values too, since a strong shear can reverse the
  // oblique silhouette even when the endpoints are in the right order.
  for (const [mass, lift] of [
    [0.55, 0],
    [0.85, 0],
    [1, 0],
    [0.85, -0.75],
  ]) {
    const start = sample(0, 0, mass, lift);
    let prior = start;
    for (let step = 1; step <= 10; step++) {
      const next = sample(step / 10, 0, mass, lift);
      assert.ok(Math.max(...next.front) > Math.max(...prior.front));
      assert.ok(Math.max(...next.diagonal) >= Math.max(...prior.diagonal));
      assert.ok(Math.abs(next.peak - start.peak) <= 1);
      prior = next;
    }
    const width = Math.max(...prior.front) - Math.max(...start.front);
    const reach = Math.max(...prior.diagonal) - Math.max(...start.diagonal);
    assert.ok(width > 0.5 && reach < 3);
  }
});

await test('Inward support keeps the upper attachment and lower fold stable across body masses', () => {
  for (const mass of [-0.55, 0.1, 0.85]) {
    const x = dials.map(() => 0);
    x[0] = mass;
    x[3] = 0.62;
    x[29] = 0.75;
    const sweep = [-1, -0.5, 0, 0.5, 1].map((support) => {
      x[30] = support;
      const { result } = sculpt(asset, 1, 170, x, { stance: 0.19, reach: 0.38 });
      sub.update(result.vertices, result.settings);
      assertClear('Body');
      const { front, diagonal } = chestSections(asset, result.vertices);
      const { peak, fold } = landmarks(silhouette(sub.positions, sub.triangles, 'chest'));
      return { upper: front[4], reach: Math.max(...diagonal), peak, fold };
    });
    for (const [i, point] of sweep.entries()) {
      if (i) assert.ok(point.reach < sweep[i - 1].reach);
      assert.ok(Math.abs(point.upper - sweep[0].upper) < 1);
      assert.ok(Math.abs(point.peak - sweep[0].peak) <= 1);
      assert.ok(Math.abs(point.fold - sweep[0].fold) <= 1);
    }
  }
});

await test('A local ridge relaxes without transferring volume across the sternum', () => {
  const x = dials.map(() => 0);
  x[3] = 0.8;
  x[13] = 0.75;
  const { result, shape } = sculpt(asset, 1, 170, x, { stance: 0.18, reach: 0.4 });
  const v = result.vertices.slice(),
    control = v.slice();
  let tip = 0;
  for (let i = 0; i < v.length; i += 3) {
    if (
      asset.chart[i] < 0.055 ||
      asset.chart[i] > 0.12 ||
      asset.chart[i + 1] < 0.327 ||
      asset.chart[i + 1] > 0.385
    )
      continue;
    if (!tip || v[i + 2] > v[tip + 2]) tip = i;
  }
  assert.ok(tip);
  v[tip + 2] += 0.006;
  const volume = enclosed(v, asset.arrays.triangles);
  fairChest(control, asset, shape, new Quaternion());
  fairChest(v, asset, shape, new Quaternion());
  assert.ok(Math.abs(v[tip + 2] - control[tip + 2]) < 0.003);
  assert.ok(Math.abs(enclosed(v, asset.arrays.triangles) - volume) < 1);
  for (let i = 0; i < v.length; i += 3) {
    if (asset.chart[i] >= 0) continue;
    for (let axis = 0; axis < 3; axis++) assert.equal(v[i + axis], control[i + axis]);
  }
  sub.update(v, shape);
  assertClear('Body');
});

await test('Hip flexion rounds an outer thigh ridge without moving the other leg or the knee', () => {
  const x = dials.map(() => 0);
  x[0] = 0.95;
  x[8] = 0.9;
  const { result, shape } = sculpt(asset, 1, 170, x, { stance: 0.18, reach: 0.4 });
  const v = result.vertices.slice(),
    c = asset.chart;
  let tip = 0,
    nearest = Infinity;
  for (let i = 0; i < c.length; i += 3) {
    const distance = Math.hypot(c[i] - 0.174, c[i + 1] + 0.172, c[i + 2] - 0.085);
    if (distance < nearest) {
      nearest = distance;
      tip = i;
    }
  }
  const control = v.slice();
  v[tip] += 0.005;
  v[tip + 2] += 0.005;
  const volume = enclosed(v, asset.arrays.triangles);
  fairThighs(control, asset, 1, [-1, 0.2]);
  fairThighs(v, asset, 1, [-1, 0.2]);
  assert.ok(Math.hypot(v[tip] - control[tip], v[tip + 2] - control[tip + 2]) < 0.003);
  assert.ok(Math.abs(enclosed(v, asset.arrays.triangles) - volume) < 2);
  for (let i = 0; i < c.length; i += 3) {
    if (c[i] > 0.075 && c[i + 1] > -0.39 && c[i + 1] < -0.04 && c[i + 2] > -0.032) continue;
    for (let j = i; j < i + 3; j++) assert.equal(v[j], result.vertices[j]);
  }
  sub.update(v, shape);
  assertClear('Body');
});

await test('Chest fit uses the settled surface and stays fixed through a pose change', () => {
  const x = dials.map(() => 0);
  x[3] = 0.13;
  x[30] = 1;
  for (const height of [152, 184]) {
    const shape = body(1, height, x);
    const { prepared, rig, mask } = prepare(asset, { shape });
    const neutral = surface({ ...prepared, chestLoft: [] }, rig, presetPose(), mask, shape, false);
    const expected = fitChest(neutral.vertices, asset, shape);
    assert.ok(expected.length > 0);
    for (const entry of library.slice(0, 3)) {
      const pose = compose(prepared, entry, shape, mask);
      const result = surface(prepared, rig, pose, mask, shape, entry.seat);
      sub.update(result.vertices, result.settings, result.seat, rig.position('root'));
      assertClear('Body');
    }
    assert.deepEqual(prepared.chestLoft, expected);
  }
});

await test('Fitted chest curvature stays in the thorax frame', () => {
  const x = dials.map(() => 0);
  x[3] = 0.13;
  x[30] = 1;
  const { result, shape } = sculpt(asset, 1, 170, x, { stance: 0.18, reach: 0.38 });
  const { chestLoft } = prepare(asset, { shape }).prepared;
  assert.ok(chestLoft.length > 0 && chestLoft.length % 4 === 0);
  assert.equal(prepare(asset, { shape: { ...shape, bustGuide: 0 } }).prepared.chestLoft.length, 0);
  const q = new Quaternion().setFromAxisAngle(new Vector3(1, 2, 3).normalize(), 0.85);
  const p = new Vector3(),
    target = new Vector3();
  const v = result.vertices.slice(),
    rotated = v.slice(),
    control = v.slice();
  for (let i = 0; i < v.length; i += 3) p.fromArray(v, i).applyQuaternion(q).toArray(rotated, i);
  fairChest(control, asset, shape, new Quaternion());
  fairChest(v, asset, shape, new Quaternion(), chestLoft);
  fairChest(rotated, asset, shape, q, chestLoft);
  let peak = 0;
  for (let j = 0; j < chestLoft.length; j += 4) {
    const i = chestLoft[j];
    peak = Math.max(peak, p.fromArray(v, i).distanceTo(target.fromArray(control, i)));
    assert.ok(p.applyQuaternion(q).distanceTo(target.fromArray(rotated, i)) < 1e-5);
  }
  assert.ok(peak > 0.001 && peak < 0.025);
});

await test('Compact support follows the chest frame and preserves wide and unsupported builds', () => {
  const x = dials.map(() => 0);
  x[3] = 0.13;
  x[30] = 1;
  const { result, shape } = sculpt(asset, 1, 170, x, { stance: 0.18, reach: 0.38 });
  const v = result.vertices.slice(),
    rotated = v.slice(),
    q = new Quaternion().setFromAxisAngle(new Vector3(1, 0, 0), 1.2);
  const p = new Vector3();
  for (let i = 0; i < v.length; i += 3) p.fromArray(v, i).applyQuaternion(q).toArray(rotated, i);
  supportChest(v, asset, shape, new Quaternion());
  supportChest(rotated, asset, shape, q);
  let width = 0,
    midline = 0;
  for (let i = 0; i < v.length; i += 3) {
    p.fromArray(v, i).applyQuaternion(q);
    assert.ok(p.distanceTo(new Vector3().fromArray(rotated, i)) < 1e-6);
    const lateral = Math.abs(asset.chart[i]);
    if (lateral < 0.02) midline = Math.max(midline, v[i + 2] - result.vertices[i + 2]);
    if (lateral > 0.12) width = Math.max(width, Math.abs(v[i]) - Math.abs(result.vertices[i]));
  }
  assert.ok(width > 0.008 && midline > 0.002);
  // The supported lower pole should extend in depth and turn down
  // without shifting the upper attachment or enlarging the entire torso.
  const full = result.vertices.slice(),
    shallow = full.slice();
  supportChest(full, asset, { ...shape, lowerPole: 1 }, new Quaternion());
  supportChest(shallow, asset, { ...shape, lowerPole: -1 }, new Quaternion());
  let count = 0,
    depth = 0,
    drop = 0;
  for (let i = 0; i < full.length; i += 3) {
    const y = asset.chart[i + 1];
    if (y > 0.48 || y < 0.23) assert.equal(full[i + 2], shallow[i + 2]);
    if (y < 0.325 || y > 0.36 || Math.abs(asset.chart[i]) > 0.075 || asset.chart[i + 2] < 0.1)
      continue;
    count++;
    depth += full[i + 2] - shallow[i + 2];
    drop += shallow[i + 1] - full[i + 1];
  }
  assert.ok(count > 0 && depth / count > 0.005 && drop / count > 0.003);

  const controls: (typeof shape)[] = [{ bustGuide: 0 }, { cupsize: 1 }, { gender: 0 }];
  for (const change of controls) {
    const control = result.vertices.slice();
    supportChest(control, asset, { ...shape, ...change }, new Quaternion());
    assert.deepEqual(control, result.vertices);
  }
});

await test('Supported upper fullness rolls inward at the arm and fills the upper root', () => {
  const x = dials.map(() => 0);
  x[30] = 1;
  const { result, shape } = sculpt(asset, 1, 170, x, { stance: 0.18, reach: 0.38 });
  const high = result.vertices.slice(),
    low = high.slice();
  supportChest(high, asset, { ...shape, upperPole: 1 }, new Quaternion());
  supportChest(low, asset, { ...shape, upperPole: 0 }, new Quaternion());
  const sums = [0, 0],
    counts = [0, 0];
  for (let i = 0; i < high.length; i += 3) {
    const lateral = Math.abs(asset.chart[i]),
      y = asset.chart[i + 1];
    if (asset.chart[i + 2] < 0.07) continue;
    const region =
      lateral < 0.08 && y > 0.43 && y < 0.46
        ? 0
        : lateral > 0.12 && lateral < 0.15 && y > 0.39 && y < 0.42
          ? 1
          : -1;
    if (region < 0) continue;
    sums[region] += high[i + 2] - low[i + 2];
    counts[region]++;
  }
  assert.ok(sums[0] / counts[0] > 0.003);
  assert.ok(sums[1] / counts[1] < -0.002);
});
