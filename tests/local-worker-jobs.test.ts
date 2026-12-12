import { it, expect, vi } from 'vitest';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fakePool } from './fake-pool.js';
import { Jobs } from '../server/jobs/jobs.js';
import { bindExecutor } from '../server/pool/executors.js';
import type { WorkerReceipt } from '../server/worker/contracts.js';
import type { AdapterInventory } from '../server/local/adapters.js';
import { catalog, deferred, fixture, type Context } from './local-fixture.js';
it('routes Auto to existing rentals first, uses local capacity when busy, and respects overrides', () =>
  fixture(async ({ local, db, paths, request, job }) => {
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
      local.complete(second);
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
function jobsSetup(context: Context) {
  const { db, paths, local } = context,
    cloud = fakePool(db, paths);
  cloud.pool.local = local;
  vi.spyOn(cloud.pool, 'executionDriver').mockImplementation((worker) =>
    bindExecutor(cloud.worker, worker),
  );
  const jobs = new Jobs(db, paths, cloud.pool);
  const settle = async () => {
    for (let i = 0; i < 8; i++) {
      await local.tick();
      await jobs.reconcile();
    }
  };
  const accept = () =>
    cloud.worker.submit.mockImplementation((_worker, body) => {
      cloud.receipts.set(String(body.prompt_id), { submission: { engine_session_id: 'engine' } });
      return Promise.resolve();
    });
  const fail = (message: string) => {
    throw Error(message);
  };
  const one = async (key: string, extra: object = {}) =>
    (await jobs.submit({ ...context.request, ...extra }, key)).jobs[0] ?? fail('No job.');
  const read = (id: string) => jobs.get(id) ?? fail('Missing job.');
  const attempt = (id: string) => read(id).worker?.execution_id ?? fail('Missing attempt.');
  return { ...context, ...cloud, jobs, settle, accept, one, read, attempt };
}
type JobsContext = ReturnType<typeof jobsSetup>;
function jobsFixture(run: (context: JobsContext) => Promise<void>) {
  return fixture(async (context) => {
    const f = jobsSetup(context);
    try {
      await context.local.enable(true);
      await run(f);
    } finally {
      await f.jobs.close();
      await f.jobs.media.close();
      await f.pool.close();
    }
  });
}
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
    const all = catalog(f.paths, ['a', 'b', 'c', 'd']);
    const second = await f.one('four-local-loras', { target: 'local', loras: all });
    await f.settle();
    expect(f.read(second.id).state).toBe('completed');
    expect(f.runtime.prepareAdapters).toHaveBeenCalledTimes(2);
    expect(f.runtime.prepareAdapters.mock.calls[1]?.[0]).toHaveLength(4);
    expect(f.runtime.start).toHaveBeenCalledOnce();
    expect(f.local.get()?.installed_loras).toHaveLength(4);
  }));
it('keeps failed LoRA downloads retryable without submitting or replacing the image attempt', () =>
  jobsFixture(async (f) => {
    const loras = catalog(f.paths, ['a']);
    f.runtime.prepareAdapters.mockRejectedValueOnce(Error('HTTP 401: check the Civitai key'));
    const job = await f.one('retry-local-lora', { target: 'local', loras });
    await f.settle();
    const attempt = f.attempt(job.id);
    expect(f.read(job.id).state).toBe('needs_attention');
    expect(f.read(job.id).error).toContain('401');
    expect(f.runtime.start).not.toHaveBeenCalled();
    expect(f.worker.submit).not.toHaveBeenCalled();
    await f.local.recover();
    await f.settle();
    expect(f.read(job.id)).toMatchObject({
      state: 'completed',
      worker: { execution_id: attempt },
    });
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
      throw Error('lost response');
    });
    const job = await f.one('local-completed-recovery', { target: 'local' });
    await f.jobs.reconcile();
    await f.local.tick();
    await f.jobs.reconcile();
    f.crash();
    await f.settle();
    expect(f.read(job.id)).toMatchObject({ state: 'completed', worker: { executor: 'local' } });
    expect(f.worker.submit).toHaveBeenCalledOnce();
    expect(f.worker.acknowledge).toHaveBeenCalledOnce();
    expect(f.local.get()?.current_job_id).toBeUndefined();
    expect(f.runtime.start.mock.calls.some((call) => call[0] === true)).toBe(true);
  }));
