import { Jobs } from '../server/jobs/jobs.js';
import { it, expect } from 'vitest';
import { fixture, gate, eventually, type JobsFixture } from './jobs-fixture.js';
import { jobsFixture } from './local-fixture.js';
import { WorkerHttpError } from '../server/worker/transfer.js';
import type { Attempt } from '../server/core/db.js';

type Row = Attempt & { ended_at: string | null };
/** Independent observations at the engine and Library boundaries. */
function simulation(
  f: Pick<JobsFixture, 'jobs' | 'pool' | 'receipts' | 'worker' | 'db' | 'advance'>,
) {
  const cancelled = new Set<string>(),
    published = new Set<string>(),
    completed = new Set<string>();
  const starts = new Map<string, number>(),
    eligible = new Map<string, number>();
  const deadlines = new Map<string, number>();
  const down = new Set<string>();
  const db = f.db;
  db.exec(`CREATE TEMP TABLE publications(job TEXT,attempt TEXT,current TEXT);
 CREATE TEMP TRIGGER publish BEFORE INSERT ON assets BEGIN
 INSERT INTO publications SELECT id,json_extract(new.metadata_json,'$.execution_id'),json_extract(snapshot_json,'$.current_attempt_id') FROM jobs WHERE id=json_extract(new.metadata_json,'$.job_id');
 END`);
  const attempts = () => db.prepare<[], Row>('SELECT * FROM job_attempts ORDER BY rowid').all();
  const count = (id: string) => attempts().filter((a) => a.job_id === id).length;
  const stopped = new Set<string>();
  const check = () => {
    const rows = attempts();
    const local = f.pool.local?.get();
    const workers = local ? [...f.pool.all(), local] : f.pool.all();
    for (const w of workers) {
      const locks = rows.filter(
        (a) => a.worker_id === w.id && !a.ended_at && !(local?.id === w.id && a.state === 'saving'),
      );
      expect(locks.length, 'locks').toBeLessThanOrEqual(1);
      expect(w.current_job_id, 'locks').toBe(locks[0]?.job_id);
      expect(
        locks.some((a) => ['lost', 'failed', 'cancelled', 'succeeded'].includes(a.state)),
        'locks',
      ).toBe(false);
    }
    for (const [id, ticks] of eligible)
      expect(ticks >= 2 && count(id) === (starts.get(id) ?? 0), 'progress').toBe(false);
    for (const list of counts()) {
      for (const [worker] of list.slice(seen.get(list) ?? 0))
        expect(f.pool.now(), 'backoff').toBeGreaterThanOrEqual(deadlines.get(worker.id) ?? 0);
      seen.set(list, list.length);
    }
    f.jobs.all().forEach((job) => {
      const history = rows.filter((a) => a.job_id === job.id);
      const runs = history.filter(
        (a) => f.receipts.has(a.id) && !f.receipts.get(a.id)?.manifest && !stopped.has(a.id),
      );
      expect(runs.length, 'double run').toBeLessThanOrEqual(1);
      expect(
        history.filter((a) => a.reason === 'engine_crashed').length,
        'retry cap',
      ).toBeLessThanOrEqual(4);
      const last = history.at(-1);
      expect([last?.state, last?.reason, job.state], 'free losses').not.toEqual([
        'lost',
        expect.stringMatching(/^worker_|^seed_restart|^engine_stopped/),
        'failed',
      ]);
      expect(cancelled.has(job.id) && job.state !== 'cancelled', 'cancel').toBe(false);
      expect(down.has(job.id) && job.state === 'failed', 'down worker').toBe(false);
      const open = history.filter((a) => !a.ended_at);
      expect(open.length, 'double run').toBeLessThanOrEqual(1);
      expect(
        open.filter(
          (a) => a.state === 'running' && a.id !== job.current_attempt_id && !cancelled.has(job.id),
        ),
        'double run',
      ).toHaveLength(0);
      for (const a of history) {
        if (
          f.receipts.get(a.id)?.manifest?.state === 'completed' &&
          job.current_attempt_id === a.id &&
          !cancelled.has(job.id) &&
          a.state !== 'saving'
        )
          completed.add(a.id);
      }
    });
    published.clear();
    for (const p of db
      .prepare<[], { attempt: string; current: string; job: string }>('SELECT * FROM publications')
      .all()) {
      expect(p.attempt, 'single publish').toBe(p.current);
      expect(published.has(p.attempt), 'single publish').toBe(false);
      expect(cancelled.has(p.job), 'single publish').toBe(false);
      published.add(p.attempt);
    }
    for (const id of completed) expect(published.has(id), 'completed output').toBe(true);
  };
  const seen = new Map<object, number>();
  const counts = () =>
    [f.worker.receipt, f.worker.submit, f.worker.cancel, f.worker.prepare, f.worker.probe].map(
      (m) => m.mock.calls,
    );
  const step = async (ms = 1500) => {
    f.advance(ms);

    const queued = f.jobs
      .all()
      .filter((j) => j.state === 'queued')
      .sort((a, b) => (a.queued_at ?? a.created_at).localeCompare(b.queued_at ?? b.created_at));
    const waiting = queued[0];
    if (
      waiting &&
      f.pool
        .all()
        .some(
          (w) =>
            w.ready &&
            !w.current_job_id &&
            !w.issue &&
            f.pool.gate.healthy(w.id) &&
            w.worker_class === 'image',
        )
    ) {
      if (!eligible.has(waiting.id)) starts.set(waiting.id, count(waiting.id));
      eligible.set(waiting.id, (eligible.get(waiting.id) ?? 0) + 1);
    }
    const probes = f.worker.probe.mock.calls.length;
    await f.jobs.reconcile();
    for (const result of f.worker.probe.mock.results.slice(probes)) {
      if (result.type !== 'return') continue;
      const probe = await result.value.catch(() => null);
      for (const a of attempts())
        if (probe?.session_id && a.engine_session_id !== probe.session_id && a.state === 'lost')
          stopped.add(a.id);
    }
    await f.pool.tick();
    check();
  };
  const cancel = (id: string) => {
    cancelled.add(id);
    f.jobs.cancel(id);
    check();
  };
  const enqueue = async (key: string) => {
    const [job] = (
      await f.jobs.submit(
        {
          workflow: 'text-to-image',
          mode: 'sfw',
          prompt: 'Simulation',
          seed: '42',
          output: { aspect: '16:9', size: 'image-768' },
        },
        'simulation-' + key,
      )
    ).jobs;
    if (!job) throw Error('Missing job');
    check();
    return job.id;
  };
  const hold = () =>
    f.worker.submit.mockImplementation((w, body) => {
      f.receipts.set(String(body.prompt_id), { submission: { engine_session_id: w.session_id } });
      return Promise.resolve();
    });
  return { step, check, cancel, enqueue, attempts, deadlines, down, hold };
}

