import { inertia } from '../dynamics.ts';
import assert from 'node:assert/strict';
import test from 'node:test';
import { Vector3 } from 'three';
import { asset } from './model.ts';
import { prepare } from '../cast.ts';
import { applyBuild } from '../study.ts';
import { defaults } from '../panel.ts';
import { compose } from '../poses.ts';
import { library } from '../library.ts';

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
      last = peak;
    }
    assert.ok(last > 0.014);
  }
});
