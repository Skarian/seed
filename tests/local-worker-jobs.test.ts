import { it, expect, vi } from 'vitest';

import { fakePool } from './fake-pool.js';

import type { AdapterInventory } from '../server/local/adapters.js';
import { catalog, deferred, fixture, jobsFixture, type JobsContext } from './local-fixture.js';
it('routes Auto to existing rentals first, uses local capacity when busy, and respects overrides', () =>
  fixture(async ({ local, end, db, paths, request, job }) => {
    const cloud = fakePool(db, paths);
    cloud.pool.local = local;
    try {
      await local.enable(true);
      const claim = (id: string, target?: 'cloud' | 'local') =>
        cloud.pool.claimExecutor(id, { ...request, target }, [], new Date().toISOString());
      const [rental] = await cloud.ready();
      expect(claim(job())?.id).toBe(rental?.id);
      const second = job();
      expect(claim(second)?.id).toBe(local.get()?.id);
      end(second);
      expect(claim(job(), 'cloud')).toBeNull();
      expect(claim(job(), 'local')?.id).toBe(local.get()?.id);
      expect(cloud.providers.vast.create).toHaveBeenCalledOnce();
      expect(cloud.providers.runpod.create).not.toHaveBeenCalled();
    } finally {
      await cloud.pool.close();
    }
  }));
it('keeps local device rows out of rental recovery and billing', () =>
  fixture(async ({ local, db, paths }) => {
    await local.enable(true);
    const cloud = fakePool(db, paths);
    try {
      expect(cloud.pool.all()).toEqual([]);
      expect(cloud.pool.get(local.get()?.id ?? '')).toBeNull();
      await cloud.pool.tick();
      expect(cloud.providers.vast.find).not.toHaveBeenCalled();
      expect(cloud.providers.runpod.find).not.toHaveBeenCalled();
      expect(cloud.pool.snapshot().summary.hourly).toBe(0);
    } finally {
      await cloud.pool.close();
    }
  }));
/** Interrupts a submitted local attempt and returns its job and attempt id. */
async function interrupted(f: JobsContext, key: string) {
  f.accept();
  const job = await f.one(key, { target: 'local' });
  await f.settle();
  const attempt = f.attempt(job.id);
  f.crash();
  await f.settle();
  return { job, attempt };
}
it('downloads selected LoRAs added after enablement, including additions while the image engine is warm', () =>
  jobsFixture(async (f) => {
    const loras = catalog(f.paths, ['a']);
    const first = await f.one('new-local-lora-first', { target: 'local', loras });
    await f.settle();
    expect(f.read(first.id).state).toBe('completed');
    expect(f.worker.submit.mock.calls[0]?.[1].loras).toMatchObject([
      { filename: `seed-${'a'.repeat(64)}.safetensors`, strength_model: 0.8 },
    ]);
    const all = catalog(f.paths, ['a', 'b', 'c']);
    const second = await f.one('three-local-loras', { target: 'local', loras: all });
    await f.settle();
    expect(f.read(second.id).state).toBe('completed');
    expect(f.runtime.prepareAdapters).toHaveBeenCalledTimes(2);
    expect(f.runtime.prepareAdapters.mock.calls[1]?.[0]).toHaveLength(3);
    expect(f.runtime.start).toHaveBeenCalledOnce();
    expect(f.local.get()?.installed_loras).toHaveLength(3);
  }));
it('rejects unavailable adapters and retries on a new attempt', () =>
  jobsFixture(async (f) => {
    const loras = catalog(f.paths, ['a']);
    f.runtime.prepareAdapters.mockRejectedValueOnce(Error('HTTP 401: check the Civitai key'));
    const job = await f.one('retry-local-lora', { target: 'local', loras });
    await f.settle();
    const attempt = f.attempt(job.id);
    expect(f.read(job.id).state).toBe('failed');
    expect(f.read(job.id).error).toContain('401');
    expect(f.runtime.start).not.toHaveBeenCalled();
    expect(f.worker.submit).not.toHaveBeenCalled();
    await f.local.recover();
    f.jobs.retry(job.id);
    await f.settle();
    expect(f.read(job.id)).toMatchObject({
      state: 'completed',
    });
    expect(f.attempt(job.id)).not.toBe(attempt);
    expect(f.worker.submit).toHaveBeenCalledOnce();
  }));