it('replays the December 22 null session, restart and cancel while the next job progresses', () =>
  fixture(async (f) => {
    const [w] = await f.ready();
    if (!w) throw Error('Missing rental');
    const sim = simulation(f);
    sim.hold();
    const first = await sim.enqueue('poison');
    await sim.step();
    const second = await sim.enqueue('following');
    const probe = await f.worker.probe(w);
    f.worker.probe.mockResolvedValueOnce({ ...probe, session_id: null });
    await sim.step(23000);
    f.worker.probe.mockResolvedValueOnce({ ...probe, session_id: 'replacement' });
    await sim.step(26000);
    expect(sim.attempts()[0]?.reason).toBe('engine_crashed');
    sim.cancel(first);
    await sim.step();
    await sim.step();
    expect(f.jobs.get(second)?.state).toBe('running');
    expect(f.worker.cancel).not.toHaveBeenCalled();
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
    f.worker.receipt.mockRejectedValueOnce(new DOMException('offline', 'TimeoutError'));
    await sim.step();
    sim.deadlines.set(w.id, f.pool.now() + 5000);
    await sim.step(4999);
    f.worker.receipt.mockRejectedValueOnce(new DOMException('offline', 'TimeoutError'));
    await sim.step(1);
    sim.deadlines.set(w.id, f.pool.now() + 10000);
    await sim.step(9999);
    sim.down.add(id);
    await submit(w, body);
    f.worker.submit.mockImplementation(submit);
    await f.ready('image', 1, 'runpod');
    await sim.step(600000);
    await sim.step();
    await sim.step();
    expect(sim.attempts()[0]?.reason).toBe('worker_unreachable');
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
    if (
      [
        'queue_busy',
        'engine_stopping',
        'preparation_not_ready',
        'stale_session',
        'engine_unavailable',
      ].includes(code)
    ) {
      sim.deadlines.set(w.id, f.pool.now() + 5000);
      await sim.step(4999);
      await sim.step(1);
    } else if (status === 503) await sim.step();
    const transient = sim.deadlines.has(w.id);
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
