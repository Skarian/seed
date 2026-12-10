import { fileDigest } from '../core/runtime.js';
import { statSync } from 'node:fs';
import { mkdir, open, rename, statfs, unlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import type { ModelSource } from './contracts.js';
import { errorCode, type StudioPaths } from '../core/storage.js';
import type { WorkerConnection } from './connection.js';
import { PoolError } from './errors.js';
import { idleTimer } from './transfer.js';

const writers = new Map<string, Promise<void>>();
function fault(message: string, code = 'model_transfer_failed', retryable = true) {
  const action =
    code === 'model_access_denied'
      ? 'Update credentials'
      : code === 'local_storage_full'
        ? 'Free local storage'
        : retryable
          ? 'Retry transfer'
          : 'Check worker release';
  return new PoolError({ code, message, retryable, action });
}
const corrupt = (message: string) => fault(message, 'model_integrity_failed', false);

/** Base weights only. Neither adapters nor mutable model URLs enter the PC relay. */
export function validateBaseModel(item: ModelSource) {
  const url = new URL(item.url),
    [owner, repository, resolve, revision, ...files] = url.pathname.slice(1).split('/');
  if (
    item.routes !== undefined ||
    !/^(diffusion_models|text_encoders|vae)\/[A-Za-z0-9_][A-Za-z0-9_.-]*$/.test(item.path) ||
    !/^[a-f0-9]{64}$/.test(item.sha256) ||
    !Number.isSafeInteger(item.size) ||
    item.size < 1 ||
    item.size > 100 * 1024 ** 3 ||
    url.origin !== 'https://huggingface.co' ||
    url.username ||
    url.password ||
    url.search ||
    url.hash ||
    resolve !== 'resolve' ||
    !/^[a-f0-9]{40}$/.test(revision ?? '') ||
    ![owner, repository].every((x) => /^[A-Za-z0-9][A-Za-z0-9_.-]*$/.test(x ?? '')) ||
    !files.length ||
    files.some((x) => !/^[A-Za-z0-9_][A-Za-z0-9_.-]*$/.test(x) || x === '.' || x === '..')
  )
    throw fault(
      'Only pinned Hugging Face base models can be transferred through this PC.',
      'invalid_base_model',
      false,
    );
}

const length = (file: string) => statSync(file, { throwIfNoEntry: false })?.size ?? 0;
const matches = async (file: string, item: ModelSource, signal?: AbortSignal) =>
  length(file) === item.size && (await fileDigest(file, signal)) === item.sha256;
const reset = (file: string) => writeFile(file, '', { mode: 0o600 });
function waitFor(task: Promise<void>, signal?: AbortSignal) {
  if (!signal) return task;
  signal.throwIfAborted();
  return new Promise<void>((resolve, reject) => {
    const cancel = () => reject(signal.reason);
    signal.addEventListener('abort', cancel, { once: true });
    task.then(resolve, reject).finally(() => signal.removeEventListener('abort', cancel));
  });
}

/** The pinned model's cached copy, or how many bytes of a partial copy can resume. */
async function cached(item: ModelSource, target: string, partial: string, signal?: AbortSignal) {
  if (await matches(target, item, signal)) return true;
  if (length(target) > 0) await unlink(target);
  const offset = length(partial);
  if (offset === item.size && (await matches(partial, item, signal))) {
    await rename(partial, target);
    return true;
  }
  if (offset < item.size) return offset;
  await reset(partial);
  return 0;
}
const huggingFace = (url: URL) =>
  url.protocol === 'https:' &&
  !url.username &&
  !url.password &&
  !url.port &&
  !url.hash &&
  (url.hostname === 'huggingface.co' ||
    url.hostname.endsWith('.huggingface.co') ||
    url.hostname.endsWith('.hf.co'));
/** Requests the model from `offset`, following at most five Hugging Face redirects. */
async function request(
  item: ModelSource,
  offset: number,
  token: string,
  signal: AbortSignal,
  touch: () => void,
) {
  let url = item.url;
  for (let redirect = 0; redirect < 6; redirect++) {
    signal.throwIfAborted();
    touch();
    const host = new URL(url);
    if (!huggingFace(host))
      throw fault(
        'The model source returned an unsupported download address.',
        'invalid_model_redirect',
        false,
      );
    const response = await fetch(url, {
      redirect: 'manual',
      signal,
      headers: {
        ...(offset ? { Range: `bytes=${offset}-` } : {}),
        ...(token && host.origin === 'https://huggingface.co'
          ? { Authorization: 'Bearer ' + token }
          : {}),
      },
    });
    touch();
    if (![301, 302, 303, 307, 308].includes(response.status)) return response;
    const location = response.headers.get('Location');
    await response.body?.cancel();
    if (!location) throw fault('The model source returned an incomplete download address.');
    url = new URL(location, url).href;
  }
  throw fault('The model source redirected too many times.');
}
/** The response body to write, and the offset it starts at. */
async function accepted(response: Response, item: ModelSource, offset: number) {
  if (![200, 206].includes(response.status) || !response.body) {
    await response.body?.cancel();
    const auth = [401, 403].includes(response.status);
    throw fault(
      auth
        ? 'Hugging Face rejected the model download. Check its access and your Admin credential.'
        : `Model download failed (HTTP ${response.status}).`,
      auth ? 'model_access_denied' : 'model_source_unavailable',
      !auth,
    );
  }
  const start = response.status === 200 ? 0 : offset;
  const announced = response.headers.get('Content-Length');
  const problem =
    response.status === 206 &&
    response.headers.get('Content-Range') !== `bytes ${start}-${item.size - 1}/${item.size}`
      ? 'The model source returned an invalid resume range.'
      : announced !== null && Number(announced) !== item.size - start
        ? 'The model source returned an unexpected file size.'
        : undefined;
  if (problem) {
    await response.body.cancel();
    throw corrupt(problem);
  }
  return { body: response.body, start };
}
/** Appends the body to the partial file and returns the bytes it then holds. */
async function append(
  body: ReadableStream<Uint8Array>,
  partial: string,
  offset: number,
  size: number,
  touch: () => void,
) {
  const file = await open(partial, offset ? 'a' : 'w', 0o600);
  let written = offset;
  try {
    for await (const chunk of body) {
      touch();
      written += chunk.length;
      if (written > size) throw corrupt('The downloaded model exceeded its pinned size.');
      await file.writeFile(chunk);
    }
    await file.sync();
  } finally {
    await file.close();
  }
  return written;
}
async function acquire(item: ModelSource, directory: string, token: string, signal?: AbortSignal) {
  const target = path.join(directory, item.sha256 + '.safetensors'),
    partial = target + '.part';
  await mkdir(directory, { recursive: true, mode: 0o700 });
  const offset = await cached(item, target, partial, signal);
  if (offset === true) return target;
  const disk = await statfs(directory, { bigint: true });
  if (disk.bavail * disk.bsize < BigInt(item.size - offset) + 128n * 1024n * 1024n)
    throw fault(
      'There is not enough free disk space on this PC to cache the model.',
      'local_storage_full',
      false,
    );
  const controller = new AbortController(),
    combined = signal ? AbortSignal.any([signal, controller.signal]) : controller.signal;
  const { touch, clear } = idleTimer(() =>
    controller.abort(fault('The model download stopped making progress.')),
  );
  try {
    const response = await request(item, offset, token, combined, touch);
    const { body, start } = await accepted(response, item, offset);
    const written = await append(body, partial, start, item.size, touch);
    clear();
    if (written < item.size) throw fault('The model download ended early. Retry to resume it.');
    if (!(await matches(partial, item, signal))) {
      await reset(partial);
      throw fault(
        'The model checksum did not match. Retry to download a fresh copy.',
        'model_integrity_failed',
      );
    }
    signal?.throwIfAborted();
    await rename(partial, target);
    return target;
  } catch (error) {
    if (signal?.aborted) throw signal.reason;
    if (error instanceof PoolError) throw error;
    if (controller.signal.aborted) throw controller.signal.reason;
    const code = errorCode(error);
    throw fault(
      ['ENOSPC', 'EDQUOT'].includes(code ?? '')
        ? 'Local storage filled during the model download.'
        : 'The model download was interrupted. Retry to resume it.',
      code === 'ENOSPC' ? 'local_storage_full' : 'model_transfer_failed',
    );
  } finally {
    clear();
    controller.abort();
  }
}

/** One requested recovery attempt. The pool owns retries and worker lifecycle. */
export async function downloadAndRelayBaseModel(
  item: ModelSource,
  paths: StudioPaths,
  connection: Pick<WorkerConnection, 'uploadModel'>,
  token: string,
  signal?: AbortSignal,
) {
  validateBaseModel(item);
  signal?.throwIfAborted();
  const directory = path.join(paths.cache, 'models'),
    key = path.join(directory, item.sha256);
  const previous = writers.get(key) ?? Promise.resolve();
  let release!: () => void;
  const held = new Promise<void>((resolve) => {
    release = resolve;
  });
  const tail = previous.catch(() => {}).then(() => held);
  writers.set(key, tail);
  let file;
  try {
    await waitFor(
      previous.catch(() => {}),
      signal,
    );
    signal?.throwIfAborted();
    file = await acquire(item, directory, token, signal);
  } finally {
    release();
    void tail.then(() => {
      if (writers.get(key) === tail) writers.delete(key);
    });
  }
  signal?.throwIfAborted();
  await connection.uploadModel(item, file, signal);
}
