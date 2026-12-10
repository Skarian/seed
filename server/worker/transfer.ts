import { createReadStream } from 'node:fs';
import { Upload } from 'tus-js-client';
/** A bounded attempt, not a retry loop. The preparation/job owner decides retries. */
export class WorkerHttpError extends Error {
  readonly status: number;
  readonly detail?: unknown;
  constructor(status: number, detail?: unknown) {
    super(`Worker returned HTTP ${status}.`, { cause: detail });
    this.status = status;
    this.detail = detail;
  }
  get permanent() {
    return ![408, 425, 429, 502, 503, 504].includes(this.status);
  }
}
export class TransferIntegrityError extends Error {}
/** The system error code, such as ENOENT, of a failed file or network operation. */
export const errorCode = (error: unknown) =>
  error instanceof Error && 'code' in error && typeof error.code === 'string'
    ? error.code
    : undefined;
export function actionableTransfer(error: unknown) {
  return (
    error instanceof TransferIntegrityError ||
    (error instanceof WorkerHttpError && error.permanent) ||
    ['ENOSPC', 'EACCES', 'EPERM', 'ENOENT', 'EDQUOT'].includes(errorCode(error) ?? '')
  );
}

/** Calls onIdle unless touch() is called again within the wait. */
export function idleTimer(onIdle: () => void, ms = 30000) {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const clear = () => clearTimeout(timer);
  const touch = (wait = ms) => {
    clear();
    timer = setTimeout(onIdle, wait);
    timer.unref?.();
  };
  return { touch, clear };
}

export async function transferFetch(
  url: string,
  init: RequestInit,
  idleMs = 30000,
): Promise<Response> {
  const abort = new AbortController();
  const { touch, clear } = idleTimer(
    () => abort.abort(new Error('Transfer stopped making progress.')),
    idleMs,
  );
  // Request encodes multipart using the native implementation. Observe its body
  // without buffering whole media files or inventing a multipart serializer.
  const encoded = new Request(url, init);
  touch();
  const body = encoded.body?.pipeThrough(
    new TransformStream<Uint8Array, Uint8Array>({
      transform(chunk, controller) {
        touch();
        controller.enqueue(chunk);
      },
    }),
  );
  try {
    const response = await fetch(url, {
      method: encoded.method,
      headers: encoded.headers,
      redirect: 'error',
      signal: init.signal ? AbortSignal.any([init.signal, abort.signal]) : abort.signal,
      ...(body ? { body, duplex: 'half' } : {}),
    });
    touch();
    if (!response.body) {
      clear();
      return response;
    }
    const reader = response.body.getReader();
    return new Response(
      new ReadableStream<Uint8Array>({
        async pull(controller) {
          try {
            const next = await reader.read();
            if (next.done) {
              clear();
              controller.close();
            } else {
              touch();
              controller.enqueue(next.value);
            }
          } catch (error) {
            clear();
            controller.error(error);
          }
        },
        async cancel(reason) {
          clear();
          abort.abort();
          await reader.cancel(reason).catch(() => {});
        },
      }),
      { status: response.status, statusText: response.statusText, headers: response.headers },
    );
  } catch (error) {
    clear();
    throw error;
  }
}

/**
 * One resumable tus attempt of a pinned-size file to its upload address. The node
 * tus implementation recognizes ReadStream.path as a seekable source, so its
 * authoritative HEAD offset does not require buffering.
 */
export async function tusUpload(
  file: string,
  url: string,
  size: number,
  credential: string,
  signal?: AbortSignal,
) {
  const input = createReadStream(file);
  let upload: Upload | undefined,
    stopping: Promise<void> | undefined,
    stop: (error: unknown) => void = () => {};
  const idle = idleTimer(() => stop(new Error('Model upload stopped making progress.')));
  try {
    await new Promise<void>((resolve, reject) => {
      let settled = false,
        verifying = false;
      const finish = (error?: unknown) => {
        if (settled) return;
        settled = true;
        idle.clear();
        signal?.removeEventListener('abort', cancel);
        if (error) reject(error);
        else resolve();
      };
      stop = (error: unknown) => {
        if (settled || stopping) return;
        idle.clear();
        stopping = Promise.resolve(upload?.abort(false)).then(
          () => finish(error),
          () => finish(error),
        );
      };
      const cancel = () =>
        stop(signal?.reason ?? new DOMException('Model transfer cancelled', 'AbortError'));
      const progress = () => idle.touch(verifying ? 300000 : 30000);
      input.on('error', () => stop(new Error('Cannot read the cached model file.')));
      upload = new Upload(input, {
        uploadUrl: url,
        uploadSize: size,
        chunkSize: 8 * 1024 * 1024,
        retryDelays: null,
        storeFingerprintForResuming: false,
        headers: { Authorization: 'Bearer ' + credential },
        onBeforeRequest: (request) => {
          if (request.getURL() !== url)
            throw new TransferIntegrityError('Model upload left the paired worker.');
        },
        onProgress: (sent, total) => {
          verifying = sent === total;
          progress();
        },
        onAfterResponse: (_request, response) => {
          progress();
          const length = response.getHeader('Upload-Length'),
            offset = response.getHeader('Upload-Offset');
          if (
            (length != null && Number(length) !== size) ||
            (offset != null && (!/^\d+$/.test(offset) || Number(offset) > size))
          )
            stop(new TransferIntegrityError('Worker returned an invalid model upload offset.'));
        },
        onSuccess: () => finish(),
        onError: (error) => {
          const status = 'originalResponse' in error ? error.originalResponse?.getStatus() : 0;
          finish(
            status
              ? new WorkerHttpError(status)
              : new Error('Model upload was interrupted. Retry to resume it.'),
          );
        },
      });
      signal?.addEventListener('abort', cancel, { once: true });
      if (signal?.aborted) {
        cancel();
        return;
      }
      progress();
      try {
        upload.start();
      } catch {
        stop(new Error('Cannot start the model upload.'));
      }
    });
  } finally {
    idle.clear();
    await stopping;
    input.destroy();
  }
}
