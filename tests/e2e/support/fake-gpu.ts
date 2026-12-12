// In-memory RunPod/Vast providers, GPU workers and This PC's setup for journey tests. Nothing
// here can reach a real provider or run the native installer: every method answers from local
// state and fixture media.
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { copyFile, readFile } from 'node:fs/promises';
import { existsSync, mkdirSync } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import sharp from 'sharp';
import type {
  PoolDependencies,
  ProviderDriver,
  RentalRecord,
  WorkerDriver,
  WorkerHealth,
  WorkerReceipt,
} from '../../../server/worker/contracts.js';
import type { LocalSetupService } from '../../../server/local/setup.js';
import { PoolError } from '../../../server/worker/errors.js';
import type {
  LocalSetupStatus,
  Provider,
  WorkerClass,
  WorkerOffer,
} from '../../../shared/contracts/pool.js';

/** What the fake cloud does next. Tests change these fields mid-journey. */
type Scenario = {
  /** `two_gpus` adds an RTX 5090 to each provider, with host quality and stock that differ. */
  offers: 'normal' | 'empty' | 'vast_error' | 'two_gpus';
  launch: 'ok' | 'vast_capacity';
  preparation: 'ready' | 'downloading' | 'lora_failure' | 'base_failure';
  generation: 'ok' | 'hold' | 'failure';
  phase?: WorkerHealth['phase'];
  /** `lost`: a submission never reaches the worker, and Seed cannot tell. */
  submission: 'ok' | 'lost';
  /** `hold`: checking the worker waits until this is `ready` again. */
  probe: 'ready' | 'hold';
  /** `restarted`: a held request was accepted by an engine that has since restarted. */
  engine: 'running' | 'restarted';
  save: 'ok' | 'failure';
  release: 'ok' | 'failure';
  /** Starting an approved request: at once, failing once, or waiting until set back to 'ok'. */
  start: 'ok' | 'fail_once' | 'hold';
};

const ffmpeg: unknown = createRequire(import.meta.url)('ffmpeg-static');
const media = { dir: path.resolve('.local/e2e-media') };
const image = path.join(media.dir, 'output.png');
const video = path.join(media.dir, 'output.mp4');

/** Renders the fixture outputs once per machine; every backend copies them. */
export async function fixtureMedia() {
  if (existsSync(image) && existsSync(video)) return { image, video };
  mkdirSync(media.dir, { recursive: true });
  const art =
    '<svg width="1344" height="768"><rect width="1344" height="768" fill="#6d8063"/>' +
    '<path d="M0 520 300 200 600 530 900 230 1344 560V768H0" fill="#425e55"/></svg>';
  await sharp(Buffer.from(art)).png().toFile(image);
  if (typeof ffmpeg !== 'string') throw Error('ffmpeg-static has no binary for this platform.');
  execFileSync(
    ffmpeg,
    '-hide_banner -loglevel error -y -loop 1 -i'
      .split(' ')
      .concat(image, '-f lavfi -i sine=frequency=440:sample_rate=32000 -t 2'.split(' '))
      .concat('-vf format=yuv420p -r 12 -c:v libx264 -preset ultrafast -c:a aac'.split(' '), video),
    { windowsHide: true },
  );
  return { image, video };
}

const sha256 = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex');

