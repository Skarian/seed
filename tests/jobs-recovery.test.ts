import { appendFile, writeFile } from 'node:fs/promises';
import { WorkerHttpError } from '../server/worker/transfer.js';
import { jobsFixture } from './local-fixture.js';
import { it, expect } from 'vitest';
import { openDatabase } from '../server/core/db.js';
import {
  eventually,
  simulation,
  restoreV11,
  fixture,
  gate,
  type JobsFixture,
} from './jobs-fixture.js';
async function unknownSubmission(f: JobsFixture, request: unknown = f.request) {
  if (!f.pool.all().length) await f.ready();
  f.worker.submit.mockRejectedValueOnce(
    new DOMException('Synthetic response timeout', 'TimeoutError'),
  );
  const created = await f.one('unknown-recovery-fixture', request);
  await f.jobs.reconcile();
  const job = f.jobs.get(created!.id)!;
  expect(job).toMatchObject({ state: 'running' });
  expect(f.receipts.has(job.current_attempt_id ?? '')).toBe(false);
  expect(f.worker.submit).toHaveBeenCalledTimes(1);
  return {
    job,
    worker: f.pool.get(job.worker!.id!)!,
  };
}

it.each(['cancel', 'quit'] as const)(
  'fences the actual recovery POST when %s arrives during transport preflight',
  (action) =>
    fixture(async (f) => {
      const { job, worker } = await unknownSubmission(f),
        held = gate();
      let admitted = false;
      f.worker.submit.mockImplementation(async (_record, _body, options) => {
        await held.promise;
        options?.beforePost?.();
        admitted = true;
      });
      try {
        f.advance(5000);
        await f.jobs.tick();
        await eventually(() => f.worker.submit.mock.calls.length === 2);
        if (action === 'cancel') f.jobs.stopJobs([job.id]);
        else await f.pool.action(worker.id, 'quit');
        held.release();
        await f.jobs.reconcile();
        expect(admitted).toBe(false);
        expect(f.jobs.get(job.id)!.state).toBe('cancelled');
        expect(f.receipts.has(job.current_attempt_id ?? '')).toBe(false);
      } finally {
        held.release();
      }
    }),
);

it.each(['unreachable', 'busy', 'preparing', 'no session'] as const)(
  'keeps an unknown request reserved when a fresh probe is %s',
  (outcome) =>
    fixture(async (f) => {
      const { job, worker } = await unknownSubmission(f),
        probe = await f.worker.probe.getMockImplementation()!(worker);
      if (outcome === 'unreachable')
        f.worker.probe.mockRejectedValue(
          new DOMException('Synthetic probe timeout', 'TimeoutError'),
        );
      else
        f.worker.probe.mockResolvedValue({
          ...probe,
          ...(outcome === 'busy'
            ? { state: 'busy' as const, active_job_id: 'another-synthetic-job' }
            : outcome === 'preparing'
              ? { state: 'preparing' as const }
              : { session_id: null }),
        });
      f.advance(5000);
      await f.jobs.tick();
      await f.jobs.reconcile();
      expect(f.worker.submit).toHaveBeenCalledTimes(1);
      expect(f.jobs.get(job.id)!.state).toBe('running');
      expect(f.pool.get(worker.id)!.current_job_id).toBe(job.id);
      expect(f.jobs.isInFlight(job.id)).toBe(false);
    }),
);

it('regenerates an output with no digest', () =>
  fixture(async (f) => {
    await f.ready();
    const submit = f.worker.submit.getMockImplementation();
    f.worker.submit.mockImplementationOnce(async (...args) => {
      await submit?.(...args);
      for (const receipt of f.receipts.values()) delete receipt.manifest_digest;
    });
    const job = await f.one('missing-digest-fixture');
    await f.settle();
    expect(f.attempts(job?.id ?? '')).toBe(2);
    expect(f.jobs.get(job?.id ?? '')?.state).toBe('completed');
  }));
it('checks each output of a receipt before downloading it', () =>
  fixture(async (f) => {
    await f.ready();
    const submit = f.worker.submit.getMockImplementation()!;
    f.worker.submit.mockImplementationOnce(async (...args) => {
      await submit(...args);
      for (const { manifest } of f.receipts.values())
        if (manifest?.outputs[0]) manifest.outputs[0] = { ...manifest.outputs[0], size: 0 };
    });
    const job = await f.one('empty-output-fixture');
    await f.settle();
    expect(f.attempts(job!.id)).toBe(2);
    expect(f.jobs.get(job!.id)?.state).toBe('completed');
  }));

