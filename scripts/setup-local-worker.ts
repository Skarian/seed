/** Explicit native Windows setup and the installation lease. Never run at application startup. */
import { createReadStream, existsSync, readFileSync, realpathSync } from 'node:fs';
import { mkdir, readFile, writeFile, rename, stat, realpath } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { spawn, type SpawnOptions } from 'node:child_process';
import { createServer } from 'node:net';
import { pipeline } from 'node:stream/promises';
import path from 'node:path';
import { Type, type Static } from 'typebox';
import { Value } from 'typebox/value';
import spec from '../worker/engine.json' with { type: 'json' };
import hardware from '../worker/hardware.json' with { type: 'json' };
import imageModels from '../worker/models-image.json' with { type: 'json' };
import qwen from '../worker/qwen-model.json' with { type: 'json' };

/** This file, which the server runs as the setup process. */
export const setupScript = import.meta.filename;
const Probe = Type.Object({
  base_python: Type.String(),
  torch: Type.String(),
  gpu: Type.String(),
  vram_bytes: Type.Number(),
  gpu_uuid: Type.String(),
  device_count: Type.Number(),
  kitchen: Type.String(),
  aimdo: Type.String(),
});
/** `runtime-ready.json`: the installed engine and the GPU it was probed on. */
export const LocalInstallation = Type.Object({
  revision: Type.String(),
  source: Type.String(),
  python: Type.String(),
  ...Probe.properties,
});
export type LocalInstallation = Static<typeof LocalInstallation>;

const ModelManifest = Type.Array(
  Type.Object({
    path: Type.String(),
    url: Type.String(),
    size: Type.Number(),
    sha256: Type.String(),
  }),
);
/** The model manifest a hardware profile names, from the worker directory beside this script. */
function profileModels(name: string) {
  const file = path.join(import.meta.dirname, '../worker', name);
  let value: unknown;
  try {
    value = JSON.parse(readFileSync(file, 'utf8'));
  } catch (error) {
    throw Error(`The model manifest ${name} is missing or unreadable.`, { cause: error });
  }
  if (!Value.Check(ModelManifest, value)) throw Error(`The model manifest ${name} is damaged.`);
  return value;
}
/** Every model file for `gpu`, or for the first hardware profile when no GPU is known yet. */
export function modelFiles(gpu?: string) {
  const profile =
    gpu === undefined ? hardware[0] : hardware.find((item) => new RegExp(item.gpu, 'i').test(gpu));
  const video = profile ? profileModels(profile.manifest) : [];
  const base = `https://huggingface.co/${qwen.repository}/resolve/${qwen.revision}/`;
  const edit = qwen.files.map((file) => ({ ...file, url: base + file.path }));
  const files = [...imageModels, ...video, ...edit];
  return [...new Map(files.map((file) => [file.path, file])).values()];
}

/** An OS-owned lease: crashes release it without stale-file reclamation. */
export async function localLease(root: string) {
  const canonical = (await realpath(root)).toLowerCase();
  const key = createHash('sha256').update(canonical).digest('hex');
  const address =
    process.platform === 'win32'
      ? '\\\\.\\pipe\\seed-local-' + key
      : path.join(root, '.lease.sock');
  const server = createServer((socket) => socket.destroy());
  try {
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject);
      server.listen({ path: address, exclusive: true }, resolve);
    });
  } catch (error) {
    const code = error instanceof Error && 'code' in error ? error.code : undefined;
    if (code === 'EADDRINUSE' || code === 'EACCES')
      throw Error(
        'This local installation is in use by another setup or worker. Stop it before continuing.',
        { cause: error },
      );
    throw error;
  }
  server.unref();
  return () =>
    new Promise<void>((resolve, reject) =>
      server.close((error) => (error ? reject(error) : resolve())),
    );
}

