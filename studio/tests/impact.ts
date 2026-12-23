import { inertia } from '../dynamics.ts';
import assert from 'node:assert/strict';
import test from 'node:test';
import { Ray, Vector3 } from 'three';
import { asset, assertClear, sub, enclosed } from './model.ts';
import { sculpt } from '../creator.ts';
import { dials } from '../build.ts';
import { prepare } from '../cast.ts';
import { applyBuild } from '../study.ts';
import { defaults } from '../panel.ts';
import { compose } from '../poses.ts';
import { library } from '../library.ts';

function edgeAt(y: number, angle: number) {
  const { positions: v, triangles: f } = sub;
  let edge = 0;
  for (let j = 0; j < f.length; j += 3)
    for (let k = 0; k < 3; k++) {
      const a = 3 * f[j + k],
        b = 3 * f[j + ((k + 1) % 3)];
      if (v[a + 1] > y || v[b + 1] <= y) continue;
      const t = (y - v[a + 1]) / (v[b + 1] - v[a + 1]);
      const x = v[a] + t * (v[b] - v[a]),
        z = v[a + 2] + t * (v[b + 2] - v[a + 2]);
      if (Math.abs(x) < 0.145) edge = Math.max(edge, x * Math.sin(angle) + z * Math.cos(angle));
    }
  return edge;
}

await test('A broad low attachment keeps a convex return under inward support', () => {
  const values = [
    0.7, 0, -0.7, 0.3, -0.8, 0.3, -0.2, 0.2, 0.9, 0.3, -0.9, 0.1, 0.2, -0.5, -0.8, -0.2, 0, -0.4,
    -0.1, 0.4, -0.7, 0.3, -1, 0, 1, -1, 0.9, 0.9, 0.8, 1, 0.8, 0,
  ];
  const { result } = sculpt(asset, 1, 170, values, { stance: 0.106, reach: 0.32 });
  sub.update(result.vertices, result.settings);
  const { positions, triangles } = sub;
  const a = new Vector3(),
    b = new Vector3(),
    c = new Vector3(),
    hit = new Vector3();
  const ray = new Ray(new Vector3(), new Vector3(0, 0, -1));
  // The outer silhouette can remain convex while a hollow cuts into
  // the visible underside. Sample both sides inside the silhouette.
  for (const x of [-0.095, 0.095]) {
    const [base, mid, peak] = [1.14, 1.17, 1.2].map((y) => {
      ray.origin.set(x, y, 1);
      let depth = -Infinity;
      for (let i = 0; i < triangles.length; i += 3) {
        a.fromArray(positions, 3 * triangles[i]);
        b.fromArray(positions, 3 * triangles[i + 1]);
        c.fromArray(positions, 3 * triangles[i + 2]);
        if (ray.intersectTriangle(a, b, c, false, hit)) depth = Math.max(depth, hit.z);
      }
      assert.ok(Number.isFinite(depth));
      return depth;
    });
    const bow = mid - (base + peak) / 2;
    assert.ok(bow > 0.01 && bow < 0.02, String(bow));
  }
});

