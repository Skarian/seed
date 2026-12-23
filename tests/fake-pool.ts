import { vi } from 'vitest';
import { writeFile } from 'node:fs/promises';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import type { Server } from 'node:net';
import path from 'node:path';
import { createHash } from 'node:crypto';
import sharp from 'sharp';
import type Database from 'better-sqlite3';
import { openDatabase } from '../server/core/db.js';
import { WorkerPool } from '../server/pool/pool.js';
import { Loras } from '../server/loras/loras.js';
import { prepareStorage, resolvePaths, type StudioPaths } from '../server/core/storage.js';
import type {
  PoolDependencies,
  ProviderDriver,
  WorkerDriver,
  RentalResource,
  WorkerReceipt,
  WorkerOutput,
  RentalRecord,
} from '../server/worker/contracts.js';
import type { PoolWorker, Provider, WorkerClass, WorkerOffer } from '../shared/contracts/pool.js';
/** A fresh synthetic studio under .local/tests with prepared storage. */
export function tempStudio(prefix: string) {
  mkdirSync('.local/tests', { recursive: true });
  const root = mkdtempSync(path.resolve('.local/tests/' + prefix)),
    paths = resolvePaths(root);
  prepareStorage(paths);
  return { root, paths };
}
/** A complete synthetic quote; tests override only what they examine. */
export const fixtureOffer = (values: Partial<WorkerOffer> = {}): WorkerOffer => ({
  id: 'fixture-offer',
  provider: 'vast',
  worker_class: 'image',
  gpu: 'Fixture image GPU',
  vram_gb: 96,
  region: 'fixture',
  hourly: 1,
  compute_hourly: 1,
  storage_hourly: 0,
  disk_gb: 200,
  max_quantity: 8,
  quoted_at: '2026-01-01T00:00:00.000Z',
  expires_at: '2026-01-01T00:10:00.000Z',
  image: 'fixture/image@sha256:' + 'a'.repeat(64),
  available: true,
  ...values,
});
/** A rented worker as the web app receives it. */
export const poolWorker = (values: Partial<PoolWorker> = {}): PoolWorker => ({
  id: 'worker-1',
  gpu: 'Fixture image GPU',
  vram_gb: 32,
  worker_class: 'image',
  installed_loras: [],
  created_at: '2026-01-01T00:00:00Z',
  launch_id: 'launch-1',
  provider: 'vast',
  region: 'fixture',
  state: 'ready',
  hourly: 1,
  compute_hourly: 1,
  storage_hourly: 0,
  estimated_spend: 0,
  elapsed_seconds: 0,
  actions: [],
  console_url: '',
  ...values,
});
/** A complete synthetic rental record built from a quote. */
export function rentalRecord(values: Partial<RentalRecord> = {}): RentalRecord {
  const offer = values.offer ?? fixtureOffer();
  return {
    ...offer,
    id: 'fixture-worker',
    launch_id: 'launch',
    state: 'starting',
    created_at: '2026-01-01T00:00:00.000Z',
    console_url: '',
    installed_loras: [],
    requested_loras: [],
    manifest: [],
    offer,
    provider_data: {},
    submit_key: 'launch-key',
    ...values,
  };
}
/** The address a fetch mock was called with. */
export const requestUrl = (input: RequestInfo | URL) =>
  input instanceof Request ? input.url : input.toString();
