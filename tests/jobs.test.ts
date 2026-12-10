import { it, expect } from 'vitest';
import { existsSync } from 'node:fs';
import path from 'node:path';
import { addLora, eventually, fixture, gate, hold } from './jobs-fixture.js';
import { JobStore } from '../server/jobs/store.js';
it('accepts requests without workers or generation-price approval and waits without acquiring resources', () =>
  fixture(async (f) => {
    const job = await f.one('waiting-request-fixture');
    await f.settle();
    expect(f.jobs.get(job!.id)!.state).toBe('queued');
    expect(f.worker.submit).not.toHaveBeenCalled();
    expect(f.providers.vast.create).not.toHaveBeenCalled();
    expect(f.providers.runpod.create).not.toHaveBeenCalled();
  }));
it('saves validated output locally and idempotently deduplicates user submissions', () =>
  fixture(async (f) => {
    await f.ready();
    const first = await f.jobs.submit(f.request, 'dedup-request-fixture');
    await f.settle();
    const completed = f.jobs.get(first.jobs[0]!.id)!;
    expect(completed.state).toBe('completed');
    expect(completed.outputs).toHaveLength(1);
    expect(f.jobs.media.get(completed.outputs[0]!)).toBeTruthy();
    expect(f.worker.acknowledge).toHaveBeenCalledTimes(1);
    expect((await f.jobs.submit(f.request, 'dedup-request-fixture')).submission_id).toBe(
      first.submission_id,
    );
    await f.settle();
    expect(f.worker.submit).toHaveBeenCalledTimes(1);
    await expect(
      f.jobs.submit({ ...f.request, prompt: 'Other' }, 'dedup-request-fixture'),
    ).rejects.toThrow('different settings');
  }));
it('fans quantity four across available compatible workers with stable distinct seeds', () =>
  fixture(async (f) => {
    await f.ready('image', 4);
    const batch = await f.jobs.submit({ ...f.request, count: 4 }, 'fanout-request-fixture');
    await f.jobs.reconcile(true);
    await f.settle();
    expect(batch.jobs.map((job) => job.seed)).toEqual(['42', '43', '44', '45']);
    expect(f.worker.submit).toHaveBeenCalledTimes(4);
    expect(new Set(f.worker.submit.mock.calls.map(([worker]) => worker.id)).size).toBe(4);
    expect(f.jobs.all().every((job) => job.state === 'completed')).toBe(true);
  }));
it('never assigns image work to a video worker and runs quantities sequentially on one image worker', () =>
  fixture(async (f) => {
    await f.ready('video');
    await f.jobs.submit({ ...f.request, count: 3 }, 'class-request-fixture');
    await f.jobs.reconcile();
    expect(f.worker.submit).not.toHaveBeenCalled();
    await f.ready('image');
    await f.settle();
    expect(f.worker.submit).toHaveBeenCalledTimes(3);
    expect(f.worker.submit.mock.calls.every(([worker]) => worker.worker_class === 'image')).toBe(
      true,
    );
    expect(new Set(f.worker.submit.mock.calls.map(([worker]) => worker.id)).size).toBe(1);
  }));
it('keeps an ambiguous submission on its worker without blind replay or blocking other workers', () =>
  fixture(async (f) => {
    await f.ready('image', 2);
    const original = f.worker.submit.getMockImplementation()!;
    let first = true;
    f.worker.submit.mockImplementation((...args) => {
      if (!first) return original(...args);
      first = false;
      return Promise.reject(Error('response lost'));
    });
    const batch = await f.jobs.submit({ ...f.request, count: 2 }, 'ambiguous-request-fixture');
    await f.settle();
    expect(f.worker.submit).toHaveBeenCalledTimes(2);
    expect(f.jobs.get(batch.jobs[1]!.id)!.state).toBe('completed');
    expect(f.jobs.get(batch.jobs[0]!.id)!.state).not.toBe('completed');
  }));
it('retries local saving without generating a second output', () =>
  fixture(async (f) => {
    await f.ready();
    f.worker.download.mockRejectedValueOnce(Object.assign(Error('disk full'), { code: 'ENOSPC' }));
    const job = await f.one('save-retry-fixture');
    await f.settle();
    expect(f.jobs.get(job!.id)!.recovery_blocked).toBe(true);
    expect(f.worker.acknowledge).not.toHaveBeenCalled();
    f.jobs.retrySave(job!.id);
    await f.settle();
    expect(f.jobs.get(job!.id)!.state).toBe('completed');
    expect(f.worker.submit).toHaveBeenCalledTimes(1);
    expect(f.worker.acknowledge).toHaveBeenCalledTimes(1);
  }));
