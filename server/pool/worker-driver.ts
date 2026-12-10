import { WorkerTransport } from '../worker/transport.js';
import { spawn, execFile, type ChildProcess } from 'node:child_process';
import { promisify } from 'node:util';
import { once } from 'node:events';
import { createServer } from 'node:net';
import { randomBytes } from 'node:crypto';
import { mkdirSync, existsSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import type { StudioPaths } from '../core/storage.js';
import type { RentalRecord, WorkerDriver, WorkerHealth, WorkerProbe } from '../worker/contracts.js';
import { WorkerConnection, type WorkerStatus } from '../worker/connection.js';
import { WorkerHttpError, TransferIntegrityError } from '../worker/transfer.js';
import { credential } from '../core/credential-store.js';
import { poolError, WorkerStarting } from '../worker/errors.js';
import { downloadAndRelayBaseModel } from '../worker/base-model.js';
import type { Diagnostics } from '../core/diagnostics.js';
import { enginePhase, workerPhaseLabel } from '../../shared/generation-progress.js';

const exec = promisify(execFile);
const running = (child: ChildProcess) => child.exitCode === null && child.signalCode === null;
type Session = {
  child: ChildProcess;
  connection: WorkerConnection;
  origin: string;
  startedAt: number;
  ready?: boolean;
  error?: string;
};
type Auth = { port: number; pairing_secret: string };
const directory = (paths: StudioPaths, id: string) => path.join(paths.config, 'workers', id);
/** A rental's saved tunnel port and pairing secret. */
export const bootstrap = (paths: StudioPaths, id: string): Auth =>
  JSON.parse(readFileSync(path.join(directory(paths, id), 'bootstrap.json'), 'utf8')) as Auth;
type Identity = { protocol_version?: number; workspace_id: string; worker_instance_id: string };
const sameWorker = (a: Partial<Identity> | null | undefined, b: Identity) =>
  a?.workspace_id === b.workspace_id && a?.worker_instance_id === b.worker_instance_id;
/** The diagnostic scope of one rental. */
export const rental = (w: RentalRecord) => ({ worker_id: w.id, provider: w.provider });
/** The worker runs the pool runtime in this rental's role. */
const runtimeMatches = (status: WorkerStatus, w: RentalRecord) =>
  status.protocol_version === 2 &&
  status.runtime_revision === 'seed-pool-v1' &&
  status.worker_class === w.worker_class;
/** One private SSH key, trusted-host file, loopback port and pairing per rental. */
export class PoolWorkerDriver extends WorkerTransport<RentalRecord> implements WorkerDriver {
  private sessions = new Map<string, Session>();
  private connectionStarted = new Map<string, number>();
  private connecting = new Map<string, Promise<WorkerConnection>>();
  private transfers = new Map<string, AbortController>();
  private retired = new Set<string>();
  private closing = false;
  private paths: StudioPaths;
  constructor(paths: StudioPaths, diagnostics?: Diagnostics) {
    super(diagnostics);
    this.paths = paths;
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
    mkdirSync(path.join(this.paths.config, 'workers'), {
      recursive: true,
      mode: 0o700,
    });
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
      const port = (server.address() as { port: number }).port,
        pairing_secret = randomBytes(32).toString('base64url');
      await new Promise<void>((resolve) => server.close(() => resolve()));
      writeFileSync(file, JSON.stringify({ port, pairing_secret }), { mode: 0o600, flag: 'wx' });
    }
    const saved = bootstrap(this.paths, w.id);
    this.diagnostics?.registerSecret(saved.pairing_secret);
    return {
      public_key: readFileSync(key + '.pub', 'utf8').trim(),
      pairing_secret: saved.pairing_secret,
    };
  }
  protected async connection(w: RentalRecord): Promise<WorkerConnection> {
    if (this.closing || this.retired.has(w.id)) throw Error('Worker connection is stopping.');
    const pending = this.connecting.get(w.id);
    if (pending) return pending;
    const task = this.connect(w).finally(() => this.connecting.delete(w.id));
    this.connecting.set(w.id, task);
    return task;
  }
  private async connect(w: RentalRecord) {
    const ssh = w.resource?.ssh;
    if (
      !ssh ||
      !/^[-.a-zA-Z0-9:]+$/.test(ssh.host) ||
      ssh.host.startsWith('-') ||
      ssh.user !== 'root' ||
      !Number.isInteger(ssh.port) ||
      ssh.port < 1 ||
      ssh.port > 65535
    )
      throw Error('Worker SSH is not ready.');
    const dir = directory(this.paths, w.id),
      auth = bootstrap(this.paths, w.id);
    let session = this.sessions.get(w.id);
    // A short-lived ssh process may exit before the next poll. Preserve its
    // authentication/identity failure instead of replacing it with Starting.
    if (session?.error) throw poolError('ssh_failed', session.error, true, { action: 'Reconnect' });
    if (session && !running(session.child)) {
      this.sessions.delete(w.id);
      session = undefined;
    }
    if (!session) {
      if (!this.connectionStarted.has(w.id)) this.connectionStarted.set(w.id, Date.now());
      const origin = `http://127.0.0.1:${auth.port}`;
      const child = spawn(
        'ssh',
        [
          '-N',
          '-T',
          '-i',
          path.join(dir, 'id_ed25519'),
          ...[
            'IdentitiesOnly=yes',
            'BatchMode=yes',
            'StrictHostKeyChecking=accept-new',
            // OpenSSH parses -o values as config text, even with shell:false.
            // Quote spaces inside that value; Windows profile names commonly
            // contain them. Forward slashes avoid config backslash escaping.
            `UserKnownHostsFile="${path.join(dir, 'known_hosts').split(path.sep).join('/').replace(/"/g, '\\"')}"`,
            'ExitOnForwardFailure=yes',
            'ServerAliveInterval=15',
            'ServerAliveCountMax=3',
            'ConnectTimeout=10',
          ].flatMap((option) => ['-o', option]),
          '-L',
          `127.0.0.1:${auth.port}:127.0.0.1:8080`,
          '-p',
          String(ssh.port),
          `root@${ssh.host}`,
        ],
        {
          windowsHide: true,
          shell: false,
          stdio: ['ignore', 'ignore', 'pipe'],
          env: Object.fromEntries(
            Object.entries(process.env).filter(([k]) => !/(KEY|TOKEN|SECRET|PASSWORD)/i.test(k)),
          ),
        },
      );
      session = {
        child,
        startedAt: this.connectionStarted.get(w.id)!,
        connection: new WorkerConnection({ ...this.paths, config: dir }, origin),
        origin,
      };
      this.sessions.set(w.id, session);
      child.on('error', (error) => {
        this.diagnostics?.error('ssh.spawn', error, rental(w));
        if (session) session.error = 'The SSH client could not start.';
      });
      child.stderr?.on('data', (chunk: Buffer) => {
        const text = chunk.toString();
        const firstHostNotice =
          /^Warning: Permanently added [^\r\n]+ to the list of known hosts\.\s*$/.test(text);
        this.diagnostics?.event({
          category: 'worker',
          operation: 'ssh.stderr',
          ...rental(w),
          level: firstHostNotice ? 'info' : 'warn',
          data: { message: text },
        });
        if (/HOST IDENTIFICATION HAS CHANGED|Host key verification failed/.test(text) && session)
          session.error =
            'The worker SSH identity changed. Verify the host in your provider console before reconnecting.';
        else if (/Permission denied/.test(text) && session)
          session.error = 'SSH authentication failed for this worker.';
      });
    }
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
        throw Error('SSH tunnel did not become reachable.', { cause });
      }
      if (response.status !== 401 && response.status !== 200) throw Error('Worker is starting.');
      if (session.connection.connected) await session.connection.reconnect();
      else {
        // Gateway CSRF origin is its fixed private bootstrap origin. Transport is
        // still this rental's exclusive loopback tunnel, never a provider URL.
        const origin = session.origin;
        const post = async (route: string, body: string, failure: string, cookie?: string) => {
          const answer = await fetch(origin + route, {
            method: 'POST',
            headers: {
              'Content-Type': 'application/json',
              Origin: 'http://127.0.0.1:18080',
              ...(cookie === undefined ? {} : { Cookie: cookie }),
            },
            body,
            redirect: 'error',
            signal: AbortSignal.timeout(7000),
          });
          if (!answer.ok) {
            await answer.body?.cancel();
            throw Error(failure);
          }
          return answer;
        };
        const unlocked = await post(
          '/worker/v1/unlock',
          JSON.stringify({ pairing_secret: auth.pairing_secret }),
          'Worker authentication failed.',
        );
        const cookie = unlocked.headers
          .getSetCookie()
          .map((c) => c.split(';')[0])
          .join(';');
        await unlocked.body?.cancel();
        const reply = await post(
          '/worker/v1/pairing-codes',
          '{}',
          'Worker pairing failed.',
          cookie,
        );
        const code = ((await reply.json()) as { connection_code: string }).connection_code;
        if (typeof code !== 'string' || !code.startsWith('studio1.') || code.length > 4096)
          throw Error('Invalid worker pairing response.');
        const payload = JSON.parse(Buffer.from(code.slice(8), 'base64url').toString('utf8'));
        payload.endpoint = session.origin;
        await session.connection.pair(
          'studio1.' + Buffer.from(JSON.stringify(payload)).toString('base64url'),
        );
      }
      session.ready = true;
      this.connectionStarted.delete(w.id);
    }
    if (this.closing || this.retired.has(w.id)) {
      session.child.kill();
      this.sessions.delete(w.id);
      throw Error('Worker connection is stopping.');
    }
    return session.connection;
  }
  async prepare(
    w: RentalRecord,
    options?: { retry?: boolean; omit?: string[] },
  ): Promise<WorkerHealth> {
    const connection = await this.connection(w),
      status = await connection.status();
    if (!status)
      throw poolError(
        'connection_failed',
        'Cannot reach this worker. Reconnect or quit the rental; it may still be billed.',
        true,
        { action: 'Reconnect' },
      );
    if (!runtimeMatches(status, w))
      throw poolError(
        'incompatible_worker',
        'The worker runtime or role does not match this rental. Quit it and start a worker using the current release.',
        false,
      );
    let prep = await connection.json('/worker/v1/preparation');
    if (options?.omit)
      prep = await connection.json('/worker/v1/preparation/omit', {
        method: 'POST',
        body: { paths: options.omit, revision: prep.revision },
      });
    else if (prep.state === 'waiting' || options?.retry)
      prep = await connection
        .json('/worker/v1/preparation', {
          method: 'PUT',
          body: {
            entries: w.manifest,
            revision: prep.revision,
            credentials: {
              huggingFaceToken: credential(this.paths, 'huggingFaceToken'),
              civitaiApiToken: credential(this.paths, 'civitaiKey'),
            },
          },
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
    let capabilities: any;
    if (status.state !== 'preparing') {
      capabilities = await connection.json('/comfy/capabilities');
      if (
        capabilities.workspace_id !== connection.identity?.workspace_id ||
        capabilities.engine_session_id !== status.engine_session_id
      )
        throw new TransferIntegrityError('Worker engine changed during readiness check.');
    }
    const waitingForEngine = prep.state === 'ready' && status.state === 'preparing';
    // Existing worker timestamps describe reported transfer activity, not a
    // promise that network bytes are still moving. Older workers may omit them.
    const transferUpdates = waitingForEngine
      ? []
      : w.manifest.flatMap((entry) => {
          const file = prep.files?.find((f: any) => f.path === entry.path);
          const at: unknown = file?.state === 'downloading' ? file.updated_at : undefined;
          return typeof at === 'number' && at > 0 && at <= 8.64e12 ? [at] : [];
        });
    const lastTransferUpdate = transferUpdates.length
      ? new Date(Math.max(...transferUpdates) * 1000).toISOString()
      : undefined;
    const preparationError =
      prep.state === 'ready' && prep.error
        ? 'The worker engine failed to start or stopped. Quit this worker and start another using the current release.'
        : prep.error || prep.state === 'needs_source'
          ? 'Model preparation failed. Retry preparation after checking credentials and available worker storage.'
          : prep.state === 'ready' && !waitingForEngine && capabilities?.hardware?.ready !== true
            ? "This worker's GPU does not meet the requirements for its role or could not be verified. Quit it and choose a compatible worker."
            : prep.state === 'ready' && capabilities?.ready === false
              ? 'This worker cannot run the required model and attention kernels. Quit it and check the worker release before starting another.'
              : undefined;
    if (preparationError)
      this.diagnostics?.event({
        category: 'worker',
        operation: 'preparation.failed',
        ...rental(w),
        level: 'error',
        data: {
          error: prep.error,
          files: prep.files?.filter((file: any) => file.error),
          capabilities,
        },
      });
    const phase = enginePhase(status.execution_activity);
    return {
      workflows: Array.isArray(capabilities?.workflows)
        ? capabilities.workflows.filter((w: unknown) => typeof w === 'string')
        : undefined,
      phase,
      activity: workerPhaseLabel(phase),
      busy: status.state === 'busy',
      active_job_id: status.active_prompt_id ?? undefined,
      ready:
        prep.state === 'ready' &&
        status.state !== 'preparing' &&
        capabilities?.hardware?.ready === true &&
        capabilities?.ready === true,
      session_id: status.engine_session_id ?? undefined,
      revision: prep.revision,
      installed_loras: status.installed_loras,
      preparation: {
        ...(preparationError ? { error: preparationError } : {}),
        phase: waitingForEngine ? 'Starting generation engine' : (prep.phase ?? 'Preparing worker'),
        stage: waitingForEngine ? 'starting_engine' : prep.stage,
        bytes_per_second: waitingForEngine ? 0 : prep.bytes_per_second,
        eta_seconds: waitingForEngine ? null : prep.eta_seconds,
        stalled: !waitingForEngine && prep.stalled === true,
        ...(lastTransferUpdate ? { last_transfer_update_at: lastTransferUpdate } : {}),
        bytes_done: prep.bytes_done ?? 0,
        bytes_total: prep.bytes_total ?? 0,
        files: w.manifest.map((entry) => {
          const file = prep.files?.find((f: any) => f.path === entry.path);
          return {
            path: entry.path,
            name: path.posix.basename(entry.path),
            state: file?.state,
            optional: Boolean(entry.routes),
            ready: Boolean(file?.ready),
            omitted: prep.omitted_paths?.includes(entry.path) ?? false,
            bytes: file?.bytes_done ?? 0,
            total: entry.size,
            ...(file?.error
              ? {
                  error:
                    typeof file.error === 'string'
                      ? file.error
                      : 'Download failed. Retry preparation.',
                }
              : {}),
          };
        }),
      },
    };
  }
  async probe(w: RentalRecord): Promise<WorkerProbe> {
    // Recovery must verify an existing pairing, never learn a replacement's
    // identity via connect()'s first-time pairing path.
    let original: Identity;
    try {
      original = JSON.parse(
        readFileSync(path.join(directory(this.paths, w.id), 'worker-connection.json'), 'utf8'),
      );
      const valid = (id: unknown) => typeof id === 'string' && id;
      if (
        original.protocol_version !== 2 ||
        !valid(original.workspace_id) ||
        !valid(original.worker_instance_id)
      )
        throw Error();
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
      throw Error('Base models can only be transferred before this worker becomes ready.');
    if (this.transfers.has(w.id)) throw Error('A base model transfer is already running.');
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
    if (this.closing || this.retired.has(w.id)) throw Error('Worker connection is stopping.');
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
  async disconnect(w: RentalRecord) {
    this.connectionStarted.delete(w.id);
    this.retired.add(w.id);
    this.transfers.get(w.id)?.abort();
    this.sessions.get(w.id)?.child.kill();
    this.sessions.delete(w.id);
  }
  async close() {
    this.closing = true;
    for (const transfer of this.transfers.values()) transfer.abort();
    for (const session of this.sessions.values()) session.child.kill();
    this.sessions.clear();
    this.connectionStarted.clear();
  }
}
