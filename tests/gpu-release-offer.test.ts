import { it, expect } from 'vitest';
import { releaseGpu, type ReleaseOffer } from '../web/app/project/ResultGroup.js';

const run = async (act: () => Promise<unknown>) => {
  const seen: ReleaseOffer[] = [];
  await releaseGpu(act, s => seen.push(s));
  return seen;
};

it('says the GPU is released only once the release went through', async () => {
  let settle!: () => void;
  const seen: ReleaseOffer[] = [];
  const done = releaseGpu(() => new Promise<void>(r => (settle = r)), s => seen.push(s));
  expect(seen).toEqual(['releasing']);
  settle();
  await done;
  expect(seen).toEqual(['releasing', 'released']);
});

it('says a failed release failed, so the owner can try again', async () => {
  expect(await run(() => Promise.reject(Error('offline')))).toEqual(['releasing', 'failed']);
});