it('requires an explicit retry after every interrupted local attempt and preserves its seed', () =>
  jobsFixture(async (f) => {
    const { job, attempt: first } = await interrupted(f, 'local-interrupted-replay');
    expect(f.worker.submit).toHaveBeenCalledOnce();
    expect(f.jobs.publicJob(f.read(job.id))).toMatchObject({
      state: 'needs_attention',
      recovery: { action: 'retry_local' },
    });
    f.jobs.recover(job.id);
    await f.settle();
    const retried = f.read(job.id);
    expect(retried.seed).toBe(job.seed);
    expect(retried.worker?.execution_id).not.toBe(first);
    expect(retried.worker?.local_retry_count).toBe(1);
    expect(f.worker.submit).toHaveBeenCalledTimes(2);
    expect(f.worker.submit.mock.calls.map((call) => call[1].prompt_id)).toEqual([
      first,
      retried.worker?.execution_id,
    ]);
    f.crash();
    await f.settle();
    expect(f.read(job.id).state).toBe('needs_attention');
    expect(f.worker.submit).toHaveBeenCalledTimes(2);
  }));
it.each([
  ['local_adapter_failed', 'local_preparation_failed'],
  ['local_stop_pending', 'local_stop_pending'],
])('describes %s without claiming the engine was interrupted', (code, reason) =>
  jobsFixture(async (f) => {
    f.accept();
    const job = await f.one('local-issue-' + code, { target: 'local' });
    await f.settle();
    const record = {
      ...f.local.get(),
      issue: { code, message: 'Synthetic fixture', retryable: true },
    };
    f.db
      .prepare('UPDATE pool_workers SET snapshot_json=? WHERE id=?')
      .run(JSON.stringify(record), record.id);
    const publicJob = f.jobs.publicJob({ ...f.read(job.id), state: 'needs_attention' });
    expect(publicJob.recovery).toMatchObject({ reason });
    expect(publicJob.recovery?.action).toBeUndefined();
  }),
);
it('does not replay a cancelled or deterministically failed local attempt', () =>
  jobsFixture(async (f) => {
    f.accept();
    const cancelled = await f.one('local-cancelled-replay', { target: 'local' });
    await f.settle();
    f.jobs.stopJobs([cancelled.id]);
    f.crash();
    await f.settle();
    expect(f.read(cancelled.id).state).toBe('cancelled');
    expect(f.worker.submit).toHaveBeenCalledOnce();
    f.worker.submit.mockImplementation((_worker, body) => {
      f.receipts.set(String(body.prompt_id), {
        submission: { engine_session_id: 'engine' },
        manifest: { state: 'failed', outputs: [], error: 'CUDA out of memory' },
        manifest_digest: 'failed',
      });
      return Promise.reject(Error('lost response'));
    });
    const failed = await f.one('local-oom-no-replay', { target: 'local' });
    await f.jobs.reconcile();
    await f.local.tick();
    await f.jobs.reconcile();
    f.crash();
    await f.settle();
    expect(f.read(failed.id).state).toBe('failed');
    expect(f.worker.submit).toHaveBeenCalledTimes(2);
  }));