const repo = path.resolve(import.meta.dirname, '..');
const root = path.resolve(process.env.SEED_LOCAL_ROOT || path.join(repo, '.local/local-worker'));
const env = {
  ...process.env,
  UV_CACHE_DIR: path.join(root, 'cache/uv'),
  UV_PYTHON_INSTALL_DIR: path.join(root, 'python'),
  UV_LINK_MODE: 'hardlink',
  PYTHONUNBUFFERED: '1',
};
const log = (data: object) =>
  console.log(JSON.stringify({ at: new Date().toISOString(), ...data }));
/** Runs `command`, resolving with its stdout when `options.stdio` pipes it. */
function run(command: string, args: string[], options: SpawnOptions = {}) {
  return new Promise<string>((resolve, reject) => {
    const child = spawn(command, args, {
      cwd: repo,
      env,
      windowsHide: true,
      stdio: 'inherit',
      ...options,
    });
    let output = '';
    child.stdout?.on('data', (chunk: Buffer) => (output += chunk.toString()));
    child.on('error', reject);
    child.on('exit', (code, signal) =>
      code === 0
        ? resolve(output)
        : reject(Error(path.basename(command) + ' exited ' + (signal ?? code))),
    );
  });
}
async function sha256(file: string) {
  const hash = createHash('sha256');
  await pipeline(createReadStream(file), hash);
  return hash.digest('hex');
}
async function acquire(url: string, file: string, expectedHash: string, expectedSize?: number) {
  await mkdir(path.dirname(file), { recursive: true });
  if (existsSync(file)) {
    if (
      (!expectedSize || (await stat(file)).size === expectedSize) &&
      (await sha256(file)) === expectedHash
    ) {
      log({ verified: path.basename(file), cached: true });
      return;
    }
    throw Error('Existing file failed verification: ' + file);
  }
  const partial = file + '.part';
  log({ downloading: path.basename(file), bytes: expectedSize ?? null });
  const retry = ['--retry', '5', '--retry-delay', '3', '--connect-timeout', '30'];
  const output = ['--continue-at', '-', '--output', partial, url];
  await run('curl.exe', ['--fail', '--location', '--silent', '--show-error', ...retry, ...output]);
  if (expectedSize && (await stat(partial)).size !== expectedSize)
    throw Error('Download size mismatch: ' + file);
  const actual = await sha256(partial);
  if (actual !== expectedHash) throw Error('Download checksum mismatch: ' + file);
  await rename(partial, file);
  log({ verified: path.basename(file), sha256: actual });
}
async function expand(archive: string, destination: string) {
  await mkdir(destination, { recursive: true });
  // Paths are passed through environment values, never interpolated as shell code.
  const command =
    'Expand-Archive -LiteralPath $env:SEED_ARCHIVE -DestinationPath $env:SEED_EXTRACT -Force';
  await run('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', command], {
    env: { ...env, SEED_ARCHIVE: archive, SEED_EXTRACT: destination },
  });
}
async function models() {
  const ready: unknown = JSON.parse(await readFile(path.join(root, 'runtime-ready.json'), 'utf8'));
  if (!Value.Check(LocalInstallation, ready)) throw Error('Set up the native runtime first.');
  const entries = modelFiles(ready.gpu);
  const totalBytes = entries.reduce((n, file) => n + file.size, 0);
  log({ modelFiles: entries.length, totalBytes, root });
  // Two streaming transfers; hash verification runs before each file becomes usable.
  const pending = [...entries];
  // Keep the installation lease until both transfer workers have stopped,
  // including when one download or checksum fails first.
  const transfers = await Promise.allSettled(
    [0, 1].map(async () => {
      for (let entry = pending.shift(); entry; entry = pending.shift())
        await acquire(entry.url, path.join(root, 'models', entry.path), entry.sha256, entry.size);
    }),
  );
  const failed = transfers.find((result) => result.status === 'rejected');
  if (failed) throw failed.reason;
  await writeFile(
    path.join(root, 'models-verified.json'),
    JSON.stringify({ at: new Date().toISOString(), files: entries }, null, 2),
  );
}
async function runtime() {
  const uvArchive = path.join(root, 'downloads/uv-' + spec.uv.version + '.zip');
  await acquire(spec.uv.url, uvArchive, spec.uv.sha256);
  const uvDirectory = path.join(root, 'tools');
  const uv = path.join(uvDirectory, 'uv.exe');
  if (!existsSync(uv)) await expand(uvArchive, uvDirectory);
  await run(uv, ['python', 'install', spec.python, '--no-bin', '--no-registry']);
  const { revision, sha256: digest } = spec.comfyui;
  const engine = path.join(root, 'engine');
  const source = path.join(engine, 'ComfyUI-' + revision);
  const archive = path.join(root, 'downloads/ComfyUI-' + revision + '.zip');
  await acquire('https://codeload.github.com/Comfy-Org/ComfyUI/zip/' + revision, archive, digest);
  if (!existsSync(path.join(source, 'main.py'))) await expand(archive, engine);
  const venv = path.join(engine, 'venv');
  const python = path.join(venv, 'Scripts/python.exe');
  if (!existsSync(python)) await run(uv, ['venv', venv, '--python', spec.python]);
  const index = ['--extra-index-url', spec.torch_index, '--index-strategy', 'unsafe-best-match'];
  const lock = path.join(repo, 'worker/requirements-windows.lock');
  await run(uv, ['pip', 'sync', '--python', python, ...index, '--require-hashes', lock]);
  const script =
    "import json,torch,sys,importlib.metadata as m; p=torch.cuda.get_device_properties(0); print(json.dumps({'base_python':sys._base_executable,'torch':torch.__version__,'gpu':p.name,'vram_bytes':p.total_memory,'gpu_uuid':str(p.uuid),'device_count':torch.cuda.device_count(),'kitchen':m.version('comfy-kitchen'),'aimdo':m.version('comfy-aimdo')}))";
  const probe: unknown = JSON.parse(
    await run(python, ['-c', script], { stdio: ['ignore', 'pipe', 'inherit'] }),
  );
  if (
    !Value.Check(Probe, probe) ||
    probe.device_count !== 1 ||
    probe.torch !== spec.packages.torch ||
    probe.kitchen !== spec.packages['comfy-kitchen'] ||
    probe.aimdo !== spec.packages['comfy-aimdo']
  )
    throw Error('Runtime probe does not match the pinned single-GPU environment.');
  const readyFile = path.join(root, 'runtime-ready.json');
  const ready: LocalInstallation = { revision: spec.revision, source, python, ...probe };
  await writeFile(readyFile + '.tmp', JSON.stringify(ready, null, 2));
  await rename(readyFile + '.tmp', readyFile);
  log({ ready: true, ...ready });
}

// Node before 24.2 has no import.meta.main, so compare the entry point with this file.
if (process.argv[1] && realpathSync(process.argv[1]) === import.meta.filename) {
  const mode = process.argv[2] || 'runtime';
  if (mode !== 'runtime' && mode !== 'models') throw Error('Use runtime or models.');
  if (process.platform !== 'win32') throw Error('Local setup currently targets Windows.');
  await mkdir(root, { recursive: true });
  const release = await localLease(root);
  // A coordinator owns this pipe; its disappearance stops the complete setup
  // tree, including curl and uv. Standalone maintainer setup has no such pipe.
  if (process.env.SEED_SETUP_PARENT) {
    process.stdin.resume();
    process.stdin.once('end', () => {
      spawn('taskkill', ['/PID', String(process.pid), '/T', '/F'], {
        windowsHide: true,
        stdio: 'ignore',
      });
    });
  }
  try {
    await (mode === 'models' ? models() : runtime());
  } finally {
    await release();
    process.stdin.pause();
  }
  log({ complete: mode });
}
