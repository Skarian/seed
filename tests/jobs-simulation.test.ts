import { createHash } from 'node:crypto';
import { writeFile } from 'node:fs/promises';
import { Jobs } from '../server/jobs/jobs.js';
import { it, expect } from 'vitest';
import { fixture, gate, eventually, simulation } from './jobs-fixture.js';
import { jobsFixture, workerStatus, capabilities } from './local-fixture.js';
import { WorkerHttpError } from '../server/worker/transfer.js';
it('replays December 22 on This PC with the old attempt still open at cancel', () =>
  jobsFixture(async (f) => {
    const sim = simulation(f);
    f.accept();
    const first = await sim.enqueue('poison');
    await sim.step();
    await sim.step();
    const second = await sim.enqueue('following');
    const probe = {
      state: 'ready',
      session_id: null,
      workspace_id: 'workspace',
      worker_instance_id: 'local',
    } as const;
    f.worker.probe.mockResolvedValueOnce(probe);
    await sim.step(23000);
    f.advance(26000);
    f.json.mockResolvedValue({ ...capabilities, engine_session_id: 'replacement' });
    f.status.mockResolvedValue(workerStatus({ engine_session_id: 'replacement' }));
    await f.local.tick();
    f.worker.probe.mockResolvedValue({ ...probe, session_id: 'replacement' });
    expect(sim.attempts()[0]?.ended_at).toBeNull();
    f.worker.cancel.mockResolvedValue('previous_session');
    sim.cancel(first);
    await sim.step();
    await sim.step();
    expect(f.jobs.get(second)?.state).toBe('running');
    expect(f.worker.cancel.mock.calls.length).toBeLessThanOrEqual(1);
  }));

it('caps poison jobs at four crashes, even with healthy workers', () =>
  fixture(async (f) => {
    const [w] = await f.ready('image', 2);
    if (!w) throw Error('Missing worker');
    const sim = simulation(f);
    sim.hold();
    f.worker.probe.mockResolvedValue({ ...(await f.worker.probe(w)), session_id: 'new' });
    const id = await sim.enqueue('retry-limit');
    await sim.enqueue('concurrent');
    for (let n = 0; n < 11; n++) await sim.step();
    expect(f.jobs.get(id)?.failure?.code).toBe('engine_crashed');
    expect(f.attempts(id)).toBe(4);
  }));

it('replays a ten-minute rental outage, healthy fallback and late manifest', () =>
  fixture(async (f) => {
    const [w] = await f.ready();
    if (!w) throw Error('Missing worker');
    const sim = simulation(f);
    const submit = f.worker.submit.getMockImplementation();
    sim.hold();
    const id = await sim.enqueue('rental-lost');
    await sim.step();
    const body = f.worker.submit.mock.calls[0]?.[1];
    if (!body || !submit) throw Error('Missing body');
    f.worker.prepare.mockRejectedValueOnce(new DOMException('offline', 'TimeoutError'));
    await f.pool.tick();
    await sim.step(0);

    await sim.step(4999);
    f.worker.receipt.mockRejectedValueOnce(new DOMException('offline', 'TimeoutError'));
    await sim.step(1);

    await sim.step(9999);
    sim.down.add(id);
    await submit(w, body);
    f.worker.submit.mockImplementation(submit);
    await f.ready('image', 1, 'runpod');
    await sim.step(600000);
    await sim.step();
    await sim.step();
    expect(sim.attempts()[0]?.reason).toBe('worker_unreachable');
    const recovered = f.jobs.get(id);
    if (!recovered) throw Error('Missing job');
    expect(f.jobs.publicJob(recovered).retries_left).toBe(3);
    expect(f.jobs.get(id)?.state).toBe('completed');
    expect(f.worker.acknowledge.mock.calls.map((c) => c[1])).toContain(body.prompt_id);
  }));