/** The port of a listening fixture server. */
export function serverPort(server: Server) {
  const address = server.address();
  if (!address || typeof address === 'string') throw Error('The fixture server is not listening.');
  return address.port;
}
/** Waits up to about 100 event-loop turns for a fixture operation to settle. */
export async function eventually(fn: () => boolean) {
  for (let i = 0; i < 100; i++) {
    if (fn()) return;
    await new Promise((resolve) => setTimeout(resolve, 1));
  }
  throw Error('Fixture operation did not settle.');
}
/** Runs a test against a fake pool in a fresh studio, then closes it. */
export async function poolFixture(run: (f: ReturnType<typeof fakePool>) => Promise<void>) {
  const { root, paths } = tempStudio('pool-lifecycle-');
  const db = openDatabase(paths.data),
    fake = fakePool(db, paths);
  try {
    await run(fake);
  } finally {
    await fake.pool.close();
    db.close();
    rmSync(root, { recursive: true, force: true });
  }
}
export function fakePool(
  db: Database.Database,
  paths: StudioPaths,
  imageGpu = 'Fixture image GPU',
) {
  let clock = Date.now();
  const resources = new Map<string, RentalResource>(),
    receipts = new Map<string, WorkerReceipt>();
  let output: Promise<{ bytes: Buffer; entry: WorkerOutput }> | undefined;
  const image = () =>
    (output ??= (async () => {
      const bytes = await sharp({
        create: { width: 64, height: 64, channels: 3, background: '#b06e39' },
      })
        .png()
        .toBuffer();
      return {
        bytes,
        entry: {
          id: '0',
          path: 'output.png',
          size: bytes.length,
          sha256: createHash('sha256').update(bytes).digest('hex'),
          mime_type: 'image/png',
        },
      };
    })());
  const provider = (name: Provider) =>
    ({
      configured: vi.fn(() => true),
      offers: vi.fn<ProviderDriver['offers']>((role, requirements) =>
        Promise.resolve([
          {
            offer: fixtureOffer({
              id: `${name}-${role}`,
              provider: name,
              worker_class: role,
              ram_gb: name === 'vast' ? 64 : 48,
              gpu: role === 'image' ? imageGpu : 'NVIDIA RTX PRO 6000 Blackwell',
              hourly: name === 'vast' ? 1 : 2,
              compute_hourly: name === 'vast' ? 1 : 2,
              disk_gb: requirements.disk_gb,
              quoted_at: new Date(clock).toISOString(),
              expires_at: new Date(clock + 600000).toISOString(),
              image: requirements.image,
            }),
            data: {},
          },
        ]),
      ),
      create: vi.fn<ProviderDriver['create']>((worker) => {
        const resource = {
          id: 'rental-' + worker.id,
          status: 'RUNNING',
          created_at: new Date(clock).toISOString(),
          ssh: { host: '127.0.0.1', port: 22, user: 'root' },
          image: worker.offer.image,
          account_id: 'fixture-account',
        };
        resources.set(worker.id, resource);
        return Promise.resolve(resource);
      }),
      find: vi.fn<ProviderDriver['find']>((worker) =>
        Promise.resolve(resources.get(worker.id) ?? null),
      ),
      destroy: vi.fn<ProviderDriver['destroy']>((worker) => {
        resources.delete(worker.id);
        return Promise.resolve();
      }),
      validateCredential: vi.fn<NonNullable<ProviderDriver['validateCredential']>>(async () => {}),
    }) satisfies ProviderDriver;
  const providers = { vast: provider('vast'), runpod: provider('runpod') };
  const worker = {
    preflight: vi.fn<WorkerDriver['preflight']>(async () => {}),
    auth: vi.fn<WorkerDriver['auth']>(() =>
      Promise.resolve({ public_key: 'fixture-public', pairing_secret: 'fixture-pairing' }),
    ),
    prepare: vi.fn<WorkerDriver['prepare']>((record) =>
      Promise.resolve({
        ready: true,
        session_id: 'session-' + record.id,
        installed_loras: record.requested_loras.map((l) => ({
          filename: l.filename,
          sha256: l.sha256,
          routes: [l.route],
        })),
        preparation: { phase: 'ready', bytes_done: 0, bytes_total: 0, files: [] },
        revision: record.preparation_revision,
      }),
    ),
    probe: vi.fn<NonNullable<WorkerDriver['probe']>>((record) =>
      Promise.resolve({
        state: 'ready',
        session_id: record.session_id ?? 'session-' + record.id,
        workspace_id: 'workspace-' + record.id,
        worker_instance_id: 'instance-' + record.id,
      }),
    ),
    upload: vi.fn<WorkerDriver['upload']>(async () => {}),
    submit: vi.fn<WorkerDriver['submit']>(async (record, body, options) => {
      options?.beforePost?.();
      const id = String(body.prompt_id ?? body.job_id ?? body.id),
        { entry } = await image();
      receipts.set(id, {
        submission: {
          graph_digest: 'fixture',
          job_id: id,
          workspace_id: 'workspace-' + record.id,
          engine_session_id: record.session_id,
        },
        manifest: { state: 'completed', outputs: [entry] },
        manifest_digest: 'fixture-digest',
      });
    }),
    receipt: vi.fn<WorkerDriver['receipt']>((_record, id) =>
      Promise.resolve(receipts.get(id) ?? null),
    ),
    cancel: vi.fn<WorkerDriver['cancel']>((_record, id) => {
      receipts.set(id, {
        submission: {},
        manifest: { state: 'cancelled', outputs: [] },
        manifest_digest: 'fixture-digest',
      });
      return Promise.resolve('cancelled' as const);
    }),
    download: vi.fn<WorkerDriver['download']>(async (_record, _id, _output, target) => {
      await writeFile(target, (await image()).bytes);
    }),
    acknowledge: vi.fn<WorkerDriver['acknowledge']>(async () => {}),
    reconnect: vi.fn<WorkerDriver['reconnect']>(async () => {}),
    disconnect: vi.fn<WorkerDriver['disconnect']>(async () => {}),
    close: vi.fn<WorkerDriver['close']>(async () => {}),
  } satisfies WorkerDriver;
  const release = { image: 'fixture/image@sha256:' + 'a'.repeat(64), disk_gb: 200, manifest: [] };
  const deps: PoolDependencies = {
    providers,
    worker,
    now: () => clock,
    releases: {
      image: release,
      video: { ...release, image: 'fixture/video@sha256:' + 'b'.repeat(64) },
    },
  };
  const loras = new Loras(paths),
    pool = new WorkerPool(db, loras, deps);
  async function ready(role: WorkerClass = 'image', count = 1, name: Provider = 'vast') {
    await pool.offers(role);
    await pool.launch(
      {
        selections: [{ offer_id: `${name}-${role}`, quantity: count }],
        max_hourly: count * (name === 'vast' ? 1 : 2),
      },
      'fixture-launch-' + role + '-' + name + '-' + pool.all().length,
    );
    await pool.tick();
    return pool.all().filter((w) => w.worker_class === role);
  }
  return {
    db,
    paths,
    loras,
    pool,
    providers,
    worker,
    deps,
    resources,
    receipts,
    ready,
    advance: (ms: number) => {
      clock += ms;
    },
  };
}