await test('The supported lower pole turns back up before joining the ribs on both sides', () => {
  const values = [
    0.23, -0.53, -0.75, 0.17, -0.52, 0.03, -0.48, 0.47, 0.07, 0.06, 0.69, 0.21, -0.47, -0.05, 0.2,
    -0.21, 0, -0.66, -0.68, 0.88, -0.2, -0.61, 0.04, 0.31, 1, 0.06, 0.93, -0.66, 0.91, 1, 0.89,
  ];
  const { result } = sculpt(asset, 1, 170, values, { stance: 0.079, reach: 0.265 });
  sub.update(result.vertices, result.settings);
  assertClear('Body');
  const { positions: v, triangles: f } = sub;
  // Check the silhouette against a 20 mm chord through the fullest region.
  // A vertical strip in profile or a corner at 45 degrees fails this check.
  for (const degrees of [-45, -30, -15, 0, 15, 30, 45]) {
    const angle = (degrees * Math.PI) / 180;
    const [base, arc, shoulder, lower, low, mid, high] = [
      1.21, 1.22, 1.23, 1.235, 1.245, 1.255, 1.265,
    ].map((y) => edgeAt(y, angle));
    // A straight diagonal below an otherwise round apex can pass the upper
    // chord test. Check that the underside also turns across the orbit.
    const bow = arc - (base + shoulder) / 2;
    assert.ok(bow > 0.0015 && bow < 0.004, `${degrees} degrees, lower arc ${bow}`);
    if (degrees !== 0 && Math.abs(degrees) !== 45) continue;
    const rise = mid - (low + high) / 2;
    assert.ok(rise > 0.00055 && rise < 0.0015, String(rise));
    // Keep the lower arc full in profile and turning progressively at 45°.
    if (angle === 0) assert.ok(mid - lower < 0.0025);
    else assert.ok(low - lower > 2 * (mid - low));
  }
  // Slice the subdivided surface at the inner and central lower pole.
  // A depth map alone cannot distinguish an overhang from a steep slope.
  for (const x of [-0.065, -0.045, 0.045, 0.065]) {
    const section: { y: number; z: number }[] = [];
    for (let j = 0; j < f.length; j += 3)
      for (let k = 0; k < 3; k++) {
        const a = 3 * f[j + k],
          b = 3 * f[j + ((k + 1) % 3)];
        if (v[a] > x || v[b] <= x) continue;
        const t = (x - v[a]) / (v[b] - v[a]);
        const y = v[a + 1] + t * (v[b + 1] - v[a + 1]),
          z = v[a + 2] + t * (v[b + 2] - v[a + 2]);
        if (y > 1.18 && y < 1.23 && z > 0.085) section.push({ y, z });
      }
    assert.ok(section.some((a) => section.some((b) => b.z > a.z + 0.007 && b.y < a.y - 0.0005)));
  }
});

await test('Compact and athletic lower contours keep a rounded return across the orbit', () => {
  for (const [bust, projection, muscle] of [
    [-0.12, -0.18, -0.5],
    [0.02, -0.1, 0.05],
    [0.09, -0.4, 0.65],
  ]) {
    const values = dials.map(() => 0);
    values[1] = muscle;
    values[3] = bust;
    values[13] = projection;
    values[24] = 0.86;
    values[30] = 0.75;
    const { result } = sculpt(asset, 1, 170, values, { stance: 0.17, reach: 0.34 });
    sub.update(result.vertices, result.settings);
    assertClear('Body');
    // Limit recession over the lower 20 mm, while requiring a convex arc
    // rather than a straight bevel or a single projecting corner.
    for (const degrees of [-45, -30, -15, 0, 15, 30, 45]) {
      const [base, lower, upper, apex] = [1.21, 1.22, 1.23, 1.24].map((y) =>
        edgeAt(y, (degrees * Math.PI) / 180),
      );
      const bow = lower - (base + upper) / 2;
      const label = String(muscle) + ' muscle, ' + degrees + ' degrees';
      assert.ok(apex - lower > 0.001 && apex - lower < 0.0068, label);
      assert.ok(bow > 0.00115 && bow < 0.0025, label);
    }
  }
});

await test('Chest travel saturates without reversing under increasing impact', () => {
  const shape = applyBuild(defaults, 'lineup3');
  const { rig, prepared, mask } = prepare(asset, { shape });
  const pose = compose(prepared, library[8], shape, mask);
  const actor = { shape, pose, seated: false };
  const profile = prepared.chestProfile;
  let tip = 0,
    last = 0;
  for (let i = 0; i < profile.length; i += 3) if (profile[i + 1] > profile[tip + 1]) tip = i;
  const v = new Float32Array(profile.length);
  for (let i = 0; i < 25; i++) {
    pose.position[1] = 0;
    inertia(rig, actor, false, true, 0);
    pose.position[1] = i * 0.002;
    const m = inertia(rig, actor, false, false, 10);
    m.displace(v.fill(0), tip, 2, profile[tip]);
    assert.ok(-v[tip + 1] >= last - 0.00005);
    last = -v[tip + 1];
  }
  assert.ok(last > 0.006 && last < 0.019);
});

