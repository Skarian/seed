import { spawn } from 'node:child_process';
import type { ChildProcessWithoutNullStreams, SpawnOptionsWithoutStdio } from 'node:child_process';
import { mkdir } from 'node:fs/promises';
import { Type, type Static } from 'typebox';
import { Value } from 'typebox/value';
import type { LoraSourceManifest } from '../../shared/loras.js';
import type { StudioPaths } from '../core/storage.js';
import { credential } from '../core/credential-store.js';

const InventoryItem = Type.Object({
  filename: Type.String(),
  sha256: Type.String(),
  routes: Type.Array(Type.String()),
});
export type AdapterInventory = Static<typeof InventoryItem>[];
export type AdapterProgress = { phase: string; bytes_done: number; bytes_total: number };
/** One line from worker/download_process.py: a file's progress, a failure or the result. */
const Message = Type.Object({
  path: Type.Optional(Type.String()),
  state: Type.Optional(Type.String()),
  ready: Type.Optional(Type.Boolean()),
  bytes_done: Type.Optional(Type.Number()),
  http_status: Type.Optional(Type.Union([Type.Number(), Type.Null()])),
  error: Type.Optional(Type.Unknown()),
  complete: Type.Optional(Type.Boolean()),
  installed_loras: Type.Optional(Type.Array(InventoryItem)),
});
type Message = Static<typeof Message>;
type Options = {
  python: string;
  workspace: string;
  packageRoot: string;
  paths: StudioPaths;
  sources: LoraSourceManifest[];
  signal?: AbortSignal;
  onProgress?: (progress: AdapterProgress) => void;
};
type Spawn = (
  python: string,
  args: string[],
  options: SpawnOptionsWithoutStdio,
) => ChildProcessWithoutNullStreams;
type Entry = { path: string; url: string; sha256: string; size: number; routes: string[] };

/** The parent environment without credentials, for local helper processes. */
export const childEnvironment = () =>
  Object.fromEntries(
    Object.entries(process.env).filter(
      ([key]) => !/(KEY|TOKEN|SECRET|PASSWORD)/i.test(key) && !key.startsWith('T3_'),
    ),
  );
