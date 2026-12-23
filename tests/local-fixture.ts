import { Jobs } from '../server/jobs/jobs.js';
import { bindExecutor } from '../server/pool/executors.js';
import { vi } from 'vitest';
import { rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { openDatabase } from '../server/core/db.js';
import { type StudioPaths } from '../server/core/storage.js';
import { LocalWorker } from '../server/local/worker.js';
import type { StopOutcome } from '../server/local/runtime.js';
import type { AdapterInventory } from '../server/local/adapters.js';
import { WorkerConnection, type WorkerStatus } from '../server/worker/connection.js';
import type { GenerationRequest } from '../shared/contracts/generation.js';
import type { LocalInstallation } from '../server/local/installation.js';
import { fakePool, tempStudio } from './fake-pool.js';
import { Loras } from '../server/loras/loras.js';

/** A synthetic Civitai catalog entry whose revision and file hash repeat `letter`. */
export const loraEntry = (id: string, route: string, letter: string) => ({
  id,
  name: `LoRA ${id}`,
  revision: letter.repeat(64),
  route,
  format: 'lora',
  compatibility: 'untested',
  source: {
    provider: 'civitai',
    model_id: 1,
    version_id: 2,
    file_id: 3,
    url: 'https://civitai.com/api/download/models/2',
    sha256: letter.repeat(64),
    size_bytes: 100,
  },
});
/** Writes a synthetic image LoRA catalog and returns a selection of every entry. */
export function catalog(paths: StudioPaths, letters: string[]) {
  const entries = letters.map((letter) => loraEntry(letter, 'image', letter));
  writeFileSync(path.join(paths.config, 'loras.json'), JSON.stringify(entries));
  return new Loras(paths)
    .manifestSources('image')
    .map((item) => ({ id: item.id, revision: item.revision, scale: 0.8 }));
}
/** A ready engine status with `fields` overriding the defaults. */
export const workerStatus = (fields: Partial<WorkerStatus> = {}): WorkerStatus => ({
  terminal_error: null,
  worker_class: 'all',
  runtime_revision: 'seed-engine-v3',
  installed_loras: [],
  protocol_version: 3,
  worker_instance_id: 'local',
  workspace_id: 'workspace',
  state: 'ready',
  engine_session_id: 'engine',
  ...fields,
});
export const capabilities = { ready: true, engine_session_id: 'engine', workspace_id: 'workspace' };
/** A promise with its settle functions, for responses that arrive late. */
export function deferred<T>() {
  let resolve: (value: T) => void = () => {};
  let reject: (error: Error) => void = () => {};
  const promise = new Promise<T>((settle, fail) => {
    resolve = settle;
    reject = fail;
  });
  return { promise, resolve, reject };
}
export const installation: LocalInstallation = {
  revision: 'seed-engine-v3',
  source: 'fixture',
  python: 'python',
  base_python: 'python',
  torch: 'fixture',
  gpu: 'NVIDIA GeForce RTX 5090',
  vram_bytes: 32 * 1024 ** 3,
  gpu_uuid: '11111111-1111-1111-1111-111111111111',
  device_count: 1,
  kitchen: 'fixture',
  aimdo: 'fixture',
};

type Engine = LocalWorker['runtime'];
export function fakeRuntime(paths: StudioPaths) {
  const state = { alive: false, recovering: false };
  const connection = new WorkerConnection(paths);
  const status = vi
    .spyOn(connection, 'status')
    .mockImplementation(() => Promise.resolve(workerStatus()));
  const json = vi.spyOn(connection, 'json').mockImplementation(() => Promise.resolve(capabilities));
  const stopped = () => {
    state.alive = false;
    return Promise.resolve<StopOutcome>({ outcome: 'stopped' });
  };
  const runtime = {
    installation: vi.fn(() => Promise.resolve<LocalInstallation | null>(installation)),
    start: vi.fn((recover?: boolean) => {
      state.alive = true;
      state.recovering = recover ?? false;
      return Promise.resolve(connection);
    }),
    stop: vi.fn(stopped),
    close: vi.fn(stopped),
    connection: () => connection,
    get alive() {
      return state.alive;
    },
    get recovering() {
      return state.recovering;
    },
    set recovering(value: boolean) {
      state.recovering = value;
    },
    workspace: path.join(paths.data, 'local-workspace'),
    keepAwake: vi.fn<(wanted: boolean) => void>(),
    prepareAdapters: vi.fn((...[sources, progress]: Parameters<Engine['prepareAdapters']>) => {
      progress({ phase: 'Downloading fixture LoRA', bytes_done: 5, bytes_total: 10 });
      return Promise.resolve<AdapterInventory>(
        sources.map((source) => ({
          filename: `seed-${source.sha256}.safetensors`,
          sha256: source.sha256,
          routes: [source.route],
        })),
      );
    }),
    cancelPreparation: vi.fn(() => Promise.resolve()),
  };
  return { runtime, status, json, crash: () => (state.alive = false) };
}
function setup() {
  const { root, paths } = tempStudio('local-worker-');
  const db = openDatabase(paths.data);
  let now = Date.now();
  const { runtime, status, json, crash } = fakeRuntime(paths);
  const engine: Engine = runtime;
  const local = new LocalWorker(db, paths, { runtime: engine, now: () => now });
  const request: GenerationRequest = {
    workflow: 'text-to-image',
    prompt: 'fixture',
    mode: 'sfw',
    output: { size: 'image-768', aspect: '16:9' },
    seed: '1',
    count: 1,
  };
  /** Inserts a queued synthetic job row and returns its id. */
  const job = () => {
    const id = randomUUID(),
      date = new Date(now).toISOString();
    db.prepare(
      'INSERT INTO jobs(id,workflow,state,snapshot_json,created_at,updated_at,submission_id,submission_index) VALUES (?,?,?,?,?,?,?,?)',
    ).run(id, 'text-to-image', 'queued', '{}', date, date, id, 0);
    return id;
  };
  const advance = (ms: number) => (now += ms);
  /** Replaces the saved local worker record with `record`. */
  const rewrite = (record: Record<string, unknown>) =>
    db
      .prepare('UPDATE pool_workers SET snapshot_json=? WHERE id=?')
      .run(JSON.stringify(record), record.id);
  const context = { root, db, paths, local, runtime, engine, status, json, request, job, crash };
  const end = (id: string) => {
    db.prepare("UPDATE job_attempts SET state='succeeded',ended_at='now' WHERE job_id=?").run(id);
    local.idleAfterAttempt(local.get()?.id ?? '');
  };
  return { ...context, advance, rewrite, end };
}
type Context = ReturnType<typeof setup>;
/** Runs `run` against a fresh local worker with a fake engine, then removes its studio. */
export async function fixture(run: (context: Context) => Promise<void>) {
  const context = setup();
  try {
    await run(context);
  } finally {
    await context.local.close();
    context.db.close();
    rmSync(context.root, { recursive: true, force: true });
  }
}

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
  const attempt = (id: string) => read(id).current_attempt_id ?? fail('Missing attempt.');
  const advance = (ms: number) => {
    context.advance(ms);
    cloud.advance(ms);
  };
  return { ...context, ...cloud, advance, jobs, settle, accept, one, read, attempt };
}
export type JobsContext = ReturnType<typeof jobsSetup>;
export function jobsFixture(run: (context: JobsContext) => Promise<void>) {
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
