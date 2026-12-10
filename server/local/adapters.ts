import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { mkdir } from 'node:fs/promises';
import type { LoraSourceManifest } from '../../shared/loras.js';
import type { StudioPaths } from '../core/storage.js';
import { credential } from '../core/credential-store.js';

export type AdapterInventory = Array<{ filename: string; sha256: string; routes: string[] }>;
export type AdapterProgress = { phase: string; bytes_done: number; bytes_total: number };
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
  options: Parameters<typeof spawn>[2],
) => ChildProcessWithoutNullStreams;

/** The parent environment without credentials, for local helper processes. */
export const childEnvironment = () =>
  Object.fromEntries(
    Object.entries(process.env).filter(
      ([key]) => !/(KEY|TOKEN|SECRET|PASSWORD)/i.test(key) && !key.startsWith('T3_'),
    ),
  );
/** CPU-only transfer process. It uses the cloud worker's pinned, resumable downloader. */
export async function prepareLocalAdapters(
  options: Options,
  spawnProcess: Spawn = spawn as Spawn,
): Promise<AdapterInventory> {
  const { sources, signal } = options;
  if (!sources.length) return [];
  signal?.throwIfAborted();
  type Entry = { path: string; url: string; sha256: string; size: number; routes: string[] };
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
    const location = new URL(url);
    if (
      location.protocol !== 'https:' ||
      location.host !== 'civitai.com' ||
      location.username ||
      location.password ||
      location.hash ||
      !/^\/api\/download\/models\/\d+$/.test(location.pathname) ||
      [...location.searchParams.keys()].join(',') !== 'fileId' ||
      !/^\d+$/.test(location.searchParams.get('fileId') ?? '')
    )
      throw Error('This LoRA needs an exact Civitai file source. Update it in Admin.');
    const prior = entries.get(file);
    if (prior && (prior.url !== url || prior.size !== size))
      throw Error('Conflicting LoRA file sources. Update them in Admin.');
    const routes = [...new Set([...(prior?.routes ?? []), route])];
    entries.set(file, { path: file, url, sha256, size, routes });
  }
  await mkdir(options.workspace, { recursive: true });
  const token = credential(options.paths, 'civitaiKey');
  signal?.throwIfAborted();
  const files = new Map<string, any>();
  const total = [...entries.values()].reduce((sum, item) => sum + item.size, 0);
  const report = (phase: string) =>
    options.onProgress?.({
      phase,
      bytes_total: total,
      bytes_done: [...entries.values()].reduce((sum, { path: file, size }) => {
        const state = files.get(file),
          done = state?.ready ? size : Number(state?.bytes_done) || 0;
        return sum + Math.max(0, Math.min(size, done));
      }, 0),
    });
  report('Checking selected LoRAs');
  const child = spawnProcess(options.python, ['-m', 'worker.download_process'], {
    cwd: options.packageRoot,
    windowsHide: true,
    stdio: ['pipe', 'pipe', 'pipe'],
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
          const value = JSON.parse(line);
          if (value.path && entries.has(value.path)) {
            files.set(value.path, value);
            const source = sources.find((item) => item.path === value.path)!;
            report(
              `${value.state === 'downloading' ? 'Downloading' : value.state === 'ready' ? 'Ready:' : 'Checking'} ${source.name}`,
            );
            if (value.state === 'needs_source')
              failure = `Could not download or verify ${source.name}${value.http_status ? ` (HTTP ${value.http_status})` : ''}. Check the Civitai key and source in Admin, then retry the download.`;
          }
          if (value.error && !value.path)
            failure =
              'The local LoRA download stopped. Check credentials, source access and disk space, then retry the download.';
          if (value.complete === true && Array.isArray(value.installed_loras))
            inventory = value.installed_loras;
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
            item.routes?.includes(source.route),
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