it.each([
  'queue_busy',
  'engine_stopping',
  'preparation_not_ready',
  'stale_session',
  'engine_unavailable',
  'digest_mismatch',
  'invalid_request',
  'input_conflict',
  'input_retired',
  'unknown_attempt',
  'previous_session',
  'terminal_error',
  'adapters_unavailable',
])('classifies %s at submit', (code) =>
  fixture(async (f) => {
    const [w] = await f.ready();
    if (!w) throw Error('Missing worker');
    const sim = simulation(f);
    const status = code === 'terminal_error' ? 503 : code === 'adapters_unavailable' ? 422 : 409;
    f.worker.submit.mockRejectedValueOnce(new WorkerHttpError(status, code));
    const id = await sim.enqueue(code);
    await sim.step();
    const transient = [
      'queue_busy',
      'engine_stopping',
      'preparation_not_ready',
      'stale_session',
      'engine_unavailable',
    ].includes(code);
    if (transient) {
      await sim.step(4999);
      await sim.step(1);
    } else if (status === 503) await sim.step();

    expect(f.worker.submit).toHaveBeenCalledTimes(transient ? 2 : 1);
    expect(f.worker.submit.mock.calls.at(-1)?.[1]).toEqual(f.worker.submit.mock.calls[0]?.[1]);
    expect(f.jobs.get(id)?.state).toBe(
      transient ? 'completed' : status === 503 ? 'queued' : 'failed',
    );
    expect(sim.attempts()[0]?.reason).toBe(
      transient
        ? null
        : status === 503
          ? 'engine_crashed'
          : status === 422
            ? 'rejected'
            : 'unknown',
    );
  }),
);

it.each(['submit', 'download'] as const)('cancels while %s is in flight', (stage) =>
  fixture(async (f) => {
    await f.ready();
    const sim = simulation(f),
      held = gate();
    const submit = f.worker.submit.getMockImplementation();
    if (stage === 'submit')
      f.worker.submit.mockImplementationOnce(async (...args) => {
        await held.promise;
        await submit?.(...args);
      });
    else f.worker.download.mockImplementationOnce(() => held.promise);
    const id = await sim.enqueue('race-' + stage);
    try {
      await f.jobs.tick();
      await eventually(() => f.worker[stage].mock.calls.length === 1);
      sim.cancel(id);
      expect(f.worker.cancel).not.toHaveBeenCalled();
    } finally {
      held.release();
    }
    await f.jobs.reconcile();
    await sim.step();
    expect(f.jobs.get(id)?.outputs).toEqual([]);
  }),
);

it('replays a Seed deploy during a local video without spending a retry', () =>
  jobsFixture(async (f) => {
    f.accept();
    const job = await f.one('deploy-video-fixture', {
      target: 'local',
      workflow: 'text-to-video',
      audio: { output: 'generated' },
      output: { size: '480p', aspect: '16:9', duration_seconds: 5 },
    });
    const sim = simulation(f);
    await f.jobs.reconcile();
    sim.check();
    await f.local.tick();
    sim.check();
    await f.jobs.reconcile();
    sim.check();
    f.crash();
    sim.check();
    await f.jobs.close();
    const restarted = new Jobs(f.db, f.paths, f.pool);
    try {
      await f.local.tick();
      await restarted.reconcile();
      sim.check();
      expect(f.db.prepare('SELECT reason FROM job_attempts WHERE job_id=?').get(job.id)).toEqual({
        reason: 'seed_restart',
      });
      const saved = restarted.get(job.id);
      if (!saved) throw Error('Missing video');
      expect(restarted.publicJob(saved)).toMatchObject({ state: 'queued', retries_left: 3 });
    } finally {
      await restarted.close();
      await restarted.media.close();
    }
  }));

it('does not dispatch twice while an engine still owns its attempt', () =>
  fixture(async (f) => {
    await f.ready('image', 2);
    const sim = simulation(f);
    sim.hold();
    const id = await sim.enqueue('double-run');
    await sim.step();
    await sim.step();
    await sim.step();
    expect(f.attempts(id)).toBe(1);
  }));

