import { writeFile } from 'node:fs/promises';
import * as media from '../server/library/media.js';
import { expect, it, vi, afterEach } from 'vitest';
import { fixture, simulation, eventually } from './jobs-fixture.js';
import { jobsFixture } from './local-fixture.js';
import { TransferIntegrityError, WorkerHttpError } from '../server/worker/transfer.js';

it.each(['submit', 'receipt', 'upload', 'EPERM', 'EACCES'] as const)(
  'bounds repeated %s failures while the rental stays healthy',
  (stage) =>
    fixture(async (f) => {
      const [w] = await f.ready();
      if (!w) throw Error('Missing rental');
      const sim = simulation(f);
      const upload = !['submit', 'receipt'].includes(stage);
      if (stage === 'receipt') {
        sim.hold();
        f.worker.receipt.mockRejectedValue(new WorkerHttpError(500));
      } else if (stage === 'submit') f.worker.submit.mockRejectedValue(Error('unexpected'));
      else
        f.worker.upload.mockRejectedValue(
          stage === 'upload'
            ? new WorkerHttpError(403)
            : Object.assign(Error('denied'), { code: stage }),
        );
      const id = await sim.enqueue('loss-' + stage, upload);
      for (let n = 0; n < 4; n++) {
        await sim.step();
        expect(f.pool.gate.status(w.id)?.since ?? null).toBeNull();
        await sim.step(600000);
        await sim.step(300000);
      }
      const job = f.jobs.get(id);
      if (!job) throw Error('Missing job');
      expect(f.jobs.publicJob(job)).toMatchObject({
        state: 'failed',
        attempts: 4,
        retries_left: 0,
      });
      expect(job.failure?.code).toBe(
        stage === 'receipt'
          ? 'receipt_failed'
          : stage === 'submit'
            ? 'submit_failed'
            : stage === 'upload'
              ? 'upload_failed'
              : 'storage',
      );
      expect(job.error).not.toMatch(/crash/i);
    }),
);

it.each([Error('unexpected'), new DOMException('slow', 'TimeoutError')])(
  'does not kill a local engine on one receipt error %s',
  (error) =>
    jobsFixture(async (f) => {
      const sim = simulation(f);
      sim.hold();
      const id = await sim.enqueue('local-slow');
      await sim.step();
      await sim.step();
      f.worker.receipt.mockRejectedValueOnce(error);
      await sim.step();
      await sim.step(5000);
      expect(f.runtime.stop).not.toHaveBeenCalled();
      expect(f.read(id).state).toBe('running');
      expect(f.jobs.publicJob(f.read(id)).retries_left).toBe(3);
    }),
);

it('counts a Seed stop after repeated local receipt failures without blaming an engine crash', () =>
  jobsFixture(async (f) => {
    const sim = simulation(f);
    sim.hold();
    const id = await sim.enqueue('local-persistent');
    await sim.step();
    await sim.step();
    f.worker.receipt.mockRejectedValue(Error('broken receipt'));
    await sim.step();
    await sim.step(600000);
    expect(sim.attempts()[0]?.reason).toBe('seed_stopped');
    expect(f.runtime.stop).toHaveBeenCalledOnce();
    expect(f.jobs.publicJob(f.read(id)).retries_left).toBe(2);
  }));

it.each(['finish', 'keep'] as const)(
  'charges and releases a rental after ten minutes of failed saving (%s)',
  (action) =>
    fixture(async (f) => {
      const [w] = await f.ready();
      if (!w) throw Error('Missing rental');
      const sim = simulation(f);
      f.worker.download.mockRejectedValue(Error('unavailable'));
      const id = await sim.enqueue('saving-' + action);
      await sim.step();
      if (action === 'finish') {
        await f.pool.action(w.id, 'finish');
        f.pool.gate.defer(w.id, true);
        await f.pool.tick();
      }
      f.advance(600000);
      await f.pool.tick();
      expect(f.pool.get(w.id)?.state).not.toMatch(/releas/);
      await sim.step();
      expect(sim.attempts()[0]?.reason).toBe('save_timeout');
      await eventually(() => f.pool.get(w.id)?.state === 'released');
      const job = f.jobs.get(id);
      if (!job) throw Error('Missing job');
      expect(f.jobs.publicJob(job)).toMatchObject({ state: 'queued', retries_left: 2 });
    }),
);