it('cancels unsent work without contacting the worker or changing other requests', () =>
  fixture(async (f) => {
    const first = await f.jobs.submit(f.request, 'cancel-first-fixture'),
      second = await f.jobs.submit(f.request, 'cancel-second-fixture');
    f.jobs.stopJobs([first.jobs[0]!.id]);
    expect(f.jobs.get(first.jobs[0]!.id)!.state).toBe('cancelled');
    expect(f.jobs.get(second.jobs[0]!.id)!.state).toBe('queued');
    expect(f.worker.cancel).not.toHaveBeenCalled();
  }));
it('rejects hidden adapters at admission and waits for the exact installed LoRA revision', () =>
  fixture(async (f) => {
    const entry = addLora(f, 'spicy'),
      request = { ...f.request, loras: [{ id: entry.id, revision: entry.revision, scale: 1 }] };
    await expect(f.jobs.submit(request, 'private-rejected-fixture')).rejects.toThrow('unavailable');
    f.jobs.loras.setAvailability(entry.id, 'all');
    await f.ready();
    const job = await f.one('installed-adapter-fixture', request);
    await f.settle();
    expect(f.jobs.get(job!.id)!.state).toBe('completed');
    expect(f.worker.upload).not.toHaveBeenCalled();
  }));
it('recovers an accepted submission after restart using its durable receipt without another POST', () =>
  fixture(async (f) => {
    await f.ready();
    const submit = f.worker.submit.getMockImplementation()!;
    f.worker.submit.mockImplementationOnce(async (...args) => {
      await submit(...args);
      throw Error('response lost after worker accepted');
    });
    const job = await f.one('restart-receipt-fixture');
    await f.jobs.reconcile();
    expect(f.jobs.get(job!.id)!.submission_pending).toBe(true);
    await f.restart(async (restarted) => {
      for (let i = 0; i < 4; i++) await restarted.reconcile();
      expect(restarted.get(job!.id)!.state).toBe('completed');
      expect(f.worker.submit).toHaveBeenCalledTimes(1);
      expect(f.worker.acknowledge).toHaveBeenCalledTimes(1);
    });
  }));
it('cancels only its running request and acknowledges the terminal receipt before reusing the worker', () =>
  fixture(async (f) => {
    await f.ready();
    f.worker.submit.mockImplementation((_worker, body) => {
      f.receipts.set(String(body.prompt_id), { submission: { graph_digest: 'fixture' } });
      return Promise.resolve();
    });
    const job = await f.one('running-cancel-fixture');
    await f.jobs.reconcile();
    expect(f.jobs.get(job!.id)!.state).toBe('running');
    f.jobs.stopJobs([job!.id]);
    await f.settle();
    expect(f.jobs.get(job!.id)!.state).toBe('cancelled');
    expect(f.worker.cancel).toHaveBeenCalledTimes(1);
    expect(f.worker.acknowledge).toHaveBeenCalledTimes(1);
    expect(f.pool.all()[0]!.current_job_id).toBeUndefined();
  }));
it('executes image and video work concurrently in separate worker classes', () =>
  fixture(async (f) => {
    await f.ready('image');
    await f.ready('video');
    const submit = f.worker.submit.getMockImplementation()!;
    f.worker.submit.mockImplementation(async (worker, body) => {
      if (worker.worker_class === 'video')
        f.receipts.set(String(body.prompt_id), { submission: { graph_digest: 'video-fixture' } });
      else await submit(worker, body);
    });
    await f.jobs.submit(f.request, 'parallel-image-fixture');
    await f.jobs.submit(f.video, 'parallel-video-fixture');
    await f.jobs.reconcile(true);
    await f.settle();
    expect(new Set(f.worker.submit.mock.calls.map(([worker]) => worker.worker_class))).toEqual(
      new Set(['image', 'video']),
    );
    expect(f.jobs.all().find((job) => job.request.workflow === 'text-to-image')!.state).toBe(
      'completed',
    );
    expect(f.jobs.all().find((job) => job.request.workflow === 'text-to-video')!.state).toBe(
      'running',
    );
  }));

it('recovers a durable claim when the process stopped before the job snapshot recorded its worker', () =>
  fixture(async (f) => {
    await f.ready('image', 2);
    const job = await f.one('claim-crash-fixture');
    const claimed = f.pool.claim(job!.id, 'image', [], job!.created_at)!;
    expect(f.jobs.get(job!.id)!.worker!.id).toBeUndefined();
    await f.settle();
    expect(f.jobs.get(job!.id)!.state).toBe('completed');
    expect(f.worker.submit).toHaveBeenCalledTimes(1);
    expect(f.worker.submit.mock.calls[0]![0].id).toBe(claimed.id);
    expect(f.attempts(job!.id)).toBe(1);
  }));
