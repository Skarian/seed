import assert from 'node:assert/strict';
import test from 'node:test';
import { asset } from './model.ts';
import { sculpt, dials } from '../creator.ts';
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
      for (const end of [-1, 1]) {
        const values = neutral.slice();
        values[index] = end;
        const fit = sculpt(asset, gender, 170, values, alignment);
        assert.ok(
          fit.profile.every((v) => Number.isFinite(v) && v > 0 && v < 0.6),
          dial,
        );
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
