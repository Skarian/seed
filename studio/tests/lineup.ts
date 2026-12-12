import { asset, assertClear, sub } from './model.ts';
import { library } from '../library.ts';
import { compose } from '../poses.ts';
import { surface } from '../surface.ts';
import { prepare } from '../cast.ts';
import { defaults } from '../panel.ts';
import assert from 'node:assert/strict';
import test from 'node:test';
import { evaluatePose, presetPose } from '../character/posing.ts';
import { lineup } from '../lineup.ts';
import { applyBuild } from '../study.ts';
import type { Shape } from '../types.ts';

// Independent check in millilitres via signed tetrahedra on the closed mesh.
function enclosed(v: Float32Array, indices: ArrayLike<number>) {
  let sum = 0;
  for (let t = 0; t < indices.length; t += 3) {
    const a = 3 * indices[t],
      b = 3 * indices[t + 1],
      c = 3 * indices[t + 2];
    sum +=
      v[a] * (v[b + 1] * v[c + 2] - v[b + 2] * v[c + 1]) +
      v[a + 1] * (v[b + 2] * v[c] - v[b] * v[c + 2]) +
      v[a + 2] * (v[b] * v[c + 1] - v[b + 1] * v[c]);
  }
  return (sum * 1e6) / 6;
}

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