it('Finish jobs retains its rental until local saving and worker acknowledgement both finish', () =>
  fixture(async (f) => {
    await f.ready();
    const download = gate(),
      ack = gate(),
      save = f.worker.download.getMockImplementation()!;
    f.worker.download.mockImplementation(async (...args) => {
      await download.promise;
      return save(...args);
    });
    f.worker.acknowledge.mockImplementation(async () => {
      await ack.promise;
    });
    const job = await f.one('finish-save-ack-fixture');
    const worker = f.pool.all()[0]!;
    try {
      await f.jobs.reconcile(true);
      await eventually(() => f.worker.download.mock.calls.length === 1);
      await f.pool.action(worker.id, 'finish');
      await f.pool.tick();
      expect(f.jobs.get(job!.id)!.state).toBe('copying');
      expect(f.providers.vast.destroy).not.toHaveBeenCalled();
      download.release();
      await eventually(() => f.worker.acknowledge.mock.calls.length === 1);
      await f.pool.tick();
      expect(f.jobs.get(job!.id)!.state).toBe('completed');
      expect(f.pool.get(worker.id)!.current_job_id).toBe(job!.id);
      expect(f.providers.vast.destroy).not.toHaveBeenCalled();
      ack.release();
      await f.settle();
      await f.pool.tick();
      await eventually(() => f.pool.get(worker.id)!.state === 'released');
      expect(f.jobs.get(job!.id)!.outputs).toHaveLength(1);
      expect(f.providers.vast.destroy).toHaveBeenCalledTimes(1);
    } finally {
      download.release();
      ack.release();
    }
  }));
it('Quit now during submission releases immediately and a late response cannot revive the request', () =>
  fixture(async (f) => {
    await f.ready();
    const held = hold(f.worker.submit);
    const job = await f.one('quit-late-submit-fixture');
    const worker = f.pool.all()[0]!;
    try {
      await f.jobs.reconcile(true);
      await eventually(() => f.worker.submit.mock.calls.length === 1);
      await f.pool.action(worker.id, 'quit');
      await eventually(() => f.pool.get(worker.id)!.state === 'released');
      expect(f.jobs.get(job!.id)!.state).toBe('cancelled');
      held.release();
      await f.settle();
      expect(f.jobs.get(job!.id)).toMatchObject({
        state: 'cancelled',
        outputs: [],
        worker: { quit_now: true },
      });
      expect(f.worker.download).not.toHaveBeenCalled();
      expect(f.worker.acknowledge).not.toHaveBeenCalled();
      expect(f.worker.submit).toHaveBeenCalledTimes(1);
    } finally {
      held.release();
    }
  }));
it('Quit now during saving preserves cancellation when a late download arrives', () =>
  fixture(async (f) => {
    await f.ready();
    const held = hold(f.worker.download);
    const job = await f.one('quit-late-save-fixture');
    const worker = f.pool.all()[0]!;
    try {
      await f.jobs.reconcile(true);
      await eventually(() => f.worker.download.mock.calls.length === 1);
      await f.pool.action(worker.id, 'quit');
      await eventually(() => f.pool.get(worker.id)!.state === 'released');
      held.release();
      await f.settle();
      expect(f.jobs.get(job!.id)).toMatchObject({
        state: 'cancelled',
        outputs: [],
        worker: { quit_now: true },
      });
      expect(f.jobs.media.get(job!.id + '-0')).toBeNull();
      expect(f.worker.acknowledge).not.toHaveBeenCalled();
    } finally {
      held.release();
    }
  }));

it('accepted cancellation during saving never publishes the late output', () =>
  fixture(async (f) => {
    await f.ready();
    const held = hold(f.worker.download);
    const job = await f.one('cancel-late-save-fixture');
    try {
      await f.jobs.reconcile(true);
      await eventually(() => f.worker.download.mock.calls.length === 1);
      expect(f.jobs.cancel(job!.id).state).toBe('cancel_requested');
      held.release();
      await f.settle();
      expect(f.jobs.get(job!.id)).toMatchObject({ state: 'cancelled', outputs: [] });
      expect(f.jobs.media.get(job!.id + '-0')).toBeNull();
      expect(existsSync(path.join(f.paths.data, 'media/outputs', job!.id + '-0.png'))).toBe(false);
      expect(f.worker.acknowledge).toHaveBeenCalledTimes(1);
      expect(f.pool.all()[0]!.current_job_id).toBeUndefined();
    } finally {
      held.release();
    }
  }));

