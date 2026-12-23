import { fileDigest } from '../core/runtime.js';
import { createHash } from 'node:crypto';
import { existsSync, statSync, renameSync } from 'node:fs';
import { open, writeFile } from 'node:fs/promises';
import type { WorkerConnection, WorkerStatus } from './connection.js';
import { Type } from 'typebox';
import {
  CancelResult,
  JobRecord,
  OutputManifest,
  type WorkerReceipt,
  type WorkerOutput,
  type WorkerProbe,
} from './contracts.js';
import { WorkerHttpError, TransferIntegrityError, OutputChecksumError } from './transfer.js';
import { PoolError } from './errors.js';
import type { Diagnostics } from '../core/diagnostics.js';
import { matches, errorCode, isRecord } from '../core/storage.js';

const Cleaned = Type.Object({ cleanup_complete: Type.Literal(true) });
const plainErrors = ['Error', 'TimeoutError', 'AbortError', 'TypeError', 'SyntaxError'];
/** Shared authenticated protocol, integrity checks and resumable output copy. */
export abstract class WorkerTransport<W extends { id: string; session_id?: string }> {
  protected diagnostics?: Diagnostics;
  constructor(diagnostics?: Diagnostics) {
    this.diagnostics = diagnostics;
  }
  protected abstract connection(worker: W): Promise<WorkerConnection>;
  /** The probe result for a fresh, identity-checked status. */
  protected probed(status: WorkerStatus): WorkerProbe {
    return {
      state: status.state,
      ...(status.terminal_error ? { terminal_error: true } : {}),
      session_id: status.engine_session_id ?? null,
      active_job_id: status.active_prompt_id ?? undefined,
      workspace_id: status.workspace_id,
      worker_instance_id: status.worker_instance_id,
    };
  }
  async upload(w: W, job: string, file: string, name: string, signal?: AbortSignal) {
    await (await this.connection(w)).upload(job, file, name, signal);
  }
  async submit(w: W, body: Record<string, unknown>, options: { beforePost?: () => void } = {}) {
    const started = Date.now();
    let stage: 'connection' | 'identity_verification' | 'submission_gate' | 'submission_post' =
      'connection';
    let postInvoked = false;
    // Only controlled values enter these events. Error names can also contain
    // user data, so never copy an arbitrary name, message, cause or response.
    const observe = (outcome: 'started' | 'invoked' | 'succeeded' | 'failed', error?: unknown) => {
      const known = [WorkerHttpError, TransferIntegrityError, PoolError].find(
        (type) => error instanceof type,
      );
      const errorClass =
        known?.name ??
        (error instanceof Error && plainErrors.includes(error.name)
          ? error.name
          : error === undefined
            ? undefined
            : 'UnknownError');
      this.diagnostics?.event({
        category: 'job',
        operation: 'submission.transport',
        worker_id: w.id,
        level: outcome === 'failed' ? 'warn' : 'info',
        data: {
          job_id: typeof body.prompt_id === 'string' ? body.prompt_id : undefined,
          stage,
          outcome,
          post_invoked: postInvoked,
          elapsed_ms: Date.now() - started,
          ...(errorClass ? { error_class: errorClass } : {}),
          ...(error instanceof WorkerHttpError &&
          Number.isInteger(error.status) &&
          error.status >= 100 &&
          error.status <= 599
            ? { status: error.status }
            : {}),
        },
      });
    };
    try {
      observe('started');
      const connection = await this.connection(w);
      stage = 'identity_verification';
      observe('started');
      await connection.json('/comfy/prompt', {
        method: 'POST',
        body,
        session: w.session_id,
        beforePost: () => {
          observe('succeeded');
          stage = 'submission_gate';
          options.beforePost?.();
        },
        onPostInvoked: () => {
          observe('succeeded');
          stage = 'submission_post';
          postInvoked = true;
          observe('invoked');
        },
      });
      observe('succeeded');
    } catch (error) {
      observe('failed', error);
      throw error;
    }
  }
  async receipt(w: W, job: string): Promise<WorkerReceipt | null> {
    const connection = await this.connection(w),
      workspace = connection.identity?.workspace_id;
    let record;
    try {
      record = await connection.read('/worker/v1/jobs/' + job, JobRecord);
    } catch (error) {
      if (error instanceof WorkerHttpError && error.status === 404) return null;
      throw error;
    }
    const { submission, manifest_bytes, manifest_digest } = record;
    if (submission.job_id !== job || submission.workspace_id !== workspace)
      throw new TransferIntegrityError('Worker job identity does not match.');
    if (manifest_bytes === undefined) return { submission, manifest_digest };
    if (createHash('sha256').update(manifest_bytes).digest('hex') !== manifest_digest)
      throw new TransferIntegrityError('Output manifest integrity failed.');
    const manifest: unknown = JSON.parse(manifest_bytes);
    if (!matches(OutputManifest, manifest))
      throw new TransferIntegrityError('Invalid output manifest.');
    if (
      manifest.job_id !== job ||
      manifest.workspace_id !== workspace ||
      manifest.engine_session_id !== submission.engine_session_id
    )
      throw new TransferIntegrityError('Output identity does not match.');
    return { submission, manifest, manifest_digest };
  }
  async cancel(w: W, job: string) {
    return (
      await (
        await this.connection(w)
      ).read('/comfy/cancel', CancelResult, {
        method: 'POST',
        body: { job_id: job },
        session: w.session_id,
      })
    ).result;
  }
  async download(w: W, job: string, output: WorkerOutput, target: string) {
    const partial = target + '.part';
    let offset = existsSync(partial) ? statSync(partial).size : 0;
    if (offset > output.size) offset = 0;
    const connection = await this.connection(w);
    if (offset < output.size) {
      const response = await connection.request(`/worker/v1/jobs/${job}/outputs/${output.id}`, {
        range: offset,
      });
      if (!response.body) throw new WorkerHttpError(response.status);
      if (response.status === 200) offset = 0;
      if (
        offset &&
        response.headers.get('Content-Range') !==
          `bytes ${offset}-${output.size - 1}/${output.size}`
      ) {
        await response.body.cancel();
        throw new TransferIntegrityError('Invalid output range.');
      }
      const file = await open(partial, offset ? 'a' : 'w', 0o600);
      try {
        for await (const chunk of response.body) {
          offset += chunk.length;
          if (offset > output.size)
            throw new TransferIntegrityError('Output exceeded the declared size.');
          await file.writeFile(chunk);
        }
        await file.sync();
      } finally {
        await file.close();
      }
    }
    if (statSync(partial).size !== output.size || (await fileDigest(partial)) !== output.sha256) {
      await writeFile(partial, '');
      throw new OutputChecksumError('Output checksum failed.');
    }
    renameSync(partial, target);
  }
  async acknowledge(w: W, job: string, digest: string) {
    const connection = await this.connection(w);
    const reply = await connection.json(`/worker/v1/jobs/${job}/receipt`, {
      method: 'POST',
      body: { manifest_digest: digest },
    });
    if (!matches(Cleaned, reply)) throw Error('Worker cleanup is pending.');
  }
}

