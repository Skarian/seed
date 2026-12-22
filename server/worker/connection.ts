import { fileDigest } from '../core/runtime.js';
import { openAsBlob, statSync } from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { Type, type Static, type TSchema } from 'typebox';
import { Value } from 'typebox/value';
import { transferFetch, tusUpload, WorkerHttpError, TransferIntegrityError } from './transfer.js';
import { matches, readJson, writeJson, type StudioPaths } from '../core/storage.js';
import { boundedText } from '../core/diagnostics.js';
import { LoraFile, WorkerProtocol, type ModelSource } from './contracts.js';
import { maybe } from '../../shared/contracts/common.js';
import { validateBaseModel } from './base-model.js';

/** `/worker/v1/status`: the worker's identity and its engine's state. */
const Status = Type.Object({
  protocol_version: WorkerProtocol,
  worker_instance_id: Type.String(),
  workspace_id: Type.String(),
  state: Type.Enum(['preparing', 'ready', 'busy']),
  engine_session_id: maybe.string,
  terminal_error: maybe.of(Type.Object({ job_id: maybe.string })),
  execution_activity: maybe.of(Type.Object({ phase: maybe.string, percent: maybe.number })),
  active_prompt_id: maybe.string,
  worker_class: Type.Enum(['image', 'video', 'all']),
  runtime_revision: Type.String(),
  installed_loras: maybe.of(Type.Array(LoraFile)),
});
/** A verified worker's status. Seed states a terminal error in its own words. */
export type WorkerStatus = Omit<Static<typeof Status>, 'terminal_error'> & {
  terminal_error: { job_id: string; message: string } | null;
};
const terminalFailure = 'The local engine could not persist its terminal output record.';
type RequestOptions = {
  method?: string;
  body?: unknown;
  session?: string;
  range?: number;
  signal?: AbortSignal;
  beforePost?: () => void;
  onPostInvoked?: () => void;
};
const Credentials = Type.Object({
  worker_credential: Type.String({ pattern: '^[\\w-]{32,256}$' }),
  worker_instance_id: Type.String(),
  workspace_id: Type.String(),
  protocol_version: WorkerProtocol,
});
const Connection = Type.Object({ ...Credentials.properties, endpoint: Type.String() });
type Connection = Static<typeof Connection>;
/** A decoded connection code, valid for at most five and a half minutes. */
const Pairing = Type.Object({
  version: Type.Literal(1),
  expires_at: Type.Integer(),
  exchange_token: Type.String({ pattern: '^[\\w-]{32,256}$' }),
  endpoint: Type.Optional(Type.String()),
});
/** The worker's record of an uploaded reference image. */
const StoredInput = Type.Object({
  name: Type.String(),
  subfolder: Type.String(),
  type: Type.String(),
  size: Type.Number(),
  sha256: Type.String(),
});
const ModelUpload = Type.Object({ ready: maybe.boolean, upload_path: maybe.string });
const Anything = Type.Unknown();
const tooLarge = 'Worker response too large.';
const tunnel = 'http://127.0.0.1:18080';
const workerRoutes =
  /^\/(comfy\/(session|queue|capabilities|prompt|cancel)|worker\/v1\/(jobs(?:[/?].*)?|preparation(?:\/omit)?|model-uploads\/[a-f0-9]{64}))$/;