it('keeps the local spool through an extended save outage', () =>
  jobsFixture(async (f) => {
    const sim = simulation(f);
    f.worker.download.mockRejectedValueOnce(Error('offline'));
    const id = await sim.enqueue('local-long-save');
    await sim.step();
    await sim.step();
    await sim.step(900000);
    expect(f.read(id).state).toBe('completed');
    expect(f.worker.submit).toHaveBeenCalledOnce();
  }));

it.each(['download', 'receipt'] as const)('regenerates missing output at %s', (stage) =>
  fixture(async (f) => {
    await f.ready();
    const sim = simulation(f);
    const id = await sim.enqueue('gone-' + stage);
    f.worker.download.mockRejectedValueOnce(
      stage === 'download'
        ? new WorkerHttpError(404)
        : Object.assign(Error('full'), { code: 'ENOSPC' }),
    );

    await sim.step();
    if (stage === 'receipt') {
      f.db
        .prepare(
          "UPDATE jobs SET snapshot_json=json_remove(snapshot_json,'$.worker.receipt') WHERE id=?",
        )
        .run(id);
      f.worker.receipt.mockResolvedValueOnce(null);
      await sim.step(5000);
    }
    expect(sim.attempts()[0]?.reason).toBe('output_missing');
    await sim.step();
    expect(f.jobs.get(id)?.state).toBe('completed');
    expect(f.attempts(id)).toBe(2);
  }),
);

it.each(['cancelled', 'new session'] as const)(
  'blocks dispatch past cleanup expiry until %s',
  (outcome) =>
    fixture(async (f) => {
      const [w] = await f.ready();
      if (!w) throw Error('Missing rental');
      const sim = simulation(f);
      sim.hold();
      const probe = await f.worker.probe(w);
      const id = await sim.enqueue('old-running');
      await sim.step();
      f.worker.cancel.mockResolvedValue('cancelling');
      f.worker.receipt.mockRejectedValueOnce(new DOMException('offline', 'TimeoutError'));
      sim.cancel(id);
      await sim.step();
      await sim.step(600000);
      const next = await sim.enqueue('next-after-cleanup');
      await sim.step(600000);
      f.worker.cancel.mockRejectedValueOnce(Error('lost reply'));
      await sim.step(600000);
      await sim.step();
      expect(f.pool.gate.healthy(w.id)).toBe(false);
      expect(f.attempts(next)).toBe(0);
      if (outcome === 'cancelled') f.worker.cancel.mockResolvedValue('cancelled');
      else f.worker.probe.mockResolvedValue({ ...probe, session_id: 'new' });
      await sim.step(300000);
      await sim.step();
      expect(f.attempts(next)).toBe(1);
    }),
);

afterEach(() => {
  vi.restoreAllMocks();
});
it.each([true, false])('re-downloads a checksum mismatch only once (repaired %s)', (repaired) =>
  jobsFixture(async (f) => {
    await f.ready();
    const sim = simulation(f);
    const corrupt: NonNullable<ReturnType<typeof f.worker.download.getMockImplementation>> = (
      _w,
      id,
      _output,
      file,
    ) => {
      if (!repaired) sim.invalid.add(id);
      return writeFile(file, 'wrong bytes');
    };
    f.worker.download.mockImplementationOnce(corrupt);
    if (!repaired) f.worker.download.mockImplementationOnce(corrupt);
    const { id } = await f.one('output-checksum-test', { target: 'cloud' });
    await sim.step();
    await sim.step(5000);
    expect(f.read(id).state).toBe(repaired ? 'completed' : 'queued');
    expect(f.worker.download).toHaveBeenCalledTimes(2);
    expect(f.pool.assigned(id)).toBeNull();
    expect(f.worker.submit).toHaveBeenCalledOnce();
  }),
);