export function offline(error: unknown) {
  if (error instanceof WorkerHttpError)
    return (
      error.code !== 'terminal_error' &&
      ([502, 503, 504].includes(error.status) || error.code === 'engine_unavailable')
    );
  if (error instanceof PoolError) return error.issue.code === 'connection_failed';
  // SSH startup can wrap a fetch error, which in turn wraps the socket error.
  let cause = error;
  for (let depth = 0; depth < 3 && cause instanceof Error; depth++, cause = cause.cause) {
    if (
      cause.name === 'TimeoutError' ||
      [
        'ETIMEDOUT',
        'ECONNREFUSED',
        'ECONNRESET',
        'UND_ERR_CONNECT_TIMEOUT',
        'UND_ERR_SOCKET',
      ].includes(errorCode(cause) ?? '')
    )
      return true;
  }
  return false;
}
export function classify(error: unknown, submitting = false) {
  if (offline(error)) return 'offline';
  const code = errorCode(error) ?? '';
  if (
    ['ENOSPC', 'EDQUOT', 'EPERM', 'EACCES', 'EROFS', 'EBUSY', 'EIO'].includes(code) ||
    /^SQLITE_(FULL|READONLY|BUSY|LOCKED|IOERR|CANTOPEN)/.test(code) ||
    (isRecord(error) && typeof error.path === 'string')
  )
    return 'storage';
  if (error instanceof TransferIntegrityError) return 'bug';
  if (error instanceof WorkerHttpError) {
    if (error.code === 'terminal_error') return 'engine_crashed';
    if (error.status === 404) return 'missing';
    if (['queue_busy', 'engine_stopping', 'preparation_not_ready', 'stale_session'].includes(code))
      return 'transient';
    if (error.code === 'invalid_request') return 'bug';
    if (submitting) {
      if (error.status === 422 || error.code === 'adapters_unavailable') return 'rejected';
      if (error.status >= 400 && error.status < 500 && ![408, 425, 429].includes(error.status))
        return 'bug';
    }
  }
  return 'unavailable';
}