function validateWorkerEndpoint(value: unknown, origin?: string): string {
  if (typeof value !== 'string') throw new Error('Invalid worker address.');
  const url = new URL(value);
  if (
    url.username ||
    url.password ||
    url.search ||
    url.hash ||
    (url.pathname !== '/' && url.pathname !== '')
  )
    throw new Error('Invalid worker address.');
  // The normal app supports only the fixed, loopback-only Seed SSH tunnel.
  if (url.origin === tunnel) return url.origin;
  if (origin && url.origin === origin && url.hostname === '127.0.0.1' && url.protocol === 'http:')
    return url.origin;
  throw new Error('Use the private Seed SSH worker address.');
}
const WorkerError = Type.Object({ code: Type.String({ pattern: '^[a-z][a-z_]{0,63}$' }) });
async function httpError(response: Response, route?: string) {
  if (response.status === 409 && route === '/comfy/capabilities') {
    await response.body?.cancel();
    return Error(
      'The local engine is stopping or its runtime revision is unsupported. If it is not stopping, run setup again.',
    );
  }
  try {
    const body: unknown = JSON.parse(await boundedText(response, 64 * 1024));
    return new WorkerHttpError(response.status, matches(WorkerError, body) ? body.code : undefined);
  } catch {
    return new WorkerHttpError(response.status);
  }
}
async function jsonRequest<T extends TSchema>(url: string, schema: T, init: RequestInit) {
  const response = await fetch(url, {
    ...init,
    redirect: 'error',
    signal: AbortSignal.timeout(7000),
  });
  if (!response.ok) throw await httpError(response);
  // Only the fields the schema names reach Seed; a worker's extra fields are dropped.
  const text = await boundedText(response, 64 * 1024, tooLarge);
  const reply = Value.Clean(schema, JSON.parse(text));
  if (!matches(schema, reply)) throw new TransferIntegrityError('Unexpected worker identity.');
  return reply;
}
export class WorkerConnection {
  private connection: Connection | null = null;
  private readonly file: string;
  private revision = 0;
  private changing = false;
  private verified = false;
  private verificationError: Error | null = null;
  private cached: { at: number; value: WorkerStatus | null } | null = null;
  private inFlight: Promise<WorkerStatus | null> | null = null;
  private readonly origin?: string;
  constructor(paths: StudioPaths, origin?: string) {
    this.origin = origin;
    this.file = path.join(paths.config, 'worker-connection.json');
    const invalid =
      'Saved worker connection is invalid. Repair its configuration before reconnecting; existing jobs and credentials have been preserved.';
    const saved = readJson(this.file, invalid, Connection);
    try {
      if (saved)
        this.connection = { ...saved, endpoint: validateWorkerEndpoint(saved.endpoint, origin) };
    } catch (cause) {
      throw Error(invalid, { cause });
    }
  }
  get connected() {
    return this.connection !== null;
  }
  get identity() {
    const c = this.connection;
    return c && { workspace_id: c.workspace_id, worker_instance_id: c.worker_instance_id };
  }
  private async requireVerified() {
    const connection = this.connection;
    if (!connection) throw new Error('Connect a pod first.');
    if (this.changing) throw new Error('Reconnect the recorded worker over SSH first.');
    if (!this.verified) await this.status();
    if (connection !== this.connection || !this.verified)
      throw this.verificationError ?? new Error('Worker identity has not been verified.');
    return connection;
  }
  async upload(jobId: string, file: string, filename: string, signal?: AbortSignal) {
    const connection = await this.requireVerified();
    const sha256 = await fileDigest(file, signal),
      size = statSync(file).size;
    const form = new FormData();
    form.append('image', await openAsBlob(file), filename);
    form.append('subfolder', 'seed/' + jobId);
    form.append('type', 'input');
    form.append('overwrite', 'true');
    const response = await transferFetch(connection.endpoint + '/comfy/upload', {
      method: 'POST',
      headers: {
        Authorization: 'Bearer ' + connection.worker_credential,
        'X-Seed-Input-SHA256': sha256,
        'X-Seed-Input-Size': String(size),
      },
      body: form,
      signal,
      redirect: 'error',
    });
    if (!response.ok) throw await httpError(response);
    const stored: unknown = await response.json();
    if (
      !matches(StoredInput, stored) ||
      stored.name !== filename ||
      stored.subfolder !== 'seed/' + jobId ||
      stored.type !== 'input' ||
      stored.size !== size ||
      stored.sha256 !== sha256
    )
      throw new TransferIntegrityError('Worker could not verify the uploaded reference.');
  }
  /** A single resumable tus attempt, scoped to this worker's pinned base manifest. */
  async uploadModel(item: ModelSource, file: string, signal?: AbortSignal) {
    validateBaseModel(item);
    signal?.throwIfAborted();
    if (statSync(file).size !== item.size)
      throw new TransferIntegrityError('Cached model size changed.');
    const connection = await this.requireVerified();
    const route =
      '/worker/v1/model-uploads/' + createHash('sha256').update(item.path).digest('hex');
    const created = await this.read(route, ModelUpload, { method: 'POST', body: {}, signal });
    if (created.ready === true) return;
    if (created.upload_path !== route)
      throw new TransferIntegrityError('Worker returned an unexpected model upload address.');
    const url = connection.endpoint + route;
    await tusUpload(file, url, item.size, connection.worker_credential, signal);
    signal?.throwIfAborted();
    // Reconcile a completed/lost PATCH response and require worker-side SHA proof.
    const completed = await this.read(route, ModelUpload, { method: 'POST', body: {}, signal });
    if (completed.ready !== true)
      throw new TransferIntegrityError('Worker has not verified the transferred model.');
  }
  async request(route: string, options: RequestOptions = {}) {
    const connection = await this.requireVerified();
    if (!workerRoutes.test(route)) throw new Error('Unsupported worker operation.');
    const send = options.range !== undefined ? transferFetch : fetch;
    const timeout = route.startsWith('/worker/v1/model-uploads/')
      ? 300000
      : route === '/comfy/prompt'
        ? 65000
        : 10000;
    const init: RequestInit = {
      method: options.method ?? 'GET',
      redirect: 'error',
      signal:
        options.range !== undefined
          ? options.signal
          : AbortSignal.any([
              ...(options.signal ? [options.signal] : []),
              AbortSignal.timeout(timeout),
            ]),
      headers: {
        Authorization: `Bearer ${connection.worker_credential}`,
        ...(options.body === undefined ? {} : { 'Content-Type': 'application/json' }),
        ...(options.session ? { 'X-Studio-Engine-Session': options.session } : {}),
        ...(options.range ? { Range: `bytes=${options.range}-` } : {}),
      },
      ...(options.body === undefined ? {} : { body: JSON.stringify(options.body) }),
    };
    // The owner can still cancel while connection verification is awaiting I/O.
    // Recheck at the actual HTTP boundary, with no await between fence and send.
    const posting = route === '/comfy/prompt' && options.method === 'POST';
    if (posting) {
      if (connection.protocol_version !== 3)
        throw new TransferIntegrityError('Update required, quit and relaunch.');
      options.beforePost?.();
    }
    const pending = send(connection.endpoint + route, init);
    if (posting) options.onPostInvoked?.();
    const response = await pending;
    if (!response.ok) throw await httpError(response, route);
    return response;
  }
  async json(route: string, options: Omit<RequestOptions, 'range'> = {}): Promise<unknown> {
    const response = await this.request(route, options);
    return JSON.parse(await boundedText(response, 1024 * 1024, tooLarge));
  }
  /** The JSON reply of a worker route, which must match `schema`. */
  async read<T extends TSchema>(route: string, schema: T, options?: Omit<RequestOptions, 'range'>) {
    const reply = await this.json(route, options);
    if (!matches(schema, reply))
      throw new TransferIntegrityError('The worker returned an unexpected reply.');
    return reply;
  }
  /** Pairs with a connection code; `endpoint` replaces the address the code names. */
  async pair(encoded: string, endpoint?: string) {
    if (this.changing) throw new Error('A connection change is already in progress.');
    this.changing = true;
    try {
      if (
        !encoded.startsWith('studio1.') ||
        encoded.length > 4096 ||
        !/^[\w-]+$/.test(encoded.slice(8))
      )
        throw new Error('Paste a complete connection code.');
      let payload: unknown;
      try {
        payload = JSON.parse(Buffer.from(encoded.slice(8), 'base64url').toString('utf8'));
      } catch {
        throw new Error('Invalid connection code.');
      }
      const now = Date.now() / 1000;
      if (!matches(Pairing, payload) || payload.expires_at <= now || payload.expires_at > now + 330)
        throw new Error('Connection code is invalid or expired. Create a fresh code.');
      const origin = validateWorkerEndpoint(endpoint ?? payload.endpoint, this.origin);
      if (origin !== tunnel && origin !== this.origin)
        throw new Error('Initial pairing requires the private SSH bootstrap.');
      let result;
      try {
        result = await jsonRequest(origin + '/worker/v1/exchange', Anything, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ exchange_token: payload.exchange_token }),
        });
      } catch {
        throw new Error(
          'Could not exchange this code. Create a fresh code on the worker and try again.',
        );
      }
      if (!matches(Credentials, result))
        throw new Error(
          'Worker protocol is incompatible. Create a new code after updating the worker.',
        );
      const saved: Connection = {
        endpoint: origin,
        worker_credential: result.worker_credential,
        worker_instance_id: result.worker_instance_id,
        workspace_id: result.workspace_id,
        protocol_version: result.protocol_version,
      };
      try {
        writeJson(this.file, saved);
      } catch {
        throw new Error(
          'Could not save this connection. Create a fresh code after checking local storage.',
        );
      }
      this.reset(saved, false);
    } finally {
      this.changing = false;
    }
  }
  private reset(connection: Connection, verified: boolean) {
    this.connection = connection;
    this.verified = verified;
    this.verificationError = null;
    this.revision++;
    this.cached = null;
    this.inFlight = null;
  }
  async reconnect() {
    if (this.changing || !this.connection) throw new Error('Connect the recorded worker first.');
    this.changing = true;
    this.verified = false;
    try {
      const current = this.connection;
      const endpoint = this.origin ?? tunnel;
      const status = await jsonRequest(endpoint + '/worker/v1/status', Status, {
        headers: { Authorization: 'Bearer ' + current.worker_credential },
      });
      if (
        status.worker_instance_id !== current.worker_instance_id ||
        status.workspace_id !== current.workspace_id
      )
        throw new Error('The SSH tunnel does not lead to the recorded worker.');
      const saved = { ...current, endpoint, protocol_version: status.protocol_version };
      writeJson(this.file, saved);
      this.reset(saved, true);
    } finally {
      this.cached = null;
      this.inFlight = null;
      this.changing = false;
    }
  }
  async status(options: { fresh?: boolean } = {}): Promise<WorkerStatus | null> {
    if (!this.connection || this.changing) return null;
    if (!options.fresh && this.cached && Date.now() - this.cached.at < 2000)
      return this.cached.value;
    if (this.inFlight) return this.inFlight;
    const connection = this.connection,
      revision = this.revision;
    const promise = (async () => {
      let value: WorkerStatus | null = null,
        failure: Error | null = null;
      try {
        const result = await jsonRequest(connection.endpoint + '/worker/v1/status', Status, {
          headers: { Authorization: `Bearer ${connection.worker_credential}` },
        });
        if (
          result.workspace_id !== connection.workspace_id ||
          result.worker_instance_id !== connection.worker_instance_id ||
          (result.state !== 'preparing' && typeof result.engine_session_id !== 'string')
        )
          throw new TransferIntegrityError('Unexpected worker identity.');
        const job_id = result.terminal_error?.job_id?.slice(0, 200) ?? '';
        const failed = result.terminal_error ? { job_id, message: terminalFailure } : null;
        value = { ...result, terminal_error: failed };
      } catch (error) {
        failure = error instanceof Error ? error : new Error('Worker identity check failed.');
      }
      if (revision !== this.revision) return null;
      this.verified = value !== null;
      this.verificationError = failure;
      this.cached = { at: Date.now(), value };
      return value;
    })();
    this.inFlight = promise;
    try {
      return await promise;
    } finally {
      if (this.inFlight === promise) this.inFlight = null;
    }
  }
}