await test('A soft chest retains small motions and limits landing travel across heights', () => {
  for (const height of [155, 185]) {
    const shape = { ...defaults, height, gender: 1, cupsize: 1, firmness: 0, bustSoft: 1 };
    const { rig, prepared } = prepare(asset, { shape });
    const pose = { version: 1, position: [0, 0, 0], rotations: {} };
    const actor = { shape, pose, seated: false };
    const profile = prepared.chestProfile;
    const v = new Float32Array(profile.length);
    const scale = height / 170;
    const shift = new Vector3();
    let last = 0;
    for (const step of [0.004, 0.02, 0.04, 0.08]) {
      pose.position[1] = 0;
      inertia(rig, actor, false, true, 0);
      pose.position[1] = -step * scale;
      const motion = inertia(rig, actor, false, false, 10);
      v.fill(0);
      let peak = 0;
      for (let i = 0; i < v.length; i += 3) {
        motion.displace(v, i, 2, profile[i]);
        peak = Math.max(peak, shift.fromArray(v, i).length() / scale);
      }
      assert.ok(peak >= last - 0.00005 && peak <= 0.024, String(peak));
      if (step === 0.004) assert.ok(peak > 0.002);
      v.fill(0);
      let held = 0;
      for (let i = 0; i < v.length; i += 3) {
        motion.displace(v, i, 2, profile[i], 1);
        held = Math.max(held, shift.fromArray(v, i).length() / scale);
      }
      assert.ok(held > 0 && held < peak * 0.6);
      last = peak;
    }
    assert.ok(last > 0.014);
  }
});
await test('Vertical fullness raises the upper contour without a step at neutral', () => {
  for (const tone of [-0.5, 0.55]) {
    const values = dials.map(() => 0);
    values[1] = tone;
    values[13] = -0.25;
    values[24] = 0.68;
    values[30] = 0.65;
    const contour: number[] = [];
    for (const fill of [0, 0.25, 0.5, 0.75, 1]) {
      values[dials.indexOf('Vertical fullness')] = fill;
      const { result } = sculpt(asset, 1, 170, values, { stance: 0.17, reach: 0.34 });
      sub.update(result.vertices, result.settings);
      assertClear('Body');
      contour.push(edgeAt(1.265, 0));
    }
    for (let i = 1; i < contour.length; i++) {
      const delta = contour[i] - contour[i - 1];
      assert.ok(delta > 0 && delta < 0.006, String(contour));
    }
  }
});

await test('Garment pressure draws the inner surface in while preserving the sternum and volume', () => {
  const x = dials.map(() => 0);
  x[3] = 0.68;
  x[13] = 0.56;
  const alignment = { stance: 0.16, reach: 0.35 };
  let neutral: Float32Array | undefined;
  let previous = Infinity,
    volume = 0;
  for (const support of [0, 0.35, 0.7, 1]) {
    x[dials.indexOf('Support')] = support;
    const fit = sculpt(asset, 1, 170, x, alignment);
    const { vertices: v, settings } = fit.result;
    sub.update(v, settings);
    assertClear('Body');
    const measured = enclosed(v, asset.arrays.triangles);
    if (!support) {
      volume = measured;
      neutral = v.slice();
    }
    assert.ok(Math.abs(measured - volume) < 2, String(measured - volume));
    let sum = 0,
      count = 0;
    for (let i = 0; i < v.length; i += 3) {
      const c = asset.chart;
      if (
        neutral &&
        Math.abs(c[i]) < 0.00001 &&
        c[i + 1] > 0.3 &&
        c[i + 1] < 0.41 &&
        c[i + 2] > 0.09
      )
        assert.ok(Math.abs(v[i + 2] - neutral[i + 2]) < 0.002);
      if (
        Math.abs(c[i]) < 0.04 ||
        Math.abs(c[i]) > 0.07 ||
        Math.abs(c[i + 1] - 0.367) > 0.012 ||
        c[i + 2] < 0.1
      )
        continue;
      assert.ok(c[i] * v[i] > 0);
      sum += Math.abs(v[i]);
      count++;
    }
    assert.ok(count > 0 && sum / count < previous);
    previous = sum / count;
  }
});