it.each(['auto', 'local'])('explains local LoRA preparation for queued %s requests', (target) =>
  jobsFixture(async (f) => {
    const loras = catalog(f.paths, ['a']);
    f.accept();
    await f.jobs.submit({ ...f.request, target: 'local', loras }, 'local-lora-occupies-worker');
    await f.settle();
    const queued = await f.one('local-lora-waits', { target, loras });
    await f.jobs.reconcile();
    expect(f.read(queued.id).state).toBe('queued');
    expect(f.read(queued.id).waiting_reason).toContain('Missing LoRAs download automatically');
    expect(f.read(queued.id).waiting_reason).not.toContain('Start a new worker');
    await f.local.pause();
    await f.jobs.reconcile();
    expect(f.read(queued.id).waiting_reason).toBe('Resume This PC in Workers to run this request.');
  }),
);
it('cancels an active LoRA download before releasing its reservation and never starts the engine', () =>
  jobsFixture(async (f) => {
    const loras = catalog(f.paths, ['a']);
    const download = deferred<AdapterInventory>();
    f.runtime.prepareAdapters.mockReturnValue(download.promise);
    f.runtime.cancelPreparation.mockImplementation(() => {
      download.reject(Error('cancelled'));
      return Promise.resolve();
    });
    const job = await f.one('cancel-local-lora', { target: 'local', loras });
    await f.jobs.reconcile();
    const downloading = f.local.tick();
    await vi.waitFor(() => expect(f.runtime.prepareAdapters).toHaveBeenCalledOnce());
    f.jobs.stopJobs([job.id]);
    await f.jobs.reconcile();
    await downloading;
    expect(f.read(job.id).state).toBe('cancelled');
    expect(f.local.get()?.current_job_id).toBeUndefined();
    expect(f.runtime.start).not.toHaveBeenCalled();
    expect(f.worker.submit).not.toHaveBeenCalled();
  }));
it('recovers completed local output after engine death before considering replay', () =>
  jobsFixture(async (f) => {
    const submit = f.worker.submit.getMockImplementation();
    f.worker.submit.mockImplementationOnce(async (...args) => {
      await submit?.(...args);
      throw new DOMException('lost response', 'TimeoutError');
    });
    const job = await f.one('local-completed-recovery', { target: 'local' });
    await f.jobs.reconcile();
    await f.local.tick();
    await f.jobs.reconcile();
    f.crash();
    f.advance(5000);
    await f.settle();
    expect(f.read(job.id)).toMatchObject({ state: 'completed', worker: { executor: 'local' } });
    expect(f.worker.submit).toHaveBeenCalledOnce();
    expect(f.worker.acknowledge).toHaveBeenCalledOnce();
    expect(f.local.get()?.current_job_id).toBeUndefined();
    expect(f.runtime.start.mock.calls.some((call) => call[0] === true)).toBe(true);
  }));
it('automatically retries a crashed engine with the original seed', () =>
  jobsFixture(async (f) => {
    const { job, attempt } = await interrupted(f, 'automatic-local-retry');
    expect(f.attempt(job.id)).not.toBe(attempt);
    expect(f.read(job.id).seed).toBe(job.seed);
    expect(f.worker.submit).toHaveBeenCalledTimes(2);
  }));
it('schedules an older video before a newer image', () =>
  jobsFixture(async (f) => {
    f.accept();
    const first = await f.one('local-fifo-first-image', { target: 'local' });
    await f.settle();
    const video = await f.one('local-fifo-older-video', {
      target: 'local',
      workflow: 'text-to-video',
      audio: { output: 'generated' },
      output: { size: '480p', aspect: '16:9', duration_seconds: 5 },
    });
    await f.jobs.submit({ ...f.request, target: 'local' }, 'local-fifo-newer-image');
    f.jobs.stopJobs([first.id]);
    await f.settle();
    expect(f.local.get()).toMatchObject({ current_job_id: video.id, worker_class: 'video' });
  }));
it('cloud-wide quit preserves the running local reservation and local-only queue', () =>
  jobsFixture(async (f) => {
    f.accept();
    const running = await f.one('local-survives-cloud-quit');
    await f.settle();
    const queued = await f.one('local-queue-survives-quit', { target: 'local' });
    const cloud = await f.one('cloud-queue-quit', { target: 'cloud' });
    await f.ready();
    await f.pool.actionAll('quit');
    expect(f.read(running.id).state).toBe('running');
    expect(f.local.get()?.current_job_id).toBe(running.id);
    expect(f.runtime.alive).toBe(true);
    expect(f.read(queued.id).state).toBe('queued');
    expect(f.read(cloud.id).state).toBe('cancelled');
  }));

it('frees This PC on save, pauses dispatch on disk errors and resumes automatically', () =>
  jobsFixture(async (f) => {
    f.worker.download.mockRejectedValueOnce(Object.assign(Error('disk full'), { code: 'ENOSPC' }));
    const first = await f.one('local-save-first');
    const next = await f.one('local-save-second');
    await f.settle();
    expect(f.local.get()?.current_job_id).toBeUndefined();
    expect(f.read(next.id).waiting_reason).toContain('disk is full');
    expect(f.read(first.id).state).toBe('running');
    f.advance(5000);
    await f.settle();
    expect(f.read(first.id).state).toBe('completed');
    expect(f.read(next.id).state).toBe('completed');
    expect(f.worker.submit).toHaveBeenCalledTimes(2);
  }));
it('requeues without charging retries after three starts fail', () =>
  jobsFixture(async (f) => {
    f.runtime.start.mockRejectedValue(Error('Cannot launch engine'));
    const job = await f.one('local-start-failure');
    for (const delay of [0, 5000, 10000]) {
      f.advance(delay);
      await f.settle();
    }
    expect(f.runtime.start).toHaveBeenCalledTimes(3);
    expect(f.jobs.publicJob(f.read(job.id))).toMatchObject({ state: 'queued', retries_left: 3 });
    expect(f.worker.submit).not.toHaveBeenCalled();
  }));
