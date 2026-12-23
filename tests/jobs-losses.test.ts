import { writeFile } from 'node:fs/promises';
import * as media from '../server/library/media.js';
import { expect, it, vi, afterEach } from 'vitest';
import { fixture, simulation, eventually } from './jobs-fixture.js';
import { jobsFixture } from './local-fixture.js';
import { TransferIntegrityError, WorkerHttpError } from '../server/worker/transfer.js';

for (const poolFirst of [false, true]) {
  it.each([
    ['submit', Error('unexpected'), 'submit_failed'],
    ['upload', new WorkerHttpError(403), 'upload_failed'],
    ['upload', Object.assign(Error('EPERM'), { code: 'EPERM' }), 'upload_failed'],
    ['upload', Object.assign(Error('EACCES'), { code: 'EACCES' }), 'upload_failed'],
    ['receipt', new WorkerHttpError(500), 'receipt_failed'],
    ['receipt', new WorkerHttpError(502), 'engine_unavailable'],
    ['receipt', new WorkerHttpError(503), 'engine_unavailable'],
    ['receipt', new WorkerHttpError(504), 'engine_unavailable'],
    ['receipt', new WorkerHttpError(409, 'engine_unavailable'), 'engine_unavailable'],
    ['submit', new WorkerHttpError(502, 'engine_unavailable'), 'engine_unavailable'],
    ['receipt', new DOMException('silent', 'TimeoutError'), 'receipt_failed'],
  ] as const)(
    'bounds repeated %s %s on a healthy rental (pool first ' + poolFirst + ')',
    (stage, error, reason) =>
      fixture(async (f) => {
        await f.ready();
        const sim = simulation(f);
        if (stage === 'receipt') sim.hold();
        f.worker[stage].mockRejectedValue(error);
        const id = await sim.enqueue('loss-' + stage, stage === 'upload');
        for (let n = 0; n < 4; n++) {
          await sim.step(1500, poolFirst);
          for (const delay of [5000, 10000, 20000, 40000, 80000, 160000, 300000])
            await sim.step(delay, poolFirst);
          await sim.step(300000, poolFirst);
        }
        const job = f.jobs.get(id);
        if (!job) throw Error('Missing job');
        expect(f.jobs.publicJob(job)).toMatchObject({
          state: 'failed',
          attempts: 4,
          retries_left: 0,
        });
        expect(job.failure?.code).toBe(reason);
        expect(job.error).not.toMatch(/crash/i);
      }),
  );
}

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

it.each(['finish', 'keep', 'job timeout', 'worker outage'] as const)(
  'releases a rental after ten minutes of failed saving (%s)',
  (action) =>
    fixture(async (f) => {
      const [w] = await f.ready();
      if (!w) throw Error('Missing rental');
      const sim = simulation(f);
      const outage = action === 'worker outage';
      const timeout = new DOMException('offline', 'TimeoutError');
      if (outage) f.worker.prepare.mockRejectedValue(timeout);
      f.worker.download.mockRejectedValue(
        outage || action === 'job timeout' ? timeout : Error('unavailable'),
      );
      const id = await sim.enqueue('saving-failure');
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
      expect(sim.attempts()[0]?.reason).toBe(outage ? 'worker_unreachable' : 'save_timeout');
      await eventually(() => f.pool.get(w.id)?.state === 'released');
      const job = f.jobs.get(id);
      if (!job) throw Error('Missing job');
      expect(f.jobs.publicJob(job)).toMatchObject({
        state: 'queued',
        retries_left: outage ? 3 : 2,
      });
    }),
);

it.each([Error('offline'), Object.assign(Error('file'), { code: 'ENOENT', path: 'part' })])(
  'keeps the local spool through an extended save outage %s',
  (error) =>
    jobsFixture(async (f) => {
      const sim = simulation(f);
      f.worker.download.mockRejectedValueOnce(error);
      const id = await sim.enqueue('local-long-save');
      await sim.step();
      await sim.step();
      await sim.step(900000);
      expect(f.read(id).state).toBe('completed');
      expect(f.worker.submit).toHaveBeenCalledOnce();
    }),
);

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
  'checks worker health after receipt transport error %s',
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
      f.worker.prepare.mockClear().mockRejectedValue(new DOMException('offline', 'TimeoutError'));
      await sim.enqueue('receipt-offline');
      await sim.step();
      expect(f.worker.prepare).toHaveBeenCalledOnce();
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

it.each(['ENOSPC', 'EDQUOT'])('holds a rental save through local storage failure %s', (code) =>
  fixture(async (f) => {
    const [w] = await f.ready();
    if (!w) throw Error('Missing worker');
    const sim = simulation(f);
    f.worker.download.mockRejectedValueOnce(Object.assign(Error('storage'), { code }));
    const id = await sim.enqueue('save-storage');
    await sim.step();
    const job = f.jobs.get(id);
    if (!job) throw Error('Missing job');
    expect(f.jobs.publicJob(job).waiting_reason).toContain('disk is full');
    await sim.step(900000);
    expect(f.jobs.get(id)?.state).toBe('completed');
    expect(f.worker.submit).toHaveBeenCalledOnce();
    expect(f.pool.get(w.id)?.state).not.toMatch(/releas/);
  }),
);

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

it.each(['ENOENT', 'EPERM', 'EACCES', 'EBUSY', 'SQLITE_BUSY', 'EIO'])(
  'isolates a rental save error %s',
  (code) =>
    fixture(async (f) => {
      await f.ready('image', 2);
      const sim = simulation(f);
      const download = f.worker.download.getMockImplementation();
      const id = await sim.enqueue('one-broken-save');
      f.worker.download.mockImplementation(async (...args) => {
        if (args[1] === f.jobs.get(id)?.current_attempt_id)
          throw Object.assign(Error('file'), { code, path: 'fixture.part' });
        await download?.(...args);
      });
      await sim.step();
      const next = await sim.enqueue('other-rental');
      await sim.step();
      expect(f.jobs.get(next)?.state).toBe('completed');
      const job = f.jobs.get(id);
      if (!job) throw Error('Missing job');
      expect(f.jobs.publicJob(job).waiting_reason).toBeUndefined();
      await sim.step(600000);
      expect(sim.attempts()[0]?.reason).toBe('save_timeout');
      expect(f.jobs.publicJob(job).retries_left).toBe(2);
    }),
);