/** `configured` says whether a provider has a key, as the server's own check would. */
export async function fakeGpu(configured: (provider: Provider) => boolean = () => true) {
  const files = await fixtureMedia();
  const outputs = {
    image: { file: files.image, bytes: await readFile(files.image) },
    video: { file: files.video, bytes: await readFile(files.video) },
  };
  const scenario: Scenario = {
    offers: 'normal',
    launch: 'ok',
    preparation: 'ready',
    generation: 'ok',
    submission: 'ok',
    probe: 'ready',
    engine: 'running',
    save: 'ok',
    release: 'ok',
    start: 'ok',
  };
  const calls: string[] = [];
  const rentals = new Map<string, RentalRecord>();
  const jobs = new Map<string, { route: string; state: 'running' | 'cancelled' }>();
  const omitted = new Set<string>();
  let offset = 0;
  const now = () => Date.now() + offset;

  const provider = (name: Provider): ProviderDriver => ({
    configured: () => configured(name),
    collectStartupLogs: async () => ({
      source: name === 'runpod' ? 'RunPod startup' : 'Vast startup',
      text: 'Downloading worker container\nLayer 83a7: download complete',
      truncated: false,
    }),
    offers: async (role: WorkerClass, requirements) => {
      calls.push(`offers:${name}:${role}`);
      if (scenario.offers === 'empty') return [];
      if (scenario.offers === 'vast_error' && name === 'vast')
        throw Error('Vast is temporarily unavailable.');
      const quoted = now();
      const quote = (
        gpu: string,
        vram_gb: number,
        hourly: number,
        extra: Partial<WorkerOffer> = {},
      ) => ({
        data: {},
        offer: {
          id: `${name}-${role}${gpu === 'RTX 5090' ? '-5090' : ''}`,
          provider: name,
          worker_class: role,
          gpu,
          vram_gb,
          region: name === 'vast' ? 'US · Illinois' : 'US · Virginia',
          hourly,
          compute_hourly: hourly - 0.02,
          storage_hourly: 0.02,
          disk_gb: requirements.disk_gb,
          max_quantity: name === 'vast' ? 1 : 4,
          quoted_at: new Date(quoted).toISOString(),
          expires_at: new Date(quoted + 600_000).toISOString(),
          image: requirements.image,
          available: true,
          ...extra,
        },
      });
      const vast = name === 'vast';
      if (scenario.offers !== 'two_gpus')
        return [quote('RTX PRO 6000 Blackwell', 96, vast ? 0.92 : 1.24)];
      // The cheaper 5090 has the less reliable host and the lower stock.
      return [
        quote(
          'RTX PRO 6000 Blackwell',
          96,
          vast ? 0.92 : 1.24,
          vast ? { reliability: 0.999 } : { stock: 'HIGH' },
        ),
        quote('RTX 5090', 32, vast ? 0.55 : 0.89, vast ? { reliability: 0.95 } : { stock: 'LOW' }),
      ];
    },
    create: async (worker) => {
      calls.push(`create:${name}`);
      if (scenario.launch === 'vast_capacity' && name === 'vast')
        throw new PoolError(
          {
            code: 'capacity_unavailable',
            message: 'This offer is no longer available. Refresh to choose another GPU.',
            provider: name,
            retryable: true,
          },
          true,
        );
      rentals.set(worker.id, worker);
      return {
        id: `fake-${worker.id}`,
        status: 'running',
        created_at: new Date(now()).toISOString(),
        hourly: worker.hourly,
        ssh: { host: '127.0.0.1', port: 1, user: 'fake' },
        image: worker.offer.image,
      };
    },
    find: async (worker) =>
      rentals.has(worker.id)
        ? {
            id: `fake-${worker.id}`,
            status: 'running',
            ssh: { host: '127.0.0.1', port: 1, user: 'fake' },
            image: worker.offer.image,
          }
        : null,
    destroy: async (worker) => {
      calls.push(`destroy:${name}`);
      if (scenario.release === 'failure') throw Error('Termination is not confirmed yet.');
      rentals.delete(worker.id);
    },
    validateCredential: async (key) => {
      if (key === 'wrong-account') throw Error('This key belongs to another account.');
    },
  });

  const health = (worker: RentalRecord): WorkerHealth => {
    const waiting = scenario.preparation === 'downloading';
    const states = worker.manifest.map((file) => {
      const optional = Boolean(file.routes?.length);
      const skip = omitted.has(file.path);
      const failed =
        !skip &&
        ((scenario.preparation === 'lora_failure' && optional) ||
          (scenario.preparation === 'base_failure' && !optional));
      const bytes = failed || skip ? 0 : waiting ? Math.floor(file.size * 0.43) : file.size;
      return {
        path: file.path,
        name: path.posix.basename(file.path),
        optional,
        omitted: skip,
        ready: !failed && !skip && !waiting,
        state: failed ? 'needs_source' : waiting ? 'downloading' : 'ready',
        bytes,
        total: file.size,
        ...(failed
          ? {
              error: optional
                ? 'Civitai did not grant access to this file. Check your key and retry.'
                : 'The model host cannot be reached from this worker.',
            }
          : {}),
      };
    });
    const ready = !waiting && !states.some((file) => file.error);
    return {
      ready,
      active_job_id: worker.current_job_id,
      phase: worker.current_job_id ? scenario.phase : undefined,
      workflows:
        worker.worker_class === 'image'
          ? ['text-to-image', 'image-to-image']
          : ['text-to-video', 'reference-to-video'],
      session_id: `fake-session-${worker.id}`,
      revision: worker.preparation_revision ?? 1,
      installed_loras: ready
        ? worker.requested_loras
            .filter((lora) => !omitted.has(`loras/${lora.filename}`))
            .map((lora) => ({ filename: lora.filename, sha256: lora.sha256, routes: [lora.route] }))
        : [],
      preparation: {
        stage: waiting ? 'downloading' : undefined,
        phase: ready ? 'Ready' : waiting ? 'Downloading model assets' : 'Download needs attention',
        bytes_per_second: waiting ? 112_000_000 : 0,
        bytes_done: states.reduce((sum, file) => sum + file.bytes, 0),
        bytes_total: states.reduce((sum, file) => sum + (file.omitted ? 0 : file.total), 0),
        files: states,
      },
    };
  };

  const receipt = (id: string): WorkerReceipt | null => {
    const job = jobs.get(id);
    if (!job) return null;
    const digest = 'f'.repeat(64);
    if (job.state === 'cancelled')
      return { manifest: { state: 'cancelled', outputs: [] }, manifest_digest: digest };
    if (scenario.generation === 'hold')
      return {
        submission: {
          graph_digest: digest,
          ...(scenario.engine === 'restarted'
            ? { engine_session_id: 'engine-before-restart' }
            : {}),
        },
      };
    if (scenario.generation === 'failure')
      return {
        manifest: { state: 'failed', outputs: [], error: 'The worker could not finish this.' },
        manifest_digest: digest,
      };
    const kind = ['image', 'image-edit'].includes(job.route) ? 'image' : 'video';
    const bytes = outputs[kind].bytes;
    return {
      submission: { graph_digest: digest },
      manifest: {
        state: 'completed',
        outputs: [
          {
            id: '0',
            path: kind === 'image' ? 'output.png' : 'output.mp4',
            mime_type: kind === 'image' ? 'image/png' : 'video/mp4',
            size: bytes.length,
            sha256: sha256(bytes),
          },
        ],
      },
      manifest_digest: digest,
    };
  };

  const worker: WorkerDriver = {
    preflight: async () => {},
    probe: async (value) => {
      while (scenario.probe === 'hold') await new Promise((resolve) => setTimeout(resolve, 50));
      return {
        state: 'ready',
        session_id: `fake-session-${value.id}`,
        workspace_id: 'fake-workspace',
        worker_instance_id: `fake-${value.id}`,
      };
    },
    auth: async (value) => ({ public_key: 'ssh-ed25519 FAKE', pairing_secret: `fake-${value.id}` }),
    prepare: async (value, options) => {
      calls.push('prepare');
      if (options?.retry) scenario.preparation = 'ready';
      for (const file of options?.omit ?? []) omitted.add(file);
      return health(value);
    },
    fallbackBaseModels: async () => {
      scenario.preparation = 'ready';
    },
    upload: async (_value, _job, file) => {
      await readFile(file);
    },
    submit: async (_value, body) => {
      const id = body.prompt_id;
      if (typeof id !== 'string') throw Error('The fake worker expected a prompt id.');
      calls.push('submit');
      if (scenario.submission === 'lost') throw Error('The connection to the worker was reset.');
      const route = typeof body.route === 'string' ? body.route : 'image';
      if (!jobs.has(id)) jobs.set(id, { route, state: 'running' });
    },
    receipt: async (_value, id) => receipt(id),
    cancel: async (_value, id) => {
      const job = jobs.get(id);
      if (job) job.state = 'cancelled';
    },
    download: async (_value, _id, output, target) => {
      if (scenario.save === 'failure') throw Error('Cannot save output. Check local storage.');
      await copyFile(
        output.mime_type === 'video/mp4' ? outputs.video.file : outputs.image.file,
        target,
      );
    },
    acknowledge: async () => {},
    reconnect: async () => {},
    disconnect: async () => {},
    close: async () => {},
  };

  const releases = Object.fromEntries(
    (['image', 'video'] as const).map((role) => [
      role,
      {
        image: `fake/seed-${role}@sha256:${'a'.repeat(64)}`,
        disk_gb: 220,
        manifest: [
          {
            path: `diffusion_models/${role}.safetensors`,
            url: 'https://fixture.invalid/model',
            sha256: 'b'.repeat(64),
            size: role === 'video' ? 74_895_164_688 : 16_000_000_000,
          },
        ],
      },
    ]),
  );

  const dependencies: PoolDependencies = {
    providers: { vast: provider('vast'), runpod: provider('runpod') },
    worker,
    now,
    releases,
  };
  return {
    dependencies,
    scenario,
    calls,
    advance: (seconds: number) => {
      offset += seconds * 1000;
    },
  };
}

const gib = 1024 ** 3;

/** This PC's setup. Tests move it along by changing `status` mid-journey. */
export function fakeLocalSetup() {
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
