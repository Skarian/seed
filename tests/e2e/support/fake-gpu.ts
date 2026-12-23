// In-memory RunPod/Vast providers, GPU workers and This PC for journey tests. Nothing
// here can reach a real provider or run the native installer: every method answers from local
// state and fixture media.
import { createHash } from 'node:crypto';
import { copyFile, readFile } from 'node:fs/promises';
import path from 'node:path';
import { fixtureMedia } from './fixture-media.js';
import { vi } from 'vitest';
import { capabilities, fakeRuntime, installation, workerStatus } from '../../local-fixture.js';
import { Type } from 'typebox';
import { matches, type StudioPaths } from '../../../server/core/storage.js';
import type {
  PoolDependencies,
  ProviderDriver,
  RentalRecord,
  WorkerDriver,
  WorkerHealth,
  WorkerReceipt,
} from '../../../server/worker/contracts.js';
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
  finishOnCancel?: boolean;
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

const Submission = Type.Object({
  prompt_id: Type.String(),
  route: Type.Optional(Type.String()),
  loras: Type.Array(Type.Unknown()),
});
const Cancel = Type.Object({ job_id: Type.String() });
const sha256 = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex');

/** `configured` says whether a provider has a key, as the server's own check would. */
export async function fakeGpu(
  paths: StudioPaths,
  setup: LocalSetupStatus,
  configured: (provider: Provider) => boolean,
) {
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
  type Run = { kind: 'image' | 'video'; state: 'running' | 'cancelled' | 'completed' | 'failed' };
  const jobs = new Map<string, Run>();
  const submissions: { loras: unknown[] }[] = [];
  const submit = (body: unknown) => {
    if (!matches(Submission, body)) throw Error('The fake worker expected a submission.');
    const { prompt_id: id, route = 'image' } = body;
    submissions.push({ loras: body.loras });
    const kind = ['image', 'edit'].includes(route) ? 'image' : 'video';
    if (!jobs.has(id)) jobs.set(id, { kind, state: 'running' });
    return id;
  };
  const cancel = (id: string) => {
    const job = jobs.get(id);
    if (job?.state !== 'running') return 'unknown' as const;
    calls.push('cancel');
    job.state = scenario.finishOnCancel ? 'completed' : 'cancelled';
    return 'cancelled' as const;
  };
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
          ram_gb: 128,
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
      active_job_id: worker.attempt_id,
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
    if (scenario.generation === 'hold' && job.state === 'running')
      return {
        submission: {
          graph_digest: digest,
          ...(scenario.engine === 'restarted'
            ? { engine_session_id: 'engine-before-restart' }
            : {}),
        },
      };
    if (job.state === 'failed' || scenario.generation === 'failure')
      return {
        manifest: { state: 'failed', outputs: [], error: 'The worker could not finish this.' },
        manifest_digest: digest,
      };
    const { kind } = job;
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

  // Both engines produce the same fixture media. This PC goes through the real
  // LocalTransport, including its submission gate, receipt and output checks.
  const localAttempts: string[] = [];
  const { runtime, json, crash, status } = fakeRuntime(paths);
  status.mockImplementation(async () =>
    workerStatus({ active_prompt_id: localAttempts.at(-1), execution_activity: scenario.phase }),
  );
  runtime.installation.mockImplementation(async () => (setup.installed ? installation : null));
  const connection = runtime.connection();
  vi.spyOn(connection, 'upload').mockImplementation(async (_id, file) => {
    await readFile(file);
  });
  vi.spyOn(connection, 'identity', 'get').mockReturnValue({
    workspace_id: capabilities.workspace_id,
    worker_instance_id: 'local',
  });
  json.mockImplementation(async (route, options) => {
    if (route === '/comfy/capabilities') return capabilities;
    if (route === '/comfy/cancel' && matches(Cancel, options?.body)) {
      return { result: cancel(options.body.job_id) };
    }
    if (route === '/comfy/prompt') {
      options?.beforePost?.();
      options?.onPostInvoked?.();
      localAttempts.push(submit(options?.body));
      return {};
    }
    const id = route.split('/')[4];
    if (!id || !jobs.has(id)) throw Error('Unknown local attempt');
    if (route.endsWith('/receipt')) return { cleanup_complete: true };
    const { workspace_id, engine_session_id } = capabilities;
    const submission = { job_id: id, workspace_id, engine_session_id };
    const manifest = receipt(id)?.manifest;
    if (!manifest) return { submission };
    const manifest_bytes = JSON.stringify({ ...submission, ...manifest });
    return { submission, manifest_bytes, manifest_digest: sha256(Buffer.from(manifest_bytes)) };
  });
  vi.spyOn(connection, 'request').mockImplementation(async (route) => {
    const job = jobs.get(route.split('/')[4] ?? '');
    if (!job || !route.endsWith('/outputs/0')) throw Error('Unknown local output');
    return new Response(outputs[job.kind].bytes);
  });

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
      calls.push('submit');
      if (scenario.submission === 'lost')
        throw Object.assign(Error('Connection reset'), { code: 'ECONNRESET' });
      submit(body);
    },
    receipt: async (_value, id) => receipt(id),
    cancel: async (_value, id) => cancel(id),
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
    runtime,
    localAttempts,
    submissions,
    finishRunning(generation: 'ok' | 'failure' = 'ok') {
      for (const job of jobs.values())
        if (job.state === 'running') job.state = generation === 'failure' ? 'failed' : 'completed';
    },
    crash,
    scenario,
    calls,
    advance: (seconds: number) => {
      offset += seconds * 1000;
    },
  };
}
