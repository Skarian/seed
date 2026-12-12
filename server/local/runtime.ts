import { spawn, execFile, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { promisify } from 'node:util';
import { createServer } from 'node:net';
import { createInterface } from 'node:readline';
import { randomBytes, randomUUID } from 'node:crypto';
import { mkdir, readFile, writeFile, cp } from 'node:fs/promises';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { Type } from 'typebox';
import { Value } from 'typebox/value';
import { errorCode, isRecord, parseJson, type StudioPaths } from '../core/storage.js';
import { WorkerConnection } from '../worker/connection.js';
import { engineSpec } from '../../shared/hardware.js';
import { ffmpegPath as ffmpeg, packageRoot } from '../core/runtime.js';
import { LocalInstallation, localLease } from './installation.js';
import {
  childEnvironment,
  prepareLocalAdapters,
  type AdapterInventory,
  type AdapterProgress,
} from './adapters.js';
import type { LoraSourceManifest } from '../../shared/loras.js';

export type StopOutcome = { outcome: 'stopped' | 'stop_pending' };
type Session = {
  process: ChildProcessWithoutNullStreams;
  connection: WorkerConnection;
  recoverOnly: boolean;
  comfyOrigin: string;
  engineToken: string;
  started?: boolean;
  exited?: boolean;
  paired?: boolean;
  error?: Error;
  keepAwake?: boolean;
  stop?: Promise<StopOutcome>;
};

async function engineAction(session: Session, action: 'stop' | 'unload', timeout: number) {
  try {
    const response = await fetch(session.comfyOrigin + '/studio/' + action, {
      method: 'POST',
      headers: { 'X-Studio-Engine-Token': session.engineToken },
      redirect: 'error',
      signal: AbortSignal.timeout(timeout),
    });
    await response.body?.cancel();
    return response.ok;
  } catch {
    return false;
  }
}

const execute = promisify(execFile);
export const localRoot = (paths: StudioPaths, root?: string) =>
  path.resolve(root ?? process.env.SEED_LOCAL_ROOT ?? path.join(paths.data, 'local-worker'));
/** Whether `file` resolves outside `root`, or to `root` itself. */
function outside(root: string, file: string) {
  const relative = path.relative(root, path.resolve(file));
  return !relative || relative.split(path.sep)[0] === '..' || path.isAbsolute(relative);
}
async function availablePort() {
  const server = createServer();
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  const address = server.address();
  await new Promise<void>((resolve) => server.close(() => resolve()));
  if (typeof address !== 'object' || !address) throw Error('No local port is available.');
  return address.port;
}
/** Waits until the gateway answers; it refuses status to an unpaired caller with 401. */
async function awaitGateway(session: Session, origin: string, stderr: () => string) {
  const deadline = Date.now() + 30000;
  const status = () =>
    fetch(origin + '/worker/v1/status', { signal: AbortSignal.timeout(1000), redirect: 'error' })
      .then(async (response) => {
        await response.body?.cancel();
        return response.status;
      })
      .catch(() => undefined);
  while (!session.started || (await status()) !== 401) {
    if (session.exited)
      throw (
        session.error ??
        Error(
          stderr().includes('already belongs')
            ? 'This GPU belongs to another Seed profile.'
            : 'The local worker could not start. Inspect its local log.',
        )
      );
    if (Date.now() >= deadline) throw Error('The local worker did not start in time.');
    await delay(100);
  }
}
const PairingCode = Type.Object({ connection_code: Type.String() });
/** Unlocks a fresh gateway with its launch secret, then pairs with a code it mints. */
async function pairGateway(connection: WorkerConnection, origin: string, pairingSecret: string) {
  const post = async (route: string, body: string, failure: string, cookie?: string) => {
    const headers = { 'Content-Type': 'application/json', Origin: origin };
    const response = await fetch(origin + '/worker/v1/' + route, {
      method: 'POST',
      headers: cookie === undefined ? headers : { ...headers, Cookie: cookie },
      body,
      signal: AbortSignal.timeout(5000),
      redirect: 'error',
    });
    if (!response.ok) {
      await response.body?.cancel();
      throw Error(failure);
    }
    return response;
  };
  const secret = JSON.stringify({ pairing_secret: pairingSecret });
  const unlock = await post('unlock', secret, 'Local worker authentication failed.');
  const cookie = unlock.headers
    .getSetCookie()
    .map((value) => value.split(';')[0])
    .join(';');
  await unlock.body?.cancel();
  const mint = await post('pairing-codes', '{}', 'Local worker pairing failed.', cookie);
  const code = parseJson(await mint.text(), PairingCode, 'Local worker pairing failed.');
  await connection.pair(code.connection_code);
}

/** Owns one engine process; reservations and idle policy belong to LocalWorker. */
export class LocalRuntime {
  private current?: Session;
  private changing?: Promise<WorkerConnection>;
  private closing = false;
  private release?: () => Promise<void>;
  private adapterTransfer?: { controller: AbortController; task: Promise<AdapterInventory> };
  readonly root: string;
  readonly workspace: string;
  private paths: StudioPaths;
  constructor(paths: StudioPaths, root?: string) {
    this.paths = paths;
    this.root = localRoot(paths, root);
    this.workspace = path.join(paths.data, 'local-workspace');
  }
  async installation(): Promise<LocalInstallation | null> {
    try {
      const value: unknown = JSON.parse(
        await readFile(path.join(this.root, 'runtime-ready.json'), 'utf8'),
      );
      const spec = engineSpec();
      if (!isRecord(value) || value.revision !== spec.revision)
        throw Error('The local engine changed. Run setup again.');
      if (
        !Value.Check(LocalInstallation, value) ||
        value.device_count !== 1 ||
        value.torch !== spec.packages.torch ||
        value.kitchen !== spec.packages['comfy-kitchen'] ||
        value.aimdo !== spec.packages['comfy-aimdo'] ||
        !/^[\da-f-]{36}$/i.test(value.gpu_uuid)
      )
        throw Error('Local runtime metadata does not match the release.');
      if ([value.python, value.base_python, value.source].some((file) => outside(this.root, file)))
        throw Error('Local runtime path leaves its managed directory.');
      const { stdout } = await execute(
        'nvidia-smi.exe',
        ['--query-gpu=uuid', '--format=csv,noheader'],
        { windowsHide: true, timeout: 10000, env: childEnvironment() },
      );
      const devices = stdout
        .trim()
        .split(/\r?\n/)
        .map((item) => item.trim().replace(/^GPU-/i, '').toLowerCase());
      if (devices.length !== 1 || devices[0] !== value.gpu_uuid.toLowerCase())
        throw Error(
          'The installed local runtime belongs to different GPU hardware. Run setup again.',
        );
      return value;
    } catch (error) {
      if (errorCode(error) === 'ENOENT') return null;
      throw error;
    }
  }
  get alive() {
    return Boolean(this.current && !this.current.exited);
  }
  get recovering() {
    return this.current?.recoverOnly ?? false;
  }
  async prepareAdapters(
    sources: LoraSourceManifest[],
    onProgress: (progress: AdapterProgress) => void,
  ) {
    if (this.closing) throw Error('Local worker is closing.');
    if (this.adapterTransfer) throw Error('A local LoRA download is already running.');
    const controller = new AbortController();
    const task = (async () => {
      const python = (await this.installation())?.base_python;
      controller.signal.throwIfAborted();
      if (this.closing) throw Error('Local worker is closing.');
      if (!python) throw Error('Set up the local runtime before downloading LoRAs.');
      return prepareLocalAdapters({
        python,
        workspace: this.workspace,
        packageRoot,
        paths: this.paths,
        sources,
        onProgress,
        signal: controller.signal,
      });
    })();
    this.adapterTransfer = { controller, task };
    try {
      return await task;
    } finally {
      this.adapterTransfer = undefined;
    }
  }
  async cancelPreparation() {
    this.adapterTransfer?.controller.abort();
    await this.adapterTransfer?.task.catch(() => {});
  }
  async start(recoverOnly = false): Promise<WorkerConnection> {
    if (this.closing) throw Error('Local worker is closing.');
    this.changing ??= this.launch(recoverOnly).finally(() => {
      this.changing = undefined;
    });
    return await this.changing;
  }
  private async launch(recoverOnly: boolean) {
    const running = this.current;
    if (running && !running.exited && running.recoverOnly === recoverOnly) {
      if (running.error) throw running.error;
      return running.connection;
    }
    if ((await this.stop()).outcome !== 'stopped')
      throw Error('The local engine is still stopping.');
    if (this.closing) throw Error('Local worker is closing.');
    if (process.platform !== 'win32') throw Error('Local workers currently require Windows.');
    const installed = await this.installation();
    if (!installed) throw Error('Set up this local worker first.');
    this.release = await localLease(this.root);
    try {
      const { session, origin, pairingSecret, stderr } = await this.spawnEngine(
        installed,
        recoverOnly,
      );
      await awaitGateway(session, origin, stderr);
      await pairGateway(session.connection, origin, pairingSecret);
      session.paired = true;
      return session.connection;
    } catch (error) {
      // Stopping also releases the lease once no engine remains.
      await this.stop();
      throw error;
    }
  }
  /** Writes a one-time launch config, then starts the supervised gateway and engine. */
  private async spawnEngine(installed: LocalInstallation, recoverOnly: boolean) {
    const directory = path.join(this.root, 'instances', randomUUID());
    await mkdir(directory, { recursive: true });
    await mkdir(this.workspace, { recursive: true });
    if (!recoverOnly) {
      const nodes = path.join(installed.source, 'custom_nodes/comfy_seed');
      await cp(path.join(packageRoot, 'worker/comfy_seed'), nodes, {
        recursive: true,
        filter: (source) => !source.includes('__pycache__'),
      });
      await cp(path.join(packageRoot, 'worker/spool.py'), path.join(nodes, 'spool.py'));
    }
    const port = await availablePort();
    let enginePort = await availablePort();
    while (enginePort === port) enginePort = await availablePort();
    const origin = 'http://127.0.0.1:' + port,
      comfyOrigin = 'http://127.0.0.1:' + enginePort;
    const pairingSecret = randomBytes(32).toString('base64url'),
      engineToken = randomBytes(32).toString('base64url');
    const config = path.join(directory, 'launch.json');
    await writeFile(
      config,
      JSON.stringify({
        workspace: this.workspace,
        runtime: directory,
        models: path.join(this.root, 'models'),
        source: installed.source,
        python: installed.python,
        origin,
        comfy_origin: comfyOrigin,
        pairing_secret: pairingSecret,
        engine_token: engineToken,
        start_engine: !recoverOnly,
      }),
      { flag: 'wx', mode: 0o600 },
    );
    if (this.closing) throw Error('Local worker is closing.');
    if (!ffmpeg) throw Error('This installation has no ffmpeg.');
    const log = path.join(directory, 'gateway.log');
    const supervisor = ['-m', 'worker.local_supervisor', '--device-id', installed.gpu_uuid],
      options = ['--cwd', packageRoot, '--log', log, '--venv-python', installed.python],
      gateway = [installed.base_python, '-m', 'worker.run', '--config', config];
    const child = spawn(installed.base_python, [...supervisor, ...options, '--', ...gateway], {
      cwd: packageRoot,
      windowsHide: true,
      env: {
        ...childEnvironment(),
        PYTHONUNBUFFERED: '1',
        PYTHONPATH: packageRoot,
        PATH: path.dirname(ffmpeg) + path.delimiter + (process.env.PATH ?? ''),
      },
    });
    const session: Session = {
      process: child,
      connection: new WorkerConnection({ ...this.paths, config: directory }, origin),
      recoverOnly,
      comfyOrigin,
      engineToken,
    };
    this.current = session;
    let stderr = '';
    child.stdin.on('error', () => {});
    child.on('error', (error) => {
      session.error = error;
      session.exited = true;
    });
    child.on('close', () => (session.exited = true));
    child.stderr.on('data', (chunk: Buffer) => {
      stderr = (stderr + chunk.toString()).slice(-4000);
    });
    createInterface({ input: child.stdout }).on('line', (line) => {
      try {
        const value: unknown = JSON.parse(line);
        const event = isRecord(value) && value.event;
        if (event === 'started') session.started = true;
        else if (event === 'gateway_exit' && !session.stop) {
          session.error = Error('The local gateway stopped unexpectedly.');
          void this.stop().catch(() => {});
        }
      } catch {
        session.error = Error('Invalid local supervisor response.');
      }
    });
    return { session, origin, pairingSecret, stderr: () => stderr };
  }
  connection() {
    const current = this.current;
    if (!current || current.exited || !current.paired || current.error)
      throw current?.error ?? Error('Local worker is asleep or unavailable.');
    return current.connection;
  }
  keepAwake(wanted: boolean) {
    const current = this.current;
    if (!current || current.exited || current.keepAwake === wanted) return;
    current.keepAwake = wanted;
    current.process.stdin.write('keep_awake ' + (wanted ? 'on' : 'off') + '\n');
  }
  unloadModels() {
    const session = this.current;
    return session && !session.recoverOnly
      ? engineAction(session, 'unload', 120000)
      : Promise.resolve(true);
  }
  /** Asks the engine to end any job, free the GPU and exit, then waits for that exit. */
  stop(timeout = 120000): Promise<StopOutcome> {
    const current = this.current;
    if (!current) return this.unlock();
    return (current.stop ??= this.finish(current, timeout).finally(() => {
      current.stop = undefined;
    }));
  }
  private async finish(current: Session, timeout: number): Promise<StopOutcome> {
    // A recovery gateway loaded no GPU work; closing its pipe ends it.
    if (current.recoverOnly) current.process.stdin.end();
    const deadline = Date.now() + timeout;
    while (!current.exited && Date.now() < deadline) {
      if (!current.recoverOnly) await engineAction(current, 'stop', 1000);
      await delay(250);
    }
    if (!current.exited) return { outcome: 'stop_pending' };
    if (this.current === current) this.current = undefined;
    return this.unlock();
  }
  /** Releases the GPU lease once no engine remains. */
  private async unlock(): Promise<StopOutcome> {
    await this.release?.();
    this.release = undefined;
    return { outcome: 'stopped' };
  }
  close() {
    this.closing = true;
    void this.cancelPreparation().catch(() => {});
    return this.stop();
  }
}
