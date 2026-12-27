import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import type { Asset, Shape } from '../types.ts';
import { asset } from './model.ts';
import { defaults } from '../panel.ts';
import { applyBuild } from '../study.ts';
import { knead, kneaded } from '../build.ts';
import { presetPose } from '../character/posing.ts';
import { direct } from '../sim/director.ts';
import type { Clips, Director } from '../sim/director.ts';

const clips: Clips = JSON.parse(
  readFileSync(new URL('../public/character/motion.json', import.meta.url), 'utf8'),
);
const tune = { assist: 3, tone: 1, speed: 1, repeat: false };
const stand = (shape: Shape, from: Asset = asset) =>
  direct(
    from,
    shape,
    clips,
    { motion: 'hold', time: 0, anchor: [0, 0], pose: presetPose(), seat: false },
    tune,
  );
function run(body: Director, seconds: number, each?: () => void) {
  for (let i = 0; i < Math.round(seconds * 60); i++) {
    body.advance(1 / 60);
    each?.();
  }
}
const volume = (v: Float32Array) => {
  const t = asset.arrays.triangles;
  let sum = 0;
  for (let i = 0; i < t.length; i += 3) {
    const [a, b, c] = [3 * t[i], 3 * t[i + 1], 3 * t[i + 2]];
    sum +=
      v[a] * (v[b + 1] * v[c + 2] - v[b + 2] * v[c + 1]) +
      v[a + 1] * (v[b + 2] * v[c] - v[b] * v[c + 2]) +
      v[a + 2] * (v[b] * v[c + 1] - v[b + 1] * v[c]);
  }
  return Math.abs(sum / 6);
};
const builds = ['Muscular', 'Heavyweight', 'Soft curves', 'Anime - Tall', 'Enhanced - Contour'];

await test('A standing body keeps its sculpted form at rest', () => {
  const body = stand(defaults);
  const before = body.live.vertices.slice();
  run(body, 1);
  const drift = body.live.vertices.reduce((m, v, i) => Math.max(m, Math.abs(v - before[i])), 0);
  assert.ok(drift < 0.0005, 'drifted ' + drift);
});

await test('Varied builds move under control and keep their volume', async (t) => {
  const { config } = await import('../character/kernel.ts');
  for (const label of builds)
    await t.test(label, () => {
      const index = config.builds.findIndex((b) => b.label === label);
      assert.ok(index >= 0);
      const body = stand(applyBuild(defaults, index));
      const whole = volume(body.live.vertices);
      const [pelvis] = body.live.doll.bodies;
      for (const motion of ['squat', 'jump', 'run']) {
        body.order({ do: 'move', motion });
        let off = 0,
          change = 0;
        run(body, 2.6, () => {
          off = Math.max(off, pelvis.p.distanceTo(pelvis.home));
          change = Math.max(change, Math.abs(volume(body.live.vertices) / whole - 1));
        });
        assert.ok(body.live.vertices.every(Number.isFinite), motion + ' diverged');
        assert.equal(body.status().limp, false);
        assert.ok(off < 0.2, motion + ' left its path by ' + off);
        assert.ok(change < 0.08, motion + ' changed volume by ' + change);
      }
    });
});

await test('A limp body falls to the floor and gets back up', () => {
  const body = stand(defaults);
  const { y } = body.live.doll.bodies[0].p;
  body.order({ do: 'limp' });
  run(body, 2.5);
  assert.ok(body.status().pelvis[1] < 0.35, 'pelvis at ' + body.status().pelvis[1]);
  body.order({ do: 'stand' });
  run(body, 3);
  assert.ok(Math.abs(body.status().pelvis[1] - y) < 0.03);
});

await test('A thrown ball rebounds and rocks the chest', () => {
  const body = stand(defaults);
  const chest = body.live.doll.find('spine01');
  const start = chest.p.clone();
  body.order({ do: 'throw', from: [0, start.y, 2.2], velocity: [0, 1.2, -9] });
  let moved = 0,
    deepest = 9;
  run(body, 1.2, () => {
    moved = Math.max(moved, chest.p.distanceTo(start));
    deepest = Math.min(deepest, body.status().balls[0].p[2]);
  });
  assert.ok(moved > 0.05 && moved < 0.4, 'moved ' + moved);
  assert.ok(deepest > 0, 'the ball passed through');
  assert.ok(chest.p.distanceTo(start) < 0.03);
});

await test('Pulling the body moves it and letting go returns it', () => {
  const body = stand(defaults);
  const hand = body.live.doll.find('wrist.L');
  const start = hand.p.clone();
  body.order({ do: 'grab', bone: 'wrist.L', point: start.toArray() });
  body.order({ do: 'drag', point: [start.x + 0.2, start.y + 0.25, start.z] });
  run(body, 0.7);
  assert.ok(hand.p.distanceTo(start) > 0.12);
  body.order({ do: 'release' });
  run(body, 2);
  assert.ok(hand.p.distanceTo(start) < 0.03);
});

await test('Quick shape dials keep detailed edits and undo exactly', () => {
  const edited: Shape = { ...defaults, neck: 0.3 };
  const heavy = knead(knead(edited, 0, 0.7), 5, 0.5);
  assert.ok(heavy.weight > edited.weight && heavy.belly > edited.belly);
  assert.equal(kneaded(heavy)[0], 0.7);
  const back = knead(knead(heavy, 0, 0), 5, 0);
  for (const [key, value] of Object.entries(edited))
    assert.ok(Math.abs(back[key] - value) < 1e-9, key);
});
