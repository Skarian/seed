import { SeedError } from '../../shared/client-failure.js';
import { WorkerTransport } from '../worker/transport.js';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { once } from 'node:events';
import { createServer } from 'node:net';
import { randomBytes } from 'node:crypto';
import { mkdirSync, existsSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { Type, type Static } from 'typebox';
import { matches, parseJson, type StudioPaths } from '../core/storage.js';
import {
  Capabilities,
  WorkerProtocol,
  Preparation,
  type RentalRecord,
  type WorkerDriver,
  type WorkerHealth,
  type WorkerProbe,
  rental,
} from '../worker/contracts.js';
import { WorkerConnection, type WorkerStatus } from '../worker/connection.js';
import { WorkerHttpError, TransferIntegrityError } from '../worker/transfer.js';
import { credential } from '../core/credential-store.js';
import { PoolError, poolError, unreachable, WorkerStarting } from '../worker/errors.js';
import { downloadAndRelayBaseModel } from '../worker/base-model.js';
import type { Diagnostics } from '../core/diagnostics.js';
import { workerHealth } from './worker-health.js';
import {
  bootstrap,
  directory,
  pairThrough,
  running,
  startSession,
  type Session,
} from './ssh-session.js';

const exec = promisify(execFile);
const Identity = Type.Object({
  protocol_version: WorkerProtocol,
  workspace_id: Type.String({ minLength: 1 }),
  worker_instance_id: Type.String({ minLength: 1 }),
});
type Identity = Static<typeof Identity>;
const sameWorker = (a: Partial<Identity> | null | undefined, b: Identity) =>
  a?.workspace_id === b.workspace_id && a?.worker_instance_id === b.worker_instance_id;
/** The worker runs the pool runtime in this rental's role. */
const runtimeMatches = (status: WorkerStatus, w: RentalRecord) =>
  status.runtime_revision === 'seed-pool-v2' && status.worker_class === w.worker_class;
/** A tunnel target that cannot be read as an ssh option: root on a plain host and port. */
const Ssh = Type.Object({
  host: Type.String({ pattern: '^[.a-zA-Z0-9:][-.a-zA-Z0-9:]*$' }),
  port: Type.Integer({ minimum: 1, maximum: 65535 }),
  user: Type.Literal('root'),
});
/** One private SSH key, trusted-host file, loopback port and pairing per rental. */
export class PoolWorkerDriver extends WorkerTransport<RentalRecord> implements WorkerDriver {
  private readonly sessions = new Map<string, Session>();
  private connectionStarted = new Map<string, number>();
  private connecting = new Map<string, Promise<WorkerConnection>>();
  private transfers = new Map<string, AbortController>();
  private readonly retired = new Set<string>();
  private closing = false;
  private paths: StudioPaths;
  private start: typeof startSession;
  /** `start` opens a rental's SSH tunnel session. */
  constructor(paths: StudioPaths, diagnostics?: Diagnostics, start = startSession) {
    super(diagnostics);
    this.paths = paths;
    this.start = start;
  }
  async preflight() {
    try {
      await exec('ssh', ['-V'], { windowsHide: true, timeout: 5000 });
    } catch {
      throw poolError(
        'ssh_missing',
        'Install the OpenSSH client on this PC before starting workers.',
        false,
      );
    }
    mkdirSync(path.join(this.paths.config, 'workers'), { recursive: true, mode: 0o700 });
  }
  async auth(w: RentalRecord) {
    const dir = directory(this.paths, w.id);
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    const key = path.join(dir, 'id_ed25519'),
      file = path.join(dir, 'bootstrap.json');
    if (!existsSync(key))
      await exec('ssh-keygen', ['-q', '-t', 'ed25519', '-f', key, '-N', '', '-C', `seed-${w.id}`], {
        windowsHide: true,
        timeout: 10000,
      });
    if (!existsSync(file)) {
      const server = createServer().listen(0, '127.0.0.1');
      await once(server, 'listening');
      const address = server.address(),
        pairing_secret = randomBytes(32).toString('base64url');
      await new Promise<void>((resolve) => server.close(() => resolve()));
      if (!address || typeof address === 'string')
        throw new SeedError('Cannot reserve a tunnel port.');
      writeFileSync(file, JSON.stringify({ port: address.port, pairing_secret }), {
        mode: 0o600,
        flag: 'wx',
      });
    }
    const saved = bootstrap(this.paths, w.id);
    this.diagnostics?.registerSecret(saved.pairing_secret);
    return {
      public_key: readFileSync(key + '.pub', 'utf8').trim(),
      pairing_secret: saved.pairing_secret,
    };
  }
  protected connection(w: RentalRecord): Promise<WorkerConnection> {
    if (this.closing || this.retired.has(w.id))
      throw new SeedError('Worker connection is stopping.');
    const pending = this.connecting.get(w.id);
    if (pending) return pending;
    const task = this.connect(w).finally(() => this.connecting.delete(w.id));
    this.connecting.set(w.id, task);
    return task;
  }
  /** This rental's running tunnel session, starting one when it has none. */
  private session(w: RentalRecord, ssh: { host: string; port: number }) {
    const session = this.sessions.get(w.id);
    // A short-lived ssh process may exit before the next poll. Preserve its
    // authentication/identity failure instead of replacing it with Starting.
    if (session?.error) throw poolError('ssh_failed', session.error, true, { action: 'Reconnect' });
    if (session && running(session.child)) return session;
    const startedAt = this.connectionStarted.get(w.id) ?? Date.now();
    this.connectionStarted.set(w.id, startedAt);
    const started = this.start(w, ssh, this.paths, startedAt, this.diagnostics);
    this.sessions.set(w.id, started);
    return started;
  }
  private async connect(w: RentalRecord) {
    const ssh = w.resource?.ssh;
    if (!matches(Ssh, ssh)) throw new SeedError('Worker SSH is not ready.');
    const session = this.session(w, ssh);
    if (session.error) throw poolError('ssh_failed', session.error, false);
    if (!session.ready) {
      let response: Response | undefined;
      try {
        response = await fetch(session.origin + '/worker/v1/status', {
          redirect: 'error',
          signal: AbortSignal.timeout(5000),
        });
        await response.body?.cancel();
      } catch (cause) {
        if (Date.now() - session.startedAt < 30000)
          throw new WorkerStarting('SSH tunnel is connecting.', { cause });
        throw new SeedError('SSH tunnel did not become reachable.', { cause });
      }
      if (response.status !== 401 && response.status !== 200)
        throw new SeedError('Worker is starting.');
      if (session.connection.connected) await session.connection.reconnect();
      else await pairThrough(session, bootstrap(this.paths, w.id).pairing_secret);
      session.ready = true;
      this.connectionStarted.delete(w.id);
    }
    if (this.closing || this.retired.has(w.id)) {
      session.child.kill();
      this.sessions.delete(w.id);
      throw new SeedError('Worker connection is stopping.');
    }
    return session.connection;
  }
  async prepare(
    w: RentalRecord,
    options?: { retry?: boolean; omit?: string[] },
  ): Promise<WorkerHealth> {
    const connection = await this.connection(w),
      status = await connection.status();
    if (!status) throw new PoolError(unreachable);
    if (!runtimeMatches(status, w))
      throw poolError(
        'incompatible_worker',
        'The worker runtime or role does not match this rental. Quit it and start a worker using the current release.',
        false,
      );
    const prep = await this.preparation(connection, w, options);
    let capabilities;
    if (status.state !== 'preparing') {
      capabilities = await connection.read('/comfy/capabilities', Capabilities);
      if (
        capabilities.workspace_id !== connection.identity?.workspace_id ||
        capabilities.engine_session_id !== status.engine_session_id
      )
        throw new TransferIntegrityError('Worker engine changed during readiness check.');
    }
    const health = workerHealth(w, status, prep, capabilities);
    if (health.preparation.error)
      this.diagnostics?.event({
        category: 'worker',
        operation: 'preparation.failed',
        ...rental(w),
        level: 'error',
        data: {
          error: health.preparation.error,
          failed_files: health.preparation.files.filter((f) => f.error).length,
          ready: capabilities?.ready,
        },
      });
    return health;
  }
  /** The worker's preparation, after asking it to omit, retry or start one. */
  private async preparation(
    connection: WorkerConnection,
    w: RentalRecord,
    options?: { retry?: boolean; omit?: string[] },
  ) {
    const route = '/worker/v1/preparation',
      prep = await connection.read(route, Preparation);
    if (options?.omit)
      return connection.read(route + '/omit', Preparation, {
        method: 'POST',
        body: { paths: options.omit, revision: prep.revision },
      });
    if (prep.state !== 'waiting' && !options?.retry) return prep;
    const credentials = {
      huggingFaceToken: credential(this.paths, 'huggingFaceToken'),
      civitaiApiToken: credential(this.paths, 'civitaiKey'),
    };
    return connection
      .read(route, Preparation, {
        method: 'PUT',
        body: { entries: w.manifest, revision: prep.revision, credentials },
      })
      .catch((error: unknown) => {
        this.diagnostics?.error('worker.preparation_request', error, rental(w));
        if (error instanceof WorkerHttpError && [400, 409].includes(error.status))
          throw poolError(
            'preparation_failed',
            'The worker rejected its model preparation request. Check that Seed and the worker image use the same release before retrying.',
            false,
          );
        throw error;
      });
  }
  async probe(w: RentalRecord): Promise<WorkerProbe> {
    // Recovery must verify an existing pairing, never learn a replacement's
    // identity via connect()'s first-time pairing path.
    let original: Identity;
    try {
      const file = path.join(directory(this.paths, w.id), 'worker-connection.json');
      original = parseJson(readFileSync(file, 'utf8'), Identity, 'Invalid worker identity.');
    } catch {
      throw new TransferIntegrityError(
        'The original worker identity is unavailable. Recovery cannot pair a new worker.',
      );
    }
    const connection = await this.connection(w);
    if (!sameWorker(connection.identity, original))
      throw new TransferIntegrityError(
        'The connection does not match the recorded original worker.',
      );
    const status = await connection.status({ fresh: true });
    if (!status)
      throw poolError(
        'connection_failed',
        'Cannot verify the original worker. Reconnect it before retrying this request.',
        true,
        { action: 'Reconnect' },
      );
    if (!runtimeMatches(status, w) || !sameWorker(status, original))
      throw new TransferIntegrityError('The original worker identity or runtime does not match.');
    return this.probed(status);
  }
  async fallbackBaseModels(w: RentalRecord) {
    if (w.adapters_frozen || w.ready || w.current_job_id || w.quit_mode === 'now')
      throw new SeedError('Base models can only be transferred before this worker becomes ready.');
    if (this.transfers.has(w.id)) throw new SeedError('A base model transfer is already running.');
    const controller = new AbortController();
    this.transfers.set(w.id, controller);
    try {
      const connection = await this.connection(w);
      const missing = w.manifest.filter(
        (item) =>
          !item.routes &&
          !item.path.startsWith('loras/') &&
          !w.preparation?.files.some((file) => file.path === item.path && file.ready),
      );
      for (const item of missing) {
        controller.signal.throwIfAborted();
        await downloadAndRelayBaseModel(
          item,
          this.paths,
          connection,
          credential(this.paths, 'huggingFaceToken'),
          controller.signal,
        );
      }
    } finally {
      if (this.transfers.get(w.id) === controller) this.transfers.delete(w.id);
    }
  }
  async reconnect(w: RentalRecord) {
    this.connectionStarted.delete(w.id);
    if (this.closing || this.retired.has(w.id))
      throw new SeedError('Worker connection is stopping.');
    const session = this.sessions.get(w.id);
    if (session) {
      // An SSH process can stay alive with a stalled forwarding channel.
      // Reconnect must replace that transport, retaining the saved identity.
      this.sessions.delete(w.id);
      if (running(session.child)) {
        session.child.kill();
        await once(session.child, 'exit', { signal: AbortSignal.timeout(2000) }).catch(() => {});
      }
    }
    await this.connecting.get(w.id)?.catch(() => {});
  }
  /** Stops this rental's transfers and tunnel. A failure to stop rejects. */
  disconnect(w: RentalRecord) {
    try {
      this.connectionStarted.delete(w.id);
      this.retired.add(w.id);
      this.transfers.get(w.id)?.abort();
      this.sessions.get(w.id)?.child.kill();
      this.sessions.delete(w.id);
      return Promise.resolve();
    } catch (error) {
      return Promise.reject(error);
    }
  }
  /** Stops every transfer and tunnel. A failure to stop rejects. */
  close() {
    try {
      this.closing = true;
      for (const transfer of this.transfers.values()) transfer.abort();
      for (const session of this.sessions.values()) session.child.kill();
      this.sessions.clear();
      this.connectionStarted.clear();
      return Promise.resolve();
    } catch (error) {
      return Promise.reject(error);
    }
  }
}