it('resets crash credits and clears a durable cancel without changing the seed', () =>
  fixture(async (f) => {
    await f.ready();
    const [job] = (await f.jobs.submit(f.request, 'manual-retry-fixture')).jobs;
    if (!job) throw Error('Missing job');
    f.worker.submit.mockImplementationOnce((w, body) => {
      f.receipts.set(String(body.prompt_id), { submission: { engine_session_id: w.session_id } });
      return Promise.resolve();
    });
    await f.jobs.reconcile();
    const first = f.jobs.get(job.id)?.current_attempt_id;
    f.jobs.cancel(job.id);
    const retry = f.jobs.retry(job.id);
    expect(retry).toMatchObject({ seed: job.seed, id: job.id, state: 'queued', retries_left: 3 });
    await f.settle();
    expect(f.jobs.get(job.id)?.state).toBe('completed');
    expect(f.jobs.get(job.id)?.current_attempt_id).not.toBe(first);
    expect(f.worker.submit).toHaveBeenCalledTimes(2);
  }));

it('waits at most three minutes for a null session', () =>
  fixture(async (f) => {
    const [w] = await f.ready();
    if (!w) throw Error('Missing worker');
    f.worker.probe.mockResolvedValue({
      ...(await f.worker.probe(w)),
      session_id: null,
      state: 'preparing',
    });
    f.worker.submit.mockImplementationOnce((worker, body) => {
      f.receipts.set(String(body.prompt_id), {
        submission: { engine_session_id: worker.session_id },
      });
      return Promise.resolve();
    });
    const job = await f.one('session-null-fixture');
    await f.jobs.reconcile();
    await f.jobs.reconcile();
    f.advance(179999);
    await f.jobs.reconcile();
    expect(f.jobs.get(job?.id ?? '')?.state).toBe('running');
    f.advance(1);
    await f.jobs.reconcile();
    expect(f.jobs.get(job?.id ?? '')?.state).toBe('queued');
    expect(f.pool.gate.healthy(w.id)).toBe(false);
  }));

it('migrates active, cancelled and unacknowledged attempts once on boot', () =>
  fixture((f) => {
    restoreV11(f.db);
    const db = f.db;
    const states = [
      'queued',
      'blocked',
      'uploading',
      'submitting',
      'running',
      'copying',
      'needs_attention',
      'cancel_requested',
      'completed',
      'failed',
      'cancelled',
    ];
    for (const state of states) {
      const local = state === 'running';
      const id = local ? 'local-gpu' : 'worker-' + state;
      const worker = {
        id,
        loras: [],
        execution_id: local ? 'uuid' : undefined,
        graph: {},
        submission: { route: 'image', loras: [] },
        local_retry_count: 1,
        receipt: ['completed', 'cancelled', 'failed'].includes(state)
          ? { manifest: { state: 'completed', outputs: [] }, manifest_digest: 'digest' }
          : undefined,
      };
      const job = {
        id: state,
        worker,
        request: f.request,
        state,
        seed: '42',
        outputs: [],
        submission_id: state,
        submission_index: 0,
        error: null,
        created_at: 't',
        updated_at: 't',
        recovery_blocked: true,
      };
      db.prepare('INSERT INTO jobs VALUES (?,?,?,?,?,?,?,?)').run(
        state,
        'text-to-image',
        state,
        JSON.stringify(job),
        't',
        't',
        state,
        0,
      );
      db.prepare('INSERT INTO pool_workers VALUES (?,?)').run(
        id,
        JSON.stringify({ id, current_job_id: state, interrupted: true, state: 'recovering' }),
      );
      if (local)
        db.prepare('INSERT INTO job_attempts VALUES (?,?,?,?,?)').run(
          'uuid',
          state,
          id,
          'active',
          '{}',
        );
    }
    for (let boot = 0; boot < 2; boot++) {
      const upgraded = openDatabase(f.paths.data);
      try {
        expect(
          upgraded.prepare('SELECT count(*) n FROM job_attempts WHERE ended_at IS NULL').get(),
        ).toEqual({ n: 9 });
        expect(
          upgraded.prepare("SELECT count(*) n FROM job_attempts WHERE state='saving'").get(),
        ).toEqual({ n: 4 });
        expect(upgraded.prepare('SELECT id FROM job_cancel_intents').all()).toEqual([
          { id: 'cancel_requested' },
        ]);
        expect(
          upgraded
            .prepare(
              "SELECT count(*) n FROM pool_workers WHERE json_extract(snapshot_json,'$.current_job_id') IS NOT NULL",
            )
            .get(),
        ).toEqual({ n: 0 });
        expect(f.jobs.get('running')?.current_attempt_id).toBe('uuid');
        expect(f.jobs.get('cancel_requested')).toMatchObject({
          state: 'cancelled',
          current_attempt_id: 'cancel_requested',
        });
        expect(f.jobs.get('blocked')?.state).toBe('queued');
        expect(f.jobs.get('copying')).not.toHaveProperty('recovery_blocked');
        expect(upgraded.pragma('foreign_key_check')).toEqual([]);
      } finally {
        upgraded.close();
      }
    }
    return Promise.resolve();
  }));

