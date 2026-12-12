import { afterEach, it, expect, vi } from 'vitest';
import {
  execFile,
  spawn,
  type ChildProcessWithoutNullStreams,
  type SpawnOptionsWithoutStdio,
} from 'node:child_process';
import { rmSync, writeFileSync } from 'node:fs';
import { mkdtemp, mkdir, writeFile, readFile, rm, symlink } from 'node:fs/promises';
import path from 'node:path';
import { promisify } from 'node:util';
import { prepareLocalAdapters, type AdapterProgress } from '../server/local/adapters.js';
import { LocalSetup } from '../server/local/setup.js';
import { LocalRuntime } from '../server/local/runtime.js';
import type { LoraSourceManifest } from '../shared/loras.js';
import { tempStudio } from './fake-pool.js';
import { resolvePaths, prepareStorage } from '../server/core/storage.js';
import { localLease, modelFiles } from '../server/local/installation.js';
import { engineSpec, type HardwareProfile } from '../shared/hardware.js';
import { LocalWorker } from '../server/local/worker.js';
import type { GenerationRequest } from '../shared/contracts/generation.js';
import { deferred, fixture as workerFixture, installation } from './local-fixture.js';

vi.mock('../server/local/installation.js', async (original) => {
  const actual = await original<typeof import('../server/local/installation.js')>();
  return { ...actual, modelFiles: vi.fn(actual.modelFiles) };
});
// One more profile whose manifest is not models-video.json, as a new GPU profile would add.
vi.mock('../worker/hardware.json', async (original) => {
  const { default: profiles } = await original<{ default: HardwareProfile[] }>();
  const added = { ...profiles[0], gpu: 'Fixture Profile GPU', manifest: 'models-image.json' };
  return { default: [...profiles, added] };
});