/** Whether `url` names exactly one Civitai file, with nothing that could redirect or leak. */
function civitaiFile(url: string) {
  const location = new URL(url);
  return (
    location.protocol === 'https:' &&
    location.host === 'civitai.com' &&
    !location.username &&
    !location.password &&
    !location.hash &&
    /^\/api\/download\/models\/\d+$/.test(location.pathname) &&
    [...location.searchParams.keys()].join(',') === 'fileId' &&
    /^\d+$/.test(location.searchParams.get('fileId') ?? '')
  );
}
/** The files to transfer: each pinned Civitai source once, with every route it serves. */
function transferEntries(sources: LoraSourceManifest[]) {
  const entries = new Map<string, Entry>();
  for (const { sha256, revision, route, path: file, size_bytes: size, url } of sources) {
    const sized = Number.isSafeInteger(size) && size > 0 && size <= 8 * 1024 ** 3;
    if (
      !/^[a-f0-9]{64}$/.test(sha256) ||
      revision !== sha256 ||
      !['image', 'fl', 'ref'].includes(route) ||
      file !== `loras/seed-${sha256}.safetensors` ||
      !sized
    )
      throw Error('This LoRA needs a valid pinned source. Update it in Admin.');
    if (!civitaiFile(url))
      throw Error('This LoRA needs an exact Civitai file source. Update it in Admin.');
    const prior = entries.get(file);
    if (prior && (prior.url !== url || prior.size !== size))
      throw Error('Conflicting LoRA file sources. Update them in Admin.');
    const routes = [...new Set([...(prior?.routes ?? []), route])];
    entries.set(file, { path: file, url, sha256, size, routes });
  }
  return entries;
}
/** CPU-only transfer process. It uses the cloud worker's pinned, resumable downloader. */
export async function prepareLocalAdapters(
  options: Options,
  spawnProcess: Spawn = spawn,
): Promise<AdapterInventory> {
  const { sources, signal } = options;
  if (!sources.length) return [];
  signal?.throwIfAborted();
  const entries = transferEntries(sources);
  await mkdir(options.workspace, { recursive: true });
  const token = credential(options.paths, 'civitaiKey');
  signal?.throwIfAborted();
  const files = new Map<string, Message>();
  const total = [...entries.values()].reduce((sum, item) => sum + item.size, 0);
  const report = (phase: string) =>
    options.onProgress?.({
      phase,
      bytes_total: total,
      bytes_done: [...entries.values()].reduce((sum, { path: file, size }) => {
        const state = files.get(file),
          done = state?.ready ? size : (state?.bytes_done ?? 0);
        return sum + Math.max(0, Math.min(size, done));
      }, 0),
    });
  report('Checking selected LoRAs');
  const child = spawnProcess(options.python, ['-m', 'worker.download_process'], {
    cwd: options.packageRoot,
    windowsHide: true,
    env: { ...childEnvironment(), PYTHONPATH: options.packageRoot, PYTHONUNBUFFERED: '1' },
  });
  return await new Promise<AdapterInventory>((resolve, reject) => {
    let buffer = '',
      inventory: AdapterInventory | undefined,
      failure: string | undefined,
      aborted = false;
    const abort = () => {
      aborted = true;
      child.kill();
    };
    signal?.addEventListener('abort', abort, { once: true });
    if (signal?.aborted) abort();
    child.stdin.on('error', () => {});
    child.stderr.resume(); // Never forward provider URLs or credentials into UI/logs.
    child.on('error', () => {
      signal?.removeEventListener('abort', abort);
      reject(Error('The local LoRA downloader could not start. Check local setup.'));
    });
    /** Records a file's progress; returns the failure a message reports, if any. */
    const receive = (message: Message) => {
      const { path: file, state, http_status: status } = message;
      const source = file && entries.has(file) && sources.find((item) => item.path === file);
      if (source) {
        files.set(source.path, message);
        const verb =
          state === 'downloading' ? 'Downloading' : state === 'ready' ? 'Ready:' : 'Checking';
        report(`${verb} ${source.name}`);
        if (state === 'needs_source')
          return `Could not download or verify ${source.name}${status ? ` (HTTP ${status})` : ''}. Check the Civitai key and source in Admin, then retry the download.`;
      }
      if (message.error && !file)
        return 'The local LoRA download stopped. Check credentials, source access and disk space, then retry the download.';
      return undefined;
    };
    child.stdout.on('data', (chunk: Buffer) => {
      buffer += chunk.toString();
      if (buffer.length > 1024 * 1024) {
        failure = 'Invalid response from the local LoRA downloader.';
        child.kill();
        return;
      }
      let end: number;
      while ((end = buffer.indexOf('\n')) >= 0) {
        const line = buffer.slice(0, end);
        buffer = buffer.slice(end + 1);
        try {
          const message: unknown = JSON.parse(line);
          if (!Value.Check(Message, message)) throw Error('Unexpected downloader message.');
          failure = receive(message) ?? failure;
          if (message.complete === true && message.installed_loras)
            inventory = message.installed_loras;
        } catch {
          failure = 'Invalid response from the local LoRA downloader.';
          child.kill();
        }
      }
    });
    child.on('close', (code) => {
      signal?.removeEventListener('abort', abort);
      const verified = sources.every((source) =>
        inventory?.some(
          (item) =>
            item.sha256 === source.sha256 &&
            item.filename === `seed-${source.sha256}.safetensors` &&
            item.routes.includes(source.route),
        ),
      );
      const error = aborted
        ? 'LoRA download cancelled. Downloaded files are kept for the next attempt.'
        : code !== 0 || !inventory || failure
          ? (failure ?? 'LoRA preparation did not finish. Retry the download.')
          : !verified && 'The downloader did not verify every selected LoRA. Retry the download.';
      if (error || !inventory) {
        reject(Error(error || 'LoRA preparation did not finish. Retry the download.'));
        return;
      }
      report('Selected LoRAs are ready');
      resolve(inventory);
    });
    child.stdin.end(
      JSON.stringify({
        workspace: options.workspace,
        entries: [...entries.values()],
        merge_adapters: true,
        credentials: { civitaiApiToken: token },
      }) + '\n',
    );
  });
}