it('releases a rental after ffprobe rejects a checksum-valid video', () =>
  jobsFixture(async (f) => {
    await f.ready('video');
    const sim = simulation(f);
    const submit = f.worker.submit.getMockImplementation();
    f.worker.submit.mockImplementationOnce(async (...args) => {
      await submit?.(...args);
      const id = String(args[1].prompt_id);
      sim.invalid.add(id);
      const output = f.receipts.get(id)?.manifest?.outputs[0];
      if (output) output.mime_type = 'video/mp4';
    });
    vi.spyOn(media, 'probe').mockRejectedValueOnce(
      Object.assign(Error('invalid data'), { code: 1, killed: false, signal: null }),
    );
    const { id } = await f.one('reject-bad-video', {
      target: 'cloud',
      workflow: 'text-to-video',
      audio: { output: 'generated' },
      output: { size: '768p', aspect: '16:9', duration_seconds: 5 },
    });
    await sim.step();
    expect(f.read(id)).toMatchObject({ state: 'queued', outputs: [] });
    expect(f.pool.assigned(id)).toBeNull();
  }));

it('caps mixed losses together and restores the budget on Retry', () =>
  fixture(async (f) => {
    await f.ready();
    const sim = simulation(f);
    const id = await sim.enqueue('mixed-losses');
    const submit = f.worker.submit.getMockImplementation();
    f.worker.submit.mockRejectedValueOnce(Error('unexpected'));
    await sim.step();
    await sim.step(600000);
    f.worker.submit.mockImplementationOnce(async (...args) => {
      await submit?.(...args);
      const receipt = f.receipts.get(String(args[1].prompt_id));
      if (receipt) delete receipt.manifest_digest;
    });
    await sim.step();
    f.worker.submit.mockImplementationOnce((_w, body) => {
      f.receipts.set(String(body.prompt_id), {
        submission: {},
        manifest: { state: 'cancelled', outputs: [] },
        manifest_digest: 'x',
      });
      return Promise.resolve();
    });
    await sim.step();
    f.worker.submit.mockImplementationOnce(async (...args) => {
      await submit?.(...args);
      sim.invalid.add(String(args[1].prompt_id));
    });
    f.worker.download.mockRejectedValueOnce(new WorkerHttpError(404));
    await sim.step();
    expect(sim.attempts().map((a) => a.reason)).toEqual([
      'submit_failed',
      'output_missing',
      'engine_stopped',
      'output_missing',
    ]);
    expect(f.jobs.get(id)).toMatchObject({ state: 'failed', failure: { code: 'output_missing' } });
    expect(sim.retry(id).retries_left).toBe(3);
    await sim.step();
    expect(f.jobs.get(id)?.state).toBe('completed');
  }));

it('regenerates after receipt integrity fails before saving', () =>
  fixture(async (f) => {
    await f.ready();
    const sim = simulation(f);
    f.worker.receipt.mockRejectedValueOnce(new TransferIntegrityError('invalid manifest'));
    const id = await sim.enqueue('bad-manifest');
    await sim.step();
    expect(sim.attempts()[0]?.reason).toBe('output_invalid');
    await sim.step();
    expect(f.jobs.get(id)?.state).toBe('completed');
    expect(f.attempts(id)).toBe(2);
  }));

it.each([true, false])('does not charge a twelve-minute outage (pool first %s)', (poolFirst) =>
  fixture(async (f) => {
    await f.ready();
    const sim = simulation(f);
    sim.hold();
    const id = await sim.enqueue('timer-race');
    await sim.step();
    const timeout = new DOMException('unreachable', 'TimeoutError');
    f.worker.prepare.mockRejectedValue(timeout);
    f.worker.receipt.mockRejectedValue(timeout);
    for (let i = 0; i <= 720; i += 5) await sim.step(5000, poolFirst);
    expect(sim.attempts()[0]?.reason).toBe('worker_unreachable');
    const job = f.jobs.get(id);
    if (!job) throw Error('Missing job');
    expect(f.jobs.publicJob(job).retries_left).toBe(3);
  }),
);