it('starts an eligible job by the second tick and publishes once', () =>
  fixture(async (f) => {
    await f.ready();
    const sim = simulation(f);
    const id = await sim.enqueue('progress');
    await sim.step();
    await sim.step();
    expect(f.jobs.get(id)?.state).toBe('completed');
  }));

it.each(['previous_session', 'unknown', 'already_finished', 'cancelled'] as const)(
  'settles a %s cancel without another call',
  (result) =>
    fixture(async (f) => {
      await f.ready();
      const sim = simulation(f);
      sim.hold();
      f.worker.cancel.mockResolvedValue(result);
      const id = await sim.enqueue('cancel-' + result);
      await sim.step();
      sim.cancel(id);
      await sim.step();
      await sim.step();
      expect(f.worker.cancel).toHaveBeenCalledOnce();
      expect(f.pool.assigned(id)).toBeNull();
    }),
);

it('fails a deterministic local submit once without stopping the engine', () =>
  jobsFixture(async (f) => {
    const sim = simulation(f);
    f.worker.submit.mockRejectedValue(new WorkerHttpError(400, 'invalid_request'));
    const id = await sim.enqueue('plain-submit');
    await sim.step();
    await sim.step();
    expect(f.jobs.get(id)?.failure?.code).toBe('unknown');
    expect(f.runtime.stop).not.toHaveBeenCalled();
    await sim.step(600001);
    expect(sim.attempts()).toHaveLength(1);
  }));

it('regenerates checksum-valid undecodable output behind the next job', () =>
  fixture(async (f) => {
    await f.ready();
    const sim = simulation(f);
    const bytes = Buffer.from('invalid png');
    const output = {
      id: '0',
      path: '0.png',
      size: bytes.length,
      sha256: createHash('sha256').update(bytes).digest('hex'),
      mime_type: 'image/png',
    };
    f.worker.submit.mockImplementationOnce((_w, body) => {
      const id = String(body.prompt_id);
      sim.invalid.add(id);
      f.receipts.set(id, {
        submission: {},
        manifest: { state: 'completed', outputs: [output] },
        manifest_digest: 'fixture',
      });
      return Promise.resolve();
    });
    f.worker.download.mockImplementationOnce((_w, _id, _out, file) => writeFile(file, bytes));
    const id = await sim.enqueue('broken-png');
    const next = await sim.enqueue('after-corrupt');
    await sim.step();
    expect(sim.attempts()[0]?.reason).toBe('output_invalid');
    expect(f.pool.assigned(id)).toBeNull();
    await sim.step();
    expect(f.jobs.get(next)?.state).toBe('completed');
    await sim.step();
    expect(f.jobs.get(id)?.state).toBe('completed');
  }));

it.each([true, false])('bounds cancel behind a live gateway (null session %s)', (nullSession) =>
  fixture(async (f) => {
    const [w] = await f.ready();
    if (!w) throw Error('Missing rental');
    const sim = simulation(f);
    sim.hold();
    const id = await sim.enqueue('gateway');
    await sim.step();
    if (nullSession)
      f.worker.probe.mockResolvedValue({ ...(await f.worker.probe(w)), session_id: null });
    f.worker.cancel.mockRejectedValue(new WorkerHttpError(502, 'engine_unavailable'));
    sim.cancel(id);
    await sim.step();
    await sim.step(nullSession ? 180000 : 600000);
    expect(f.pool.assigned(id)).toBeNull();
  }),
);

it('polls a healthy cancellation on normal ticks', () =>
  fixture(async (f) => {
    await f.ready();
    const sim = simulation(f);
    sim.hold();
    for (let i = 0; i < 4; i++) f.worker.cancel.mockResolvedValueOnce('cancelling');
    const id = await sim.enqueue('poll-cancel');
    await sim.step();
    sim.cancel(id);
    for (let i = 0; i < 5; i++) await sim.step();
    expect(f.pool.assigned(id)).toBeNull();
  }));

