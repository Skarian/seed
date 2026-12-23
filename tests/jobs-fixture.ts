import { vi, expect } from 'vitest';
import { isVideoWorkflow } from '../shared/workflows.js';
import type { Attempt } from '../server/core/db.js';
import type { Mock } from 'vitest';
import type { Static, TSchema } from 'typebox';
import { Value } from 'typebox/value';
import { rmSync } from 'node:fs';
import { Jobs } from '../server/jobs/jobs.js';
import { openDatabase } from '../server/core/db.js';
import { resolvePaths } from '../server/core/storage.js';
import { fakePool, tempStudio } from './fake-pool.js';
import type { GenerationRequest } from '../shared/contracts/generation.js';
export type JobsFixture = ReturnType<typeof fakePool> & {
  jobs: Jobs;
  db: ReturnType<typeof openDatabase>;
  paths: ReturnType<typeof resolvePaths>;
  request: GenerationRequest;
  settle: () => Promise<void>;
  one: (key: string, request?: unknown) => Promise<Submitted | undefined>;
  video: Record<string, unknown>;
  attempts: (id: string) => number;
  restart: (check: (restarted: Jobs) => Promise<void>) => Promise<void>;
};
type Submitted = Awaited<ReturnType<Jobs['submit']>>['jobs'][number];
export async function fixture(run: (f: JobsFixture) => Promise<void>) {
  const { root, paths } = tempStudio('pool-jobs-');
  const db = openDatabase(paths.data),
    fake = fakePool(db, paths),
    jobs = new Jobs(db, paths, fake.pool);
  const request: GenerationRequest = {
    workflow: 'text-to-image',
    prompt: 'A forest',
    mode: 'sfw',
    output: { aspect: '16:9', size: 'image-768' },
    seed: '42',
    count: 1,
  };
  const settle = async () => {
    for (let i = 0; i < 8; i++) {
      await jobs.reconcile();
      await new Promise((resolve) => setTimeout(resolve, 2));
    }
  };
  const one = async (key: string, body: unknown = request) =>
    (await jobs.submit(body, key)).jobs[0];
  const video = {
    ...request,
    workflow: 'text-to-video',
    output: { aspect: '16:9', size: '768p', duration_seconds: 5 },
    audio: { output: 'generated' },
  };
  const attempts = (id: string) =>
    db
      .prepare<[string], { n: number }>('SELECT COUNT(*) AS n FROM job_attempts WHERE job_id=?')
      .get(id)?.n ?? 0;
  const restart = async (check: (restarted: Jobs) => Promise<void>) => {
    await jobs.close();
    const restarted = new Jobs(db, paths, fake.pool);
    try {
      await check(restarted);
    } finally {
      await restarted.close();
      await restarted.media.close();
    }
  };
  try {
    await run({ ...fake, jobs, db, paths, request, settle, one, video, attempts, restart });
  } finally {
    await jobs.close();
    await fake.pool.close();
    await jobs.media.close();
    db.close();
    rmSync(root, { recursive: true, force: true });
  }
}
/** `value` unchanged when it matches `schema` exactly; nothing is converted or removed first. */
export function checked<T extends TSchema>(schema: T, value: unknown): Static<T> {
  if (!Value.Check(schema, value))
    throw Error('Unexpected shape: ' + JSON.stringify([...Value.Errors(schema, value)]));
  return value;
}
export async function eventually(check: () => boolean) {
  for (let i = 0; i < 200; i++) {
    if (check()) return;
    await new Promise((resolve) => setTimeout(resolve, 2));
  }
  throw Error('Fixture operation did not settle.');
}
export function gate() {
  let release!: () => void;
  const promise = new Promise<void>((resolve) => (release = resolve));
  return { promise, release };
}
export function hold(mock: Mock<(...args: never[]) => Promise<unknown>>) {
  const held = gate(),
    original = mock.getMockImplementation()!;
  mock.mockImplementation(async (...args) => {
    await held.promise;
    const result: unknown = await original(...args);
    return result;
  });
  return held;
}
export function addLora(f: JobsFixture, availability: 'all' | 'spicy') {
  f.jobs.loras.applySources(
    'synthetic-style-' + availability,
    [
      {
        name: 'style.safetensors',
        route: 'image',
        source: {
          provider: 'civitai',
          model_id: 5,
          version_id: 10,
          file_id: 20,
          url: 'https://civitai.com/api/download/models/10',
          sha256: 'a'.repeat(64),
          size_bytes: 1000,
        },
      },
    ],
    {
      name: 'Synthetic style',
      description: 'Synthetic test adapter',
      default_scale: 1,
      trigger_words: [],
      availability,
      enabled: true,
    },
  );
  return f.jobs.loras.all()[0]!;
}

