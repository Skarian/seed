// A real Seed server on a fresh profile with fake GPUs and services. Journey tests
// start one per test; `npm run demo` starts one to click through by hand.
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { randomUUID } from 'node:crypto';
import Database from 'better-sqlite3';
import { copyFileSync, mkdirSync, mkdtempSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import path from 'node:path';
import { createApp } from '../../../server/app/http.js';
import { credential } from '../../../server/core/credential-store.js';
import { prepareStorage, resolvePaths, type StudioPaths } from '../../../server/core/storage.js';
import type { LocalSetupService } from '../../../server/local/setup.js';
import type { LocalSetupStatus, OffersResponse } from '../../../shared/contracts/pool.js';
import { Jobs } from '../../../server/jobs/jobs.js';
import { Previews } from '../../../server/library/previews.js';
import { fixtureMedia } from './fixture-media.js';
import { fakeGpu } from './fake-gpu.js';
import { fakeChat, providerFetch } from './fake-services.js';

/** The fake cloud's scenario per profile, for steps that never reach a fake service. */
const scenarios = new Map<string, Awaited<ReturnType<typeof fakeGpu>>['scenario']>();
// Starting an approved request only touches local files, so the fake wraps that step.
const real: TypedPropertyDescriptor<Jobs['prepareSubmission']> | undefined =
  Object.getOwnPropertyDescriptor(Jobs.prototype, 'prepareSubmission');
Jobs.prototype.prepareSubmission = async function (...args) {
  const scenario = scenarios.get(this.media.paths.data);
  const held = () => scenario?.start === 'hold';
  while (held()) await new Promise((resolve) => setTimeout(resolve, 50));
  if (scenario?.start === 'fail_once') {
    scenario.start = 'ok';
    throw Error('The queue could not take this request. Try again.');
  }
  if (!real?.value) throw Error('Jobs has no prepareSubmission to wrap.');
  return real.value.apply(this, args);
};

/** Hosts the server may reach. Anything else fails instead of reaching the internet. */
const allowed = new Set(['127.0.0.1']);
const realFetch = globalThis.fetch;
globalThis.fetch = (input, init) => {
  const url = new URL(input instanceof Request ? input.url : String(input));
  if (!allowed.has(url.hostname)) return Promise.reject(Error(`Blocked ${url.origin}`));
  return realFetch(input, init);
};

const fakeKeys = {
  vastApiKey: 'fake-vast',
  runpodApiKey: 'fake-runpod',
  openrouterApiKey: 'fake-openrouter',
  civitaiKey: 'fake-civitai',
  huggingFaceToken: null,
};
export type Keys = Partial<Record<keyof typeof fakeKeys, string | null>>;

const freePort = () =>
  new Promise<number>((resolve, reject) => {
    const server = createServer();
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const address = server.address();
      server.close(() =>
        typeof address === 'object' && address ? resolve(address.port) : reject(Error('No port')),
      );
    });
  });

export type Backend = Awaited<ReturnType<typeof launch>>;
/**
 * `liveChat` sends chat to OpenRouter with the OPENROUTER_API_KEY from the environment
 * instead of the scripted model. The key stays out of the profile: a killed demo leaves
 * its profile behind, so a saved key would outlive the process.
 */