it('explains a Retry waiting for the old attempt even with a spare GPU', () =>
  fixture(async (f) => {
    await f.ready('image', 2);
    const sim = simulation(f);
    sim.hold();
    const id = await sim.enqueue('retry-cancel');
    await sim.step();
    f.worker.cancel.mockResolvedValueOnce('cancelling');
    sim.cancel(id);
    expect(sim.retry(id).waiting_reason).toMatch(/cancel/i);
    await f.jobs.reconcile();
    expect(f.attempts(id)).toBe(1);
    await sim.step();
    await sim.step();
    expect(f.attempts(id)).toBe(2);
    expect(f.jobs.get(id)?.waiting_reason).toBeUndefined();
  }));

it('pauses dispatch while disk is full and retries saving the same manifest', () =>
  fixture(async (f) => {
    await f.ready('image', 2);
    const sim = simulation(f);
    f.worker.download.mockRejectedValueOnce(Object.assign(Error('disk full'), { code: 'ENOSPC' }));
    const id = await sim.enqueue('full-disk');
    await sim.step();
    const next = await sim.enqueue('disk-wait');
    await sim.step(4999);
    expect(f.jobs.get(next)?.waiting_reason).toMatch(/disk is full/);
    expect(f.worker.download).toHaveBeenCalledOnce();
    await sim.step(1);
    await sim.step();
    expect(f.attempts(id)).toBe(1);
    expect(f.jobs.get(next)?.state).toBe('completed');
  }));

it('runs image and video rentals alongside This PC', () =>
  jobsFixture(async (f) => {
    await f.ready('image');
    await f.ready('video');
    const sim = simulation(f);
    sim.hold();
    await f.one('sim-rental-video', {
      workflow: 'text-to-video',
      target: 'cloud',
      audio: { output: 'generated' },
      output: { size: '768p', aspect: '16:9', duration_seconds: 5 },
    });
    await sim.enqueue('rental-img');
    await f.one('sim-local-image-1', { target: 'local' });
    await sim.step();
    await sim.step();
    expect(new Set(sim.attempts().map((a) => a.worker_id)).size).toBe(3);
    expect(f.worker.submit).toHaveBeenCalledTimes(3);
  }));

it.each(['upload', 'submit', 'receipt', 'probe', 'cancel', 'download', 'acknowledge'] as const)(
  'survives an engine crash at %s',
  (stage) =>
    fixture(async (f) => {
      await f.ready();
      const sim = simulation(f);
      const saved = stage === 'download' || stage === 'acknowledge';
      if (!saved) sim.hold();
      f.worker[stage].mockRejectedValueOnce(new WorkerHttpError(503, 'terminal_error'));
      const id = await sim.enqueue('crash-' + stage, stage === 'upload');
      await sim.step();
      if (stage === 'cancel') sim.cancel(id);
      await sim.step();
      await sim.step(3500);
      expect(f.worker[stage]).toHaveBeenCalled();
      expect(saved ? f.jobs.get(id)?.state : sim.attempts()[0]?.reason).toBe(
        saved ? 'completed' : 'engine_crashed',
      );
    }),
);

it.each(['upload', 'download'] as const)('backs off %s after connection loss', (stage) =>
  fixture(async (f) => {
    await f.ready();
    const sim = simulation(f);
    f.worker[stage].mockRejectedValueOnce(new DOMException('offline', 'TimeoutError'));
    const id = await sim.enqueue('backoff-' + stage, stage === 'upload');
    await sim.step();
    await sim.step(4999);
    expect(f.worker[stage]).toHaveBeenCalledOnce();
    await sim.step(1);
    expect(f.jobs.get(id)?.state).toBe('completed');
  }),
);

it('gates local status checks during a submit backoff', () =>
  jobsFixture(async (f) => {
    const sim = simulation(f);
    f.worker.submit.mockRejectedValueOnce(new WorkerHttpError(409, 'queue_busy'));
    const id = await sim.enqueue('local-backoff');
    await sim.step();
    await sim.step();
    await sim.step(4999);
    expect(f.status).toHaveBeenCalledOnce();
    await sim.step(1);
    expect(f.jobs.get(id)?.state).toBe('completed');
  }));