it.each([false, true])(
  'preserves a non-user cancelled attempt and handles orphan output: %s',
  (orphan) =>
    jobsFixture(async (f) => {
      f.accept();
      const job = await f.one('unrequested-cancel-' + orphan, { target: 'local' });
      await f.settle();
      const attempt = f.attempt(job.id);
      f.receipts.set(attempt, {
        submission: { engine_session_id: 'engine' },
        manifest: { state: 'cancelled', outputs: [], error: null },
        manifest_digest: 'cancelled',
      });
      const directory = path.join(f.runtime.workspace, '.seed/spool/outputs/seed', attempt);
      if (orphan) {
        mkdirSync(directory, { recursive: true });
        writeFileSync(path.join(directory, 'output.png'), 'retained synthetic output');
      }
      f.crash();
      await f.settle();
      expect(f.jobs.publicJob(f.read(job.id))).toMatchObject({
        state: 'needs_attention',
        recovery: { action: 'retry_local' },
      });
      expect(f.worker.acknowledge).not.toHaveBeenCalled();
      expect(f.worker.submit).toHaveBeenCalledOnce();
      f.jobs.recover(job.id);
      await f.settle();
      expect(f.worker.acknowledge).not.toHaveBeenCalled();
      expect(f.worker.submit).toHaveBeenCalledTimes(orphan ? 1 : 2);
      const output = path.join(directory, 'output.png');
      const retained = existsSync(output) ? readFileSync(output, 'utf8') : undefined;
      expect(retained).toBe(orphan ? 'retained synthetic output' : undefined);
      expect(f.attempt(job.id) === attempt).toBe(orphan);
      expect(f.receipts.has(attempt)).toBe(true);
    }),
);
it('preserves an orphan output and refuses replay when its terminal receipt is missing', () =>
  jobsFixture(async (f) => {
    f.accept();
    const job = await f.one('local-orphan-output', { target: 'local' });
    await f.settle();
    const attempt = f.attempt(job.id),
      directory = path.join(f.runtime.workspace, '.seed/spool/outputs/seed', attempt);
    mkdirSync(directory, { recursive: true });
    writeFileSync(path.join(directory, 'output.png'), 'unacknowledged');
    f.crash();
    await f.settle();
    expect(f.worker.submit).toHaveBeenCalledOnce();
    expect(f.local.get()?.current_job_id).toBe(job.id);
    f.jobs.recover(job.id);
    await f.settle();
    expect(f.worker.submit).toHaveBeenCalledOnce();
    expect(f.attempt(job.id)).toBe(attempt);
    expect(f.read(job.id).state).toBe('needs_attention');
    expect(f.local.get()?.current_job_id).toBe(job.id);
    expect(readFileSync(path.join(directory, 'output.png'), 'utf8')).toBe('unacknowledged');
  }));
it('refuses explicit retry once the engine is no longer recovery-only', () =>
  jobsFixture(async (f) => {
    const { job, attempt } = await interrupted(f, 'local-retry-not-recovery-only');
    f.runtime.recovering = false;
    expect(() => f.jobs.recover(job.id)).toThrow('cannot be retried safely');
    expect(f.attempt(job.id)).toBe(attempt);
    expect(f.worker.submit).toHaveBeenCalledOnce();
  }));
it.each(['cancel', 'receipt_error'])(
  'does not replay when explicit retry preconditions change: %s',
  (mode) =>
    jobsFixture(async (f) => {
      const { job, attempt } = await interrupted(f, 'local-retry-race-' + mode);
      const receipt = deferred<WorkerReceipt>();
      f.worker.receipt.mockImplementationOnce(() =>
        mode === 'receipt_error'
          ? Promise.reject(Error('Synthetic receipt failure'))
          : receipt.promise,
      );
      f.jobs.recover(job.id);
      if (mode === 'cancel') {
        f.jobs.stopJobs([job.id]);
        receipt.resolve({ submission: { engine_session_id: 'engine' } });
      }
      await f.settle();
      expect(f.attempt(job.id)).toBe(attempt);
      expect(f.worker.submit).toHaveBeenCalledOnce();
    }),
);
it('recovers a terminal receipt found during explicit local retry without generating again', () =>
  jobsFixture(async (f) => {
    const { job, attempt } = await interrupted(f, 'local-late-terminal');
    f.receipts.set(attempt, {
      submission: { engine_session_id: 'engine' },
      manifest: { state: 'failed', outputs: [], error: 'Synthetic fixture failure' },
      manifest_digest: 'failed',
    });
    f.jobs.recover(job.id);
    await f.settle();
    expect(f.read(job.id).state).toBe('failed');
    expect(f.worker.submit).toHaveBeenCalledOnce();
    expect(f.attempt(job.id)).toBe(attempt);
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