it('cancellation wins when the worker already completed but its receipt arrives late', () =>
  fixture(async (f) => {
    await f.ready();
    const held = gate(),
      receipt = f.worker.receipt.getMockImplementation()!;
    f.worker.receipt.mockImplementation(async (...args) => {
      const result = await receipt(...args);
      await held.promise;
      return result;
    });
    const job = await f.one('cancel-late-receipt-fixture');
    try {
      await f.jobs.reconcile(true);
      await eventually(() => f.worker.receipt.mock.calls.length === 1);
      f.jobs.cancel(job!.id);
      held.release();
      await f.settle();
      expect(f.jobs.get(job!.id)).toMatchObject({ state: 'cancelled', outputs: [] });
      expect(f.worker.download).not.toHaveBeenCalled();
      expect(f.worker.acknowledge).toHaveBeenCalledTimes(1);
    } finally {
      held.release();
    }
  }));

it('cancellation releases a save-blocked request without requiring Retry saving', () =>
  fixture(async (f) => {
    await f.ready();
    f.worker.download.mockRejectedValueOnce(Object.assign(Error('disk full'), { code: 'ENOSPC' }));
    const job = await f.one('cancel-blocked-save-fixture');
    await f.settle();
    expect(f.jobs.get(job!.id)!.recovery_blocked).toBe(true);
    f.jobs.cancel(job!.id);
    await f.settle();
    expect(f.jobs.get(job!.id)).toMatchObject({
      state: 'cancelled',
      outputs: [],
      recovery_blocked: false,
    });
    expect(f.worker.download).toHaveBeenCalledTimes(1);
    expect(f.worker.acknowledge).toHaveBeenCalledTimes(1);
    expect(f.pool.all()[0]!.current_job_id).toBeUndefined();
  }));

it('retains accepted cancellation across restart when terminal acknowledgement was lost', () =>
  fixture(async (f) => {
    await f.ready();
    const held = hold(f.worker.download);
    f.worker.acknowledge.mockRejectedValue(Error('acknowledgement response lost'));
    const job = await f.one('cancel-ack-restart-fixture');
    try {
      await f.jobs.reconcile(true);
      await eventually(() => f.worker.download.mock.calls.length === 1);
      f.jobs.cancel(job!.id);
      held.release();
      await f.settle();
      await f.restart(async (restarted) => {
        expect(f.jobs.get(job!.id)).toMatchObject({ state: 'cancelled', outputs: [] });
        f.worker.acknowledge.mockResolvedValue(undefined);
        await restarted.reconcile();
        expect(restarted.get(job!.id)).toMatchObject({
          state: 'cancelled',
          outputs: [],
          worker: { acknowledged: true },
        });
        expect(f.worker.submit).toHaveBeenCalledTimes(1);
        expect(f.worker.download).toHaveBeenCalledTimes(1);
        expect(f.pool.all()[0]!.current_job_id).toBeUndefined();
      });
    } finally {
      held.release();
    }
  }));
it('reports a failed task for a damaged job without rejecting, and never overwrites it', () =>
  fixture(async (f) => {
    const job = (await f.one('damaged-task-fixture'))!;
    f.db.prepare('UPDATE jobs SET snapshot_json=\'{"id":1}\' WHERE id=?').run(job.id);
    const store = new JobStore(f.db, f.pool);
    expect(store.get(job.id)).toBeNull();
    expect(() => store.open(job.id)).toThrow('This saved job is damaged and cannot be opened.');
    await expect(store.track(job.id, () => Promise.reject(Error('lost')))).resolves.toBeUndefined();
    expect(() => store.save(job)).toThrow('This saved job is damaged and cannot be changed.');
    expect(f.db.prepare('SELECT snapshot_json FROM jobs WHERE id=?').get(job.id)).toEqual({
      snapshot_json: '{"id":1}',
    });
  }));
it('keeps a completed receipt that lacks its digest, so its output can be saved again', () =>
  fixture(async (f) => {
    await f.ready();
    const submit = f.worker.submit.getMockImplementation()!;
    f.worker.submit.mockImplementationOnce(async (...args) => {
      await submit(...args);
      for (const receipt of f.receipts.values()) delete receipt.manifest_digest;
    });
    const job = await f.one('missing-digest-fixture');
    await f.settle();
    expect(f.jobs.get(job!.id)).toMatchObject({
      recovery_blocked: true,
      worker: { receipt: { manifest: { state: 'completed' } } },
    });
    expect(f.worker.download).not.toHaveBeenCalled();
  }));
it('checks each output of a receipt before downloading it', () =>
  fixture(async (f) => {
    await f.ready();
    const submit = f.worker.submit.getMockImplementation()!;
    f.worker.submit.mockImplementationOnce(async (...args) => {
      await submit(...args);
      for (const { manifest } of f.receipts.values())
        if (manifest?.outputs[0]) manifest.outputs[0].size = 0;
    });
    const job = await f.one('empty-output-fixture');
    await f.settle();
    expect(f.jobs.get(job!.id)).toMatchObject({ recovery_blocked: true, outputs: [] });
    expect(f.worker.download).not.toHaveBeenCalled();
  }));