it.each([502, 503, 504, 'engine_unavailable', 'ECONNREFUSED', 'ECONNRESET', 'ETIMEDOUT'] as const)(
  'records transport outage from receipt %s',
  (code) =>
    fixture(async (f) => {
      const [w] = await f.ready();
      if (!w) throw Error('Missing worker');
      const sim = simulation(f);
      sim.hold();
      f.worker.receipt.mockRejectedValueOnce(
        typeof code === 'number'
          ? new WorkerHttpError(code)
          : code === 'engine_unavailable'
            ? new WorkerHttpError(409, code)
            : Error('fetch failed', { cause: Object.assign(Error(), { code }) }),
      );
      await sim.enqueue('receipt-offline');
      await sim.step();
      expect(f.pool.gate.status(w.id)?.since).toBe(f.pool.now());
    }),
);

it.each([false, true])('keeps a local run on one missed status (persistent %s)', (persistent) =>
  jobsFixture(async (f) => {
    const sim = simulation(f);
    sim.hold();
    const id = await sim.enqueue('missed-status');
    await sim.step();
    await sim.step();
    if (persistent) f.status.mockResolvedValue(null);
    else f.status.mockResolvedValueOnce(null);
    await sim.step();
    expect(f.runtime.stop).not.toHaveBeenCalled();
    await sim.step(persistent ? 600000 : 5000);
    expect(f.runtime.stop).toHaveBeenCalledTimes(persistent ? 1 : 0);
    expect(f.read(id).state).toBe(persistent ? 'queued' : 'running');
    expect(f.jobs.publicJob(f.read(id)).retries_left).toBe(3);
  }),
);

it.each(['ENOSPC', 'EPERM', 'EBUSY', 'SQLITE_BUSY', 'EIO'])(
  'holds a rental save through local storage failure %s',
  (code) =>
    fixture(async (f) => {
      const [w] = await f.ready();
      if (!w) throw Error('Missing worker');
      const sim = simulation(f);
      f.worker.download.mockRejectedValueOnce(Object.assign(Error('storage'), { code }));
      const id = await sim.enqueue('save-storage');
      await sim.step();
      const job = f.jobs.get(id);
      if (!job) throw Error('Missing job');
      expect(f.jobs.publicJob(job).waiting_reason).toMatch(/disk|storage/i);
      await sim.step(900000);
      expect(f.jobs.get(id)?.state).toBe('completed');
      expect(f.worker.submit).toHaveBeenCalledOnce();
      expect(f.pool.get(w.id)?.state).not.toMatch(/releas/);
    }),
);

it('releases a rental without charge on a save outage', () =>
  fixture(async (f) => {
    const [w] = await f.ready();
    if (!w) throw Error('Missing worker');
    const sim = simulation(f);
    f.worker.download.mockRejectedValue(new DOMException('offline', 'TimeoutError'));
    const id = await sim.enqueue('save-offline');
    await sim.step();
    await sim.step(600000);
    expect(sim.attempts()[0]?.reason).toBe('worker_unreachable');
    await eventually(() => f.pool.get(w.id)?.state === 'released');
    const job = f.jobs.get(id);
    if (!job) throw Error('Missing job');
    expect(f.jobs.publicJob(job).retries_left).toBe(3);
  }));

it('labels local submit failure with the operation that failed', () =>
  jobsFixture(async (f) => {
    const sim = simulation(f);
    f.worker.submit.mockRejectedValue(Error('submit'));
    const id = await sim.enqueue('local-submit');
    await sim.step();
    await sim.step();
    await sim.step(600000);
    expect(sim.attempts()[0]?.reason).toBe('submit_failed');
    expect(f.jobs.publicJob(f.read(id)).retries_left).toBe(2);
  }));