export async function launch(options: { keys?: Keys; liveChat?: boolean; port?: number } = {}) {
  mkdirSync('.local/e2e', { recursive: true });
  const root = mkdtempSync(path.resolve('.local/e2e/profile-'));
  const paths: StudioPaths = resolvePaths(root);
  prepareStorage(paths);
  const { openrouterApiKey, ...otherKeys } = { ...fakeKeys, ...options.keys };
  const keys = options.liveChat ? otherKeys : { ...otherKeys, openrouterApiKey };
  if (options.liveChat) allowed.add('openrouter.ai');
  writeFileSync(path.join(paths.config, 'credentials.json'), JSON.stringify(keys));
  // A provider without a saved key offers nothing, as the real ones do.
  const local = fakeLocalSetup();
  const gpu = await fakeGpu(paths, local.control.status, (provider) =>
    Boolean(credential(paths, provider === 'vast' ? 'vastApiKey' : 'runpodApiKey', {})),
  );
  scenarios.set(paths.data, gpu.scenario);
  const chat = fakeChat();
  const port = options.port ?? (await freePort());
  const url = `http://127.0.0.1:${port}`;
  const start = async () => {
    const app = await createApp({
      paths,
      port,
      host: '127.0.0.1',
      webRoot: path.resolve('dist/web'),
      poolDependencies: gpu.dependencies,
      providerFetch,
      localSetup: local.setup,
      localRuntime: gpu.runtime,
      ...(options.liveChat ? {} : { chatFetch: chat.fetch }),
    });
    await app.listen({ host: '127.0.0.1', port });
    return app;
  };
  let app = await start();
  const client = new Client({ name: 'fixture', version: '1' });

  const stop = () => {
    // A journey may end before it releases a fake that an in-flight request is awaiting.
    gpu.scenario.probe = 'ready';
    gpu.scenario.start = 'ok';
    return app.close();
  };
  return {
    url,
    async mcp() {
      await client.connect(new StreamableHTTPClientTransport(new URL('/mcp', url)));
      return client;
    },
    root,
    paths,
    gpu,
    /** This PC's setup status, which tests change to move setup along. */
    local: local.control,
    chat,
    /** Same-origin JSON calls for test setup. Journeys assert through the UI. */
    async api<T>(
      method: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE',
      route: string,
      body?: unknown,
      key: string = randomUUID(),
    ) {
      const response = await realFetch(url + route, {
        method,
        headers: {
          origin: url,
          'idempotency-key': key,
          ...(body === undefined ? {} : { 'content-type': 'application/json' }),
        },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      });
      if (!response.ok) throw Error(`${method} ${route}: ${response.status}`);
      if (response.status === 204) return {} as T;
      return (await response.json()) as T;
    },
    /** Rents fake workers through the API, for journeys that start with them running. */
    async rent(role: 'image' | 'video', provider: 'vast' | 'runpod' = 'runpod') {
      const { items } = await this.api<OffersResponse>(
        'GET',
        `/api/v1/pool/offers?worker_class=${role}`,
      );
      const offer = items.find((item) => item.provider === provider);
      if (!offer) throw Error(`No fake ${provider} offer`);
      await this.api('POST', '/api/v1/pool/launch', {
        selections: [{ offer_id: offer.id, quantity: 1 }],
        max_hourly: offer.hourly,
      });
    },
    /** Imports the fake Civitai LoRA "Watercolor study" and waits until it is usable. */
    async importLora(route: 'image' | 'edit' = 'image') {
      await this.api('POST', '/api/v1/admin/loras/import', {
        name: 'Watercolor study',
        description: 'Soft washes and paper texture. Use 0.8 for landscapes.',
        default_scale: 0.8,
        trigger_words: ['watercolor'],
        mode: 'sfw',
        version_id: route === 'edit' ? 12 : 10,
        files: [{ file_id: 20, route }],
      });
      for (let tries = 0; tries < 100; tries++) {
        const { items } = await this.api<{ items: Array<{ name: string }> }>(
          'GET',
          '/api/v1/loras',
        );
        if (items.some((item) => item.name === 'Watercolor study')) return;
        await new Promise((resolve) => setTimeout(resolve, 100));
      }
      throw Error('The LoRA import did not finish.');
    },
    /** Inserts identical images named "Saved 1" through "Saved <count>" and returns ids oldest first. */
    async saveImages(count: number, { warmPreviews = false } = {}) {
      const { image } = await fixtureMedia();
      const metadata = JSON.stringify({ mime_type: 'image/png', size: statSync(image).size });
      const db = new Database(path.join(paths.data, 'studio.sqlite'));
      db.pragma('busy_timeout = 5000');
      const insert = db.prepare("INSERT INTO assets VALUES (?,'image',?,?,?,?)");
      const ids: string[] = [];
      for (let index = 1; index <= count; index++) {
        const id = randomUUID();
        ids.push(id);
        const file = `media/originals/${id}.png`;
        copyFileSync(image, path.join(paths.data, file));
        insert.run(id, `Saved ${index}`, file, metadata, new Date(index * 1000).toISOString());
      }
      db.close();
      // Keep serial thumbnail encoding out of paging tests.
      const first = ids[0];
      if (warmPreviews && first) {
        const cache = new Previews(paths.data, paths.cache);
        const preview = await cache.get(first, `media/originals/${first}.png`, 384);
        for (const id of ids.slice(1))
          copyFileSync(preview, path.join(paths.cache, 'previews', id + '-384.webp'));
      }
      return ids;
    },
    /** Generates outputs on a fresh worker through the API and waits until they are saved. */
    async create(workflow: 'text-to-image' | 'text-to-video' = 'text-to-image', count = 1) {
      const video = workflow === 'text-to-video';
      await this.rent(video ? 'video' : 'image');
      const { jobs } = await this.api<{ jobs: Array<{ id: string }> }>('POST', '/api/v1/jobs', {
        workflow,
        prompt: video ? 'Waves rolling onto a beach' : 'A quiet mountain lake at dawn',
        mode: 'sfw',
        seed: '42',
        count,
        output: video
          ? { aspect: '16:9', size: '768p', duration_seconds: 5 }
          : { aspect: '16:9', size: 'image-768' },
        ...(video ? { audio: { output: 'generated' }, steps: 20, detail: 'standard' } : {}),
      });
      for (const job of jobs)
        for (let tries = 0; ; tries++) {
          const { state } = await this.api<{ state: string }>('GET', `/api/v1/jobs/${job.id}`);
          if (state === 'completed') break;
          if (tries > 100) throw Error(`Job ${job.id} is ${state}`);
          await new Promise((resolve) => setTimeout(resolve, 100));
        }
    },
    /** Stops and starts the server on the same profile and port, as a reboot would. */
    async restart() {
      await stop();
      app = await start();
    },
    async close() {
      await client.close();
      await stop();
      scenarios.delete(paths.data);
      // Windows can hold a closed file a moment longer; retrying is what rmSync offers for it.
      rmSync(root, { recursive: true, force: true, maxRetries: 5 });
    },
  };
}

const gib = 1024 ** 3;

/** This PC's setup. Tests move it along by changing `status` mid-journey. */
function fakeLocalSetup() {
  const status: LocalSetupStatus = {
    supported: true,
    installed: false,
    state: 'idle',
    phase: 'Not set up',
    disk_free_bytes: 500 * gib,
    required_additional_bytes: 120 * gib,
    bytes_done: 0,
    bytes_total: 84 * gib,
    files_done: 0,
    files_total: 6,
  };
  const control = { status, unreadable: false };
  const setup: LocalSetupService = {
    status: async () => {
      if (control.unreadable) throw Error('The local installation directory cannot be read.');
      return { ...status };
    },
    start: async () => {
      Object.assign(status, { state: 'running', phase: 'Installing native runtime' });
      delete status.error;
      return { ...status };
    },
    cleanup: async () => {
      Object.assign(status, {
        installed: false,
        state: 'idle',
        phase: 'Local files removed',
        bytes_done: 0,
        files_done: 0,
      });
      return { ...status };
    },
    close: async () => {},
  };
  return { setup, control };
}
