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