it('never adopts a returning lost attempt and cancels it if still running', () =>
  fixture(async (f) => {
    const [w] = await f.ready();
    if (!w) throw Error('Missing worker');
    f.worker.submit.mockImplementationOnce((worker, body) => {
      f.receipts.set(String(body.prompt_id), {
        submission: { engine_session_id: worker.session_id },
      });
      return Promise.resolve();
    });
    const job = await f.one('worker-returns-running');
    await f.jobs.reconcile();
    const attempt = f.jobs.get(job?.id ?? '')?.current_attempt_id;
    f.worker.receipt.mockRejectedValueOnce(new DOMException('offline', 'TimeoutError'));
    await f.jobs.reconcile();
    f.advance(600000);
    await f.jobs.reconcile();
    expect(f.jobs.get(job?.id ?? '')?.state).toBe('queued');
    await f.pool.tick();
    expect(f.worker.cancel.mock.calls[0]?.[1]).toBe(attempt);
    await f.pool.tick();
    await f.settle();
    expect(f.worker.acknowledge.mock.calls[0]?.[1]).toBe(attempt);
    expect(f.jobs.get(job?.id ?? '')?.state).toBe('completed');
    expect(f.worker.download).toHaveBeenCalledOnce();
  }));
it('polls again on the next tick after a healthy cancelling reply', () =>
  fixture(async (f) => {
    const { job } = await unknownSubmission(f);
    f.worker.cancel.mockResolvedValueOnce('cancelling').mockResolvedValueOnce('previous_session');
    f.advance(5000);
    f.jobs.cancel(job.id);
    await f.jobs.reconcile();
    expect(f.worker.cancel).toHaveBeenCalledOnce();
    f.advance(1500);
    await f.jobs.reconcile();
    expect(f.worker.cancel).toHaveBeenCalledTimes(2);
    expect(f.pool.assigned(job.id)).toBeNull();
  }));
it('charges a changed rental session across Seed restart', () =>
  fixture(async (f) => {
    const [w] = await f.ready();
    if (!w) throw Error('Missing rental');
    const sim = simulation(f);
    sim.hold();
    await sim.enqueue('rental-restart');
    await sim.step();
    f.worker.probe.mockResolvedValue({ ...(await f.worker.probe(w)), session_id: 'changed' });
    await f.restart(async (jobs) => {
      await jobs.reconcile();
      sim.check();
      expect(sim.attempts()[0]?.reason).toBe('engine_crashed');
    });
  }));

it('releases a finishing rental even when pending work remains after ten minutes offline', () =>
  fixture(async (f) => {
    const [w] = await f.ready();
    if (!w) throw Error('Missing rental');
    const sim = simulation(f);
    sim.hold();
    await sim.enqueue('finish-first');
    await sim.step();
    await sim.enqueue('finish-next');
    await f.pool.action(w.id, 'finish');
    await f.pool.tick();
    f.worker.prepare.mockRejectedValue(new DOMException('offline', 'TimeoutError'));
    await f.pool.tick();
    await sim.step(0);
    expect(f.pool.gate.status(w.id)?.since).toBe(f.pool.now());
    await sim.step(600000);
    await eventually(() => f.pool.get(w.id)?.state === 'released');
    sim.check();
  }));
it('recovers an idle live local engine after the gate deadline', () =>
  jobsFixture(async (f) => {
    const sim = simulation(f);
    await sim.enqueue('local-ready');
    await sim.step();
    await sim.step();
    const w = f.local.get();
    if (!w) throw Error('Missing local');
    expect(f.runtime.alive).toBe(true);
    f.local.gate.defer(w.id, false);
    const id = await sim.enqueue('local-recovered');
    await sim.step(4999);
    await sim.step(1);
    await sim.step();
    expect(f.jobs.get(id)?.state).toBe('completed');
  }));

it('keeps a down worker from failing jobs and releases a finishing rental', () =>
  fixture(async (f) => {
    const [w] = await f.ready();
    if (!w) throw Error('Missing worker');
    const sim = simulation(f);
    f.pool.gate.startFailed(w.id, true);
    const id = await sim.enqueue('down-worker');
    sim.down.add(id);
    await sim.step();
    await sim.step();
    expect(f.jobs.get(id)?.state).toBe('queued');
    await f.pool.action(w.id, 'finish');
    await eventually(() => f.pool.get(w.id)?.state === 'released');
    sim.check();
  }));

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

it.each([true, false])(
  'times rental saves by advancing resume offset (advancing %s)',
  (advancing) =>
    fixture(async (f) => {
      await f.ready();
      const sim = simulation(f);
      for (let i = 0; i < 5; i++)
        f.worker.download.mockImplementationOnce(async (_w, _id, _output, target) => {
          const write = advancing ? appendFile : writeFile;
          await write(target + '.part', 'chunk');
          throw new DOMException('idle', 'TimeoutError');
        });
      const id = await sim.enqueue('slow-download');
      await sim.step();
      for (let i = 0; i < (advancing ? 5 : 2); i++) await sim.step(300000);
      expect(f.worker.submit).toHaveBeenCalledOnce();
      expect(f.worker.download).toHaveBeenCalledTimes(advancing ? 6 : 2);
      expect(sim.attempts()[0]?.reason).toBe(advancing ? null : 'save_timeout');
      expect(f.jobs.get(id)?.outputs).toHaveLength(advancing ? 1 : 0);
    }),
);