afterEach(() => vi.mocked(modelFiles).mockRestore());
/** Runs `run` in a fresh directory under .local/tests, then removes it. */
async function inRoot(prefix: string, run: (root: string) => Promise<void>) {
  await mkdir('.local/tests', { recursive: true });
  const root = await mkdtemp(path.resolve('.local/tests/' + prefix));
  try {
    await run(root);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

it('reports installed only when the current runtime and every verified model are present', () =>
  inRoot('setup-models-', async (root) => {
    const setup = new LocalSetup(resolvePaths(root), root);
    const url = 'https://example.com/model',
      image = { path: 'diffusion_models/image.bin', size: 3, sha256: 'image-hash', url },
      video = { path: 'diffusion_models/video.bin', size: 4, sha256: 'video-hash', url };
    vi.mocked(modelFiles).mockReturnValue([image, video]);
    await mkdir(path.join(root, 'models/diffusion_models'), { recursive: true });
    await writeFile(path.join(root, 'models', image.path), 'img');
    await writeFile(
      path.join(root, 'runtime-ready.json'),
      JSON.stringify({ revision: engineSpec().revision }),
    );
    await writeFile(
      path.join(root, 'models-verified.json'),
      JSON.stringify({ files: [image, video] }),
    );
    expect(await setup.status()).toMatchObject({ installed: false, files_done: 1, files_total: 2 });
    await writeFile(path.join(root, 'models', video.path), 'data');
    expect((await setup.status()).installed).toBe(true);
    await writeFile(path.join(root, 'runtime-ready.json'), JSON.stringify({ revision: 'old' }));
    expect((await setup.status()).installed).toBe(false);
  }));

it('reads runtime metadata from the first local release as an engine to set up again', () =>
  inRoot('setup-oldest-', async (root) => {
    // The first release nested each role's probe under `roles`, with no top-level GPU.
    const probe = {
      source: 'engine',
      python: 'python',
      gpu: 'NVIDIA GeForce RTX 5090',
      cuda: '12',
    };
    const ready = { revision: 'first', roles: { image: probe } };
    await writeFile(path.join(root, 'runtime-ready.json'), JSON.stringify(ready));
    expect((await new LocalSetup(resolvePaths(root), root).status()).installed).toBe(false);
    const runtime = new LocalRuntime(resolvePaths(root), root);
    await expect(runtime.installation()).rejects.toThrow('The local engine changed.');
  }));

it('picks models for the detected GPU and removes duplicates', () =>
  inRoot('setup-profile-', async (root) => {
    const setup = new LocalSetup(resolvePaths(root), root);
    const video = 'text_encoders/qwen3vl_32b_minimax_h3_nvfp4_awq.safetensors',
      image = 'diffusion_models/krea2_turbo_int8_convrot.safetensors';
    await writeFile(
      path.join(root, 'runtime-ready.json'),
      JSON.stringify({ revision: engineSpec().revision, gpu: 'NVIDIA GeForce RTX 5090' }),
    );
    const paths = modelFiles('NVIDIA GeForce RTX 5090').map((file) => file.path);
    expect(paths).toContain(video);
    expect(new Set(paths).size).toBe(paths.length);
    expect((await setup.status()).files_total).toBe(paths.length);
    await writeFile(
      path.join(root, 'runtime-ready.json'),
      JSON.stringify({ revision: engineSpec().revision, gpu: 'Fixture GPU' }),
    );
    const imageOnly = modelFiles('Fixture GPU').map((file) => file.path);
    expect(imageOnly).toContain(image);
    expect(imageOnly).not.toContain(video);
    expect((await setup.status()).files_total).toBe(imageOnly.length);
    // The manifest comes from the profile in hardware.json, not from a fixed list.
    expect(modelFiles('Fixture Profile GPU').map((file) => file.path)).toEqual(imageOnly);
  }));

it('runs every video setting on a GPU with a hardware profile', () =>
  workerFixture(async ({ local, request, job }) => {
    await local.enable(true);
    const video: GenerationRequest = {
      ...request,
      workflow: 'text-to-video',
      output: { size: '768p', aspect: '16:9', duration_seconds: 15 },
    };
    for (const steps of [10, 15, 20, 30] as const)
      for (const detail of ['standard', 'full'] as const)
        expect(local.supports({ ...video, steps, detail })).toBe(true);
    expect(local.claim(job(), { ...video, steps: 15, detail: 'full' })?.profile).toBe('h3-full-15');
  }));
it('offers images only on a GPU without a hardware profile and refreshes saved capabilities', () =>
  workerFixture(async ({ engine, db, paths, runtime, request, job, rewrite }) => {
    runtime.installation.mockResolvedValue({
      ...installation,
      gpu: 'NVIDIA Fixture GPU',
      vram_bytes: 48 * 1024 ** 3,
    });
    const local = new LocalWorker(db, paths, { runtime: engine });
    await local.enable(true);
    expect(local.get()?.workflows).toEqual(['text-to-image', 'image-to-image']);
    for (const size of ['image-480', 'image-768', '2mp', 'image-1440'] as const)
      for (const aspect of ['16:9', '9:16'] as const)
        expect(local.supports({ ...request, output: { size, aspect } })).toBe(true);
    expect(
      local.supports({
        ...request,
        workflow: 'image-to-image',
        output: { size: 'image-768', aspect: 'source' },
        references: [{ id: 'source', asset_id: 'asset', kind: 'image', role: 'source' }],
      }),
    ).toBe(true);
    for (const workflow of ['text-to-video', 'reference-to-video'] as const)
      expect(
        local.supports({
          ...request,
          workflow,
          output: { size: '480p', aspect: '16:9', duration_seconds: 5 },
        }),
      ).toBe(false);
    expect(local.claim(job(), request)?.profile).toBe('krea-turbo-int8-v1');
    rewrite({ ...local.get(), workflows: [] });
    const restored = new LocalWorker(db, paths, { runtime: engine });
    expect(restored.get()?.workflows).toEqual(['text-to-image', 'image-to-image']);
  }));
it('serializes setup and cleanup while preserving saved media and durable recovery data', () =>
  inRoot('local-setup-', async (root) => {
    const paths = resolvePaths(root);
    prepareStorage(paths);
    const managed = path.join(paths.data, 'local-worker');
    await mkdir(path.join(managed, 'models'), { recursive: true });
    await writeFile(path.join(managed, 'models', 'fixture'), 'download');
    const output = path.join(paths.data, 'media/outputs/keep.png'),
      receipt = path.join(paths.data, 'local-workspace/.seed/spool/keep.json');
    await mkdir(path.dirname(output), { recursive: true });
    await mkdir(path.dirname(receipt), { recursive: true });
    await writeFile(output, 'Library');
    await writeFile(receipt, 'receipt');
    const setup = new LocalSetup(paths, managed);
    const release = await localLease(managed);
    try {
      await expect(setup.cleanup('all')).rejects.toThrow('in use');
      expect(await readFile(path.join(managed, 'models', 'fixture'), 'utf8')).toBe('download');
    } finally {
      await release();
    }
    await setup.cleanup('all');
    expect(await readFile(output, 'utf8')).toBe('Library');
    expect(await readFile(receipt, 'utf8')).toBe('receipt');
    await expect(readFile(path.join(managed, 'models', 'fixture'))).rejects.toMatchObject({
      code: 'ENOENT',
    });
    expect((await setup.status()).installed).toBe(false);
  }));

it('reports interrupted setup after restart without downloading or starting an engine', () =>
  inRoot('setup-restart-', async (root) => {
    await writeFile(
      path.join(root, 'setup-status.json'),
      JSON.stringify({ state: 'running', phase: 'Downloading' }),
    );
    const setup = new LocalSetup(resolvePaths(root), root);
    expect(await setup.status()).toMatchObject({
      state: 'failed',
      installed: false,
      phase: 'Setup interrupted',
    });
  }));

it('refuses redirected cleanup targets before deleting any installation files', () =>
  inRoot('setup-redirect-', async (root) => {
    const managed = path.join(root, 'managed'),
      outside = path.join(root, 'saved');
    await mkdir(managed);
    await mkdir(outside);
    await mkdir(path.join(managed, 'models'));
    await writeFile(path.join(managed, 'models', 'keep'), 'model');
    await writeFile(path.join(outside, 'keep'), 'Library');
    await symlink(
      outside,
      path.join(managed, 'image'),
      process.platform === 'win32' ? 'junction' : 'dir',
    );
    const setup = new LocalSetup(resolvePaths(root), managed);
    await expect(setup.cleanup('all')).rejects.toThrow('redirected');
    expect(await readFile(path.join(managed, 'models', 'keep'), 'utf8')).toBe('model');
    expect(await readFile(path.join(outside, 'keep'), 'utf8')).toBe('Library');
  }));

type Options = Parameters<typeof prepareLocalAdapters>[0];
type Spawn = NonNullable<Parameters<typeof prepareLocalAdapters>[1]>;
async function fixture(run: (options: Options, source: LoraSourceManifest) => Promise<void>) {
  const { root, paths } = tempStudio('adapter-process-');
  writeFileSync(
    path.join(paths.config, 'credentials.json'),
    JSON.stringify({ civitaiKey: 'fixture-private-token' }),
  );
  const sha256 = 'a'.repeat(64),
    source: LoraSourceManifest = {
      id: 'a',
      name: 'Fixture',
      revision: sha256,
      sha256,
      route: 'image',
      path: `loras/seed-${sha256}.safetensors`,
      url: 'https://civitai.com/api/download/models/2?fileId=3',
      size_bytes: 100,
      source: {
        provider: 'civitai',
        model_id: 1,
        version_id: 2,
        file_id: 3,
        url: 'https://civitai.com/api/download/models/2',
        sha256,
        size_bytes: 100,
      },
    };
  try {
    const workspace = path.join(root, 'workspace');
    const options = { python: process.execPath, packageRoot: root, workspace, paths };
    await run({ ...options, sources: [source] }, source);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}
const processFixture =
  (code: string) => (python: string, _args: string[], options: SpawnOptionsWithoutStdio) =>
    spawn(
      python,
      [
        '-e',
        `
  let input='';process.stdin.on('data',c=>input+=c);process.stdin.on('end',()=>{
    const body=JSON.parse(input);const emit=x=>process.stdout.write(JSON.stringify(x)+'\\n');${code}
  });`,
      ],
      options,
    );
it('passes credentials only through stdin, reports progress and verifies every selected adapter', () =>
  fixture(async (options) => {
    const progress = vi.fn<(progress: AdapterProgress) => void>();
    const result = await prepareLocalAdapters(
      { ...options, onProgress: progress },
      processFixture(`
    if(body.credentials.civitaiApiToken!=='fixture-private-token'||JSON.stringify(process.env).includes('fixture-private-token'))process.exit(2);
    if(!body.merge_adapters)process.exit(3);
    const item=body.entries[0];emit({path:item.path,state:'downloading',bytes_done:50});
    emit({path:item.path,state:'ready',ready:true});
    emit({complete:true,installed_loras:[{filename:item.path.slice(6),sha256:item.sha256,routes:['image']}]});`),
    );
    expect(result).toHaveLength(1);
    expect(progress.mock.calls.map((call) => call[0].bytes_done)).toContain(50);
    expect(progress.mock.lastCall![0].bytes_done).toBe(100);
  }));
it('prepares one file for both video routes', () =>
  fixture(async (options, source) => {
    const fl = { ...source, route: 'fl' as const },
      ref = { ...fl, id: 'b', route: 'ref' as const };
    const inventory = await prepareLocalAdapters(
      { ...options, sources: [fl, ref] },
      processFixture(`
    const item=body.entries[0];if(body.entries.length!==1||item.routes.join()!=='fl,ref')process.exit(4);
    emit({path:item.path,state:'ready',ready:true});
    emit({complete:true,installed_loras:[{filename:item.path.slice(6),sha256:item.sha256,routes:item.routes}]});`),
    );
    expect(inventory[0]!.routes).toEqual(['fl', 'ref']);
  }));
it('reports download failures without leaking provider diagnostics or accepting partial inventories', () =>
  fixture(async (options) => {
    await expect(
      prepareLocalAdapters(
        options,
        processFixture(
          `emit({path:body.entries[0].path,state:'needs_source',http_status:401,diagnostic_error:'fixture-private-token'});`,
        ),
      ),
    ).rejects.toThrow('HTTP 401');
    await expect(
      prepareLocalAdapters(options, processFixture(`emit({complete:true,installed_loras:[]});`)),
    ).rejects.toThrow('every selected LoRA');
  }));
it('cancels the CPU download and waits for process exit', () =>
  fixture(async (options) => {
    const controller = new AbortController();
    let child: ChildProcessWithoutNullStreams | undefined;
    const pending = prepareLocalAdapters(
      { ...options, signal: controller.signal },
      (python, args, opts) => {
        const started = processFixture('setInterval(()=>{},1000);')(python, args, opts);
        child = started;
        controller.abort();
        return started;
      },
    );
    await expect(pending).rejects.toThrow('cancelled');
    expect(child?.exitCode !== null || child?.signalCode !== null).toBe(true);
  }));
it('does not launch a downloader when credentials are unreadable or sources are unpinned', () =>
  fixture(async (options, source) => {
    const launch = vi.fn<Spawn>();
    writeFileSync(path.join(options.paths.config, 'credentials.json'), 'invalid');
    await expect(prepareLocalAdapters(options, launch)).rejects.toThrow('credentials');
    expect(launch).not.toHaveBeenCalled();
    source.path = '../adapter';
    await expect(prepareLocalAdapters(options, launch)).rejects.toThrow('pinned');
    expect(launch).not.toHaveBeenCalled();
  }));
it('does not launch a downloader for a source with an unknown route', () =>
  fixture(async (options, source) => {
    const launch = vi.fn<Spawn>();
    Object.assign(source, { route: 'video' });
    await expect(prepareLocalAdapters(options, launch)).rejects.toThrow('pinned');
    expect(launch).not.toHaveBeenCalled();
  }));
it('runs setup when the script is started directly, on every supported Node release', async () => {
  // Node before 24.2 has no import.meta.main, so the script compares its entry point instead.
  const script = path.resolve('scripts/setup-local-worker.ts');
  await expect(promisify(execFile)(process.execPath, [script, 'unknown'])).rejects.toThrow(
    'Use runtime or models.',
  );
});

it('releases idle models after queued work has a chance to claim the GPU', () =>
  workerFixture(async ({ local, runtime, request, job }) => {
    await local.enable(true);
    const first = job(),
      next = job();
    const ready = vi.fn();
    local.onReady = ready;
    local.claim(first, request);
    await local.tick();
    await local.tick();
    expect(ready).toHaveBeenCalledOnce();
    local.complete(first);
    expect(local.claim(next, request)?.current_job_id).toBe(next);
    await local.releaseIdleModels();
    expect(runtime.unloadModels).not.toHaveBeenCalled();
    local.complete(next);
    const release = deferred<boolean>();
    runtime.unloadModels.mockImplementationOnce(() => release.promise);
    const releasing = local.releaseIdleModels();
    expect(local.claim(job(), request)).toBeNull();
    release.resolve(false);
    await releasing;
    await local.releaseIdleModels();
    await local.releaseIdleModels();
    expect(runtime.unloadModels).toHaveBeenCalledTimes(2);
    expect(runtime.stop).not.toHaveBeenCalled();
    expect(local.get()?.state).toBe('ready');
  }));