/** Undo the attempt schema on an empty synthetic database to exercise boot upgrades. */
export function restoreV11(db: JobsFixture['db']) {
  db.exec(`DELETE FROM schema_migrations WHERE version=12;
  DROP TABLE worker_health;
 DROP INDEX jobs_state;
 DROP TABLE job_attempts;
 CREATE TABLE job_attempts(id TEXT PRIMARY KEY,job_id TEXT NOT NULL REFERENCES jobs(id),worker_id TEXT NOT NULL REFERENCES pool_workers(id),state TEXT NOT NULL,snapshot_json TEXT NOT NULL);
 CREATE UNIQUE INDEX one_worker_attempt ON job_attempts(worker_id) WHERE state='active';
 CREATE UNIQUE INDEX one_job_attempt ON job_attempts(job_id) WHERE state='active';
`);
}
type Row = Attempt & { ended_at: string | null };
/** Independent observations at the engine and Library boundaries. */
export function simulation(
  f: Pick<JobsFixture, 'jobs' | 'pool' | 'receipts' | 'worker' | 'db' | 'advance'> & {
    status?: { mock: { calls: unknown[] } };
  },
) {
  const invalid = new Set<string>(),
    cancelled = new Set<string>(),
    published = new Set<string>(),
    completed = new Set<string>();
  const starts = new Map<string, number>(),
    eligible = new Map<string, number>();
  const calls = (id: string) =>
    [
      f.worker.receipt,
      f.worker.submit,
      f.worker.cancel,
      f.worker.prepare,
      f.worker.probe,
      f.worker.upload,
      f.worker.download,
      f.worker.acknowledge,
    ].reduce((n, m) => n + m.mock.calls.filter(([w]) => w.id === id).length, 0) +
    (id === f.pool.local?.get()?.id ? (f.status?.mock.calls.length ?? 0) : 0);
  const deadlines = new Map<
    string,
    { until: number; calls: number; due: number | null | undefined; expected: number }
  >();
  const checkBackoff = () => {
    for (const [id, d] of deadlines) {
      expect(d.due, 'backoff').toBe(d.expected);
      if (f.pool.now() < d.until) expect(calls(id), 'backoff').toBe(d.calls);
    }
  };
  for (const workerGate of [f.pool.gate, f.pool.local?.gate]) {
    if (!workerGate) continue;
    const defer = workerGate.defer.bind(workerGate);
    vi.spyOn(workerGate, 'defer').mockImplementation((id, offline) => {
      checkBackoff();
      const delay = Math.min(300000, 5000 * 2 ** (workerGate.status(id)?.failures ?? 0));
      defer(id, offline);
      deadlines.set(id, {
        until: f.pool.now() + delay,
        calls: calls(id),
        due: workerGate.status(id)?.due,
        expected: workerGate.now() + delay,
      });
    });
  }
  const down = new Set<string>(),
    reset = new Map<string, number>();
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
    checkBackoff();
    f.jobs.all().forEach((job) => {
      const history = rows.filter((a) => a.job_id === job.id);
      const runs = history.filter(
        (a) => f.receipts.has(a.id) && !f.receipts.get(a.id)?.manifest && !stopped.has(a.id),
      );
      expect(runs.length, 'double run').toBeLessThanOrEqual(1);
      expect(
        history
          .slice(reset.get(job.id) ?? 0)
          .filter(
            (a) =>
              a.state === 'lost' &&
              ![
                'worker_unreachable',
                'worker_down',
                'worker_gone',
                'user_stopped',
                'seed_restart',
              ].includes(a.reason ?? ''),
          ).length,
        'retry cap',
      ).toBeLessThanOrEqual(4);
      const last = history.at(-1);
      expect([last?.state, last?.reason, job.state], 'free losses').not.toEqual([
        'lost',
        expect.stringMatching(/^worker_|^seed_restart|^user_stopped/),
        'failed',
      ]);
      expect(cancelled.has(job.id) && job.state !== 'cancelled', 'cancel').toBe(false);
      expect(down.has(job.id) && job.state === 'failed', 'down worker').toBe(false);
      const open = history.filter((a) => !a.ended_at);
      expect(open.length, 'double run').toBeLessThanOrEqual(1);
      expect(
        open.filter(
          (a) =>
            a.state === 'running' &&
            a.id !== job.current_attempt_id &&
            !cancelled.has(job.id) &&
            job.state !== 'queued',
        ),
        'double run',
      ).toHaveLength(0);
      for (const a of history) {
        if (
          f.receipts.get(a.id)?.manifest?.state === 'completed' &&
          job.current_attempt_id === a.id &&
          !cancelled.has(job.id) &&
          a.state !== 'saving' &&
          !invalid.has(a.id)
        )
          completed.add(a.id);
      }
    });
    published.clear();
    for (const p of db
      .prepare<[], { attempt: string; current: string; job: string }>('SELECT * FROM publications')
      .all()) {
      expect(invalid.has(p.attempt), 'corrupt output').toBe(false);
      expect(p.attempt, 'single publish').toBe(p.current);
      expect(published.has(p.attempt), 'single publish').toBe(false);
      expect(cancelled.has(p.job), 'single publish').toBe(false);
      published.add(p.attempt);
    }
    for (const id of completed) expect(published.has(id), 'completed output').toBe(true);
  };
  const step = async (ms = 1500, poolFirst = false) => {
    checkBackoff();
    f.advance(ms);

    const queued = f.jobs
      .all()
      .filter((j) => j.state === 'queued')
      .sort((a, b) => (a.queued_at ?? a.created_at).localeCompare(b.queued_at ?? b.created_at));
    const rows = attempts().filter((a) => !a.ended_at);
    const free = queued.filter((j) => !rows.some((a) => a.job_id === j.id));
    const local = f.pool.local,
      pc = local?.get();
    const next = new Set<string>();
    if (!rows.some((a) => a.reason === 'storage')) {
      f.pool.all().forEach((w) => {
        if (
          !w.ready ||
          w.current_job_id ||
          w.issue ||
          !f.pool.gate.healthy(w.id) ||
          w.state !== 'ready'
        )
          return;
        const job = free.find(
          (j) =>
            !next.has(j.id) &&
            j.request.target !== 'local' &&
            w.worker_class === (isVideoWorkflow(j.request.workflow) ? 'video' : 'image'),
        );
        if (job) next.add(job.id);
      });
      if (
        pc?.enabled &&
        !pc.paused &&
        !pc.issue &&
        !pc.current_job_id &&
        local?.gate.healthy(pc.id)
      ) {
        const job = free.find(
          (j) => !next.has(j.id) && j.request.target !== 'cloud' && local.supports(j.request),
        );
        if (job) next.add(job.id);
      }
    }
    eligible.forEach((_, id) => {
      if (!next.has(id)) eligible.delete(id);
    });
    for (const id of next) {
      if (!eligible.has(id)) starts.set(id, count(id));
      eligible.set(id, (eligible.get(id) ?? 0) + 1);
    }
    const probes = f.worker.probe.mock.calls.length;
    await f.pool.local?.tick();
    const ticks = [() => f.jobs.reconcile(), () => f.pool.tick()];
    for (const tick of poolFirst ? ticks.reverse() : ticks) await tick();
    await Promise.all(
      f.worker.probe.mock.results.slice(probes).map(async (result) => {
        if (result.type !== 'return') return;
        const probe = await result.value.catch(() => null);
        for (const a of attempts())
          if (probe?.session_id && a.engine_session_id !== probe.session_id && a.state === 'lost')
            stopped.add(a.id);
      }),
    );
    check();
  };
  const cancel = (id: string) => {
    cancelled.add(id);
    f.jobs.cancel(id);
    check();
  };
  const retry = (id: string) => {
    const job = f.jobs.retry(id);
    cancelled.delete(id);
    reset.set(id, count(id));
    check();
    return job;
  };
  const enqueue = async (key: string, upload = false) => {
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
    if (upload) {
      const queued = f.jobs.get(job.id);
      if (!queued) throw Error('Missing job');
      queued.prepared = [
        {
          id: 'source',
          asset_id: 'fixture',
          kind: 'image',
          role: 'source',
          file: 'fixture',
          filename: 'fixture.png',
          sha256: 'a'.repeat(64),
        },
      ];
      f.jobs.save(queued);
    }
    check();
    return job.id;
  };
  const holdSubmission = () =>
    f.worker.submit.mockImplementation((w, body) => {
      f.receipts.set(String(body.prompt_id), { submission: { engine_session_id: w.session_id } });
      return Promise.resolve();
    });
  return { step, check, cancel, retry, enqueue, attempts, down, invalid, hold: holdSubmission };
}
