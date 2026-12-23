import { it, expect, vi } from 'vitest';
import { mkdirSync, rmSync, writeFileSync, readFileSync, statSync } from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { spawn, type ChildProcess } from 'node:child_process';
import { once } from 'node:events';
import { PoolWorkerDriver } from '../server/pool/worker-driver.js';
import type { Session, startSession } from '../server/pool/ssh-session.js';
import { WorkerHttpError } from '../server/worker/transfer.js';
import { resolvePaths, type StudioPaths } from '../server/core/storage.js';
import { WorkerConnection, type WorkerStatus } from '../server/worker/connection.js';
import type { RentalRecord, WorkerOutput } from '../server/worker/contracts.js';
import { rentalRecord, tempStudio } from './fake-pool.js';

const worker = rentalRecord({ id: 'worker', worker_class: 'video', session_id: 'session' });
const ready: WorkerStatus = {
  protocol_version: 2,
  runtime_revision: 'seed-pool-v2',
  worker_class: 'video',
  state: 'ready',
  workspace_id: 'workspace',
  worker_instance_id: 'instance',
  engine_session_id: 'session',
  installed_loras: [],
  terminal_error: null,
};
const starting: WorkerStatus = { ...ready, state: 'preparing', engine_session_id: null };
const engine = { ready: true, hardware: { ready: true }, workspace_id: 'workspace' };
const capable = { ...engine, engine_session_id: 'session' };
const preparedReply = { state: 'ready', revision: 0, files: [] };
type Options = { method?: string };
/** A worker connection whose replies the test sets, with the real reply validation. */
function fakeConnection(paths: StudioPaths) {
  const mocks = {
    identity: { workspace_id: 'workspace', worker_instance_id: 'instance' },
    status: vi.fn((_options?: { fresh?: boolean }) => Promise.resolve<WorkerStatus | null>(ready)),
    json: vi.fn((route: string, _options?: Options): Promise<unknown> =>
      Promise.resolve(
        route === '/worker/v1/preparation'
          ? preparedReply
          : route === '/comfy/capabilities'
            ? capable
            : {},
      ),
    ),
    request: vi.fn((_route: string, _options?: object) => Promise.resolve(new Response())),
  };
  class Fake extends WorkerConnection {
    override get identity() {
      return mocks.identity;
    }
    override status(options?: { fresh?: boolean }) {
      return mocks.status(options);
    }
    override json(route: string, options?: Options) {
      return mocks.json(route, options);
    }
    override request(route: string, options?: object) {
      return mocks.request(route, options);
    }
  }
  return Object.assign(mocks, { connection: new Fake({ ...paths, config: paths.data }) });
}
/** Opens the SSH tunnel sessions a test chooses. */
const tunnels = vi.fn<typeof startSession>();
/** Hands out the fake connection, or opens a tunnel session when it has none. */
class FixtureDriver extends PoolWorkerDriver {
  fake?: WorkerConnection;
  readonly opened = vi.fn();
  protected override connection(w: RentalRecord) {
    this.opened(w.id);
    return this.fake ? Promise.resolve(this.fake) : super.connection(w);
  }
}
const ssh = { host: '127.0.0.1', port: 22, user: 'root' };
const tunnelled = { ...worker, resource: { id: 'rental', status: 'running', ssh } };
/** A tunnel session over `child` that has already paired. */
const pairedSession = (child: ChildProcess, connection: WorkerConnection): Session => ({
  child,
  connection,
  origin: 'http://127.0.0.1:12345',
  startedAt: Date.now(),
  ready: true,
});
async function fixture(
  fn: (
    driver: FixtureDriver,
    connection: ReturnType<typeof fakeConnection>,
    root: string,
  ) => Promise<void>,
) {
  const { root, paths } = tempStudio('worker-');
  const connectionDirectory = path.join(paths.config, 'workers', worker.id);
  mkdirSync(connectionDirectory, { recursive: true });
  writeFileSync(
    path.join(connectionDirectory, 'worker-connection.json'),
    JSON.stringify({
      protocol_version: 2,
      workspace_id: 'workspace',
      worker_instance_id: 'instance',
    }),
  );
  const connection = fakeConnection(paths);
  tunnels.mockReset();
  const driver = new FixtureDriver(paths, undefined, tunnels);
  driver.fake = connection.connection;
  try {
    await fn(driver, connection, root);
  } finally {
    await driver.close();
    rmSync(root, { recursive: true, force: true });
  }
}
it('preserves authentication failure from an exited SSH process until reconnect', () =>
  fixture(async (driver, c) => {
    const child = spawn(process.execPath, ['-e', 'process.exit(255)']);
    await once(child, 'exit');
    const session = pairedSession(child, c.connection);
    tunnels.mockReturnValue(session);
    driver.fake = undefined;
    await driver.prepare(tunnelled);
    session.error = 'SSH authentication failed for this worker.';
    await expect(driver.prepare(tunnelled)).rejects.toMatchObject({
      issue: { code: 'ssh_failed', action: 'Reconnect' },
    });
    expect(tunnels).toHaveBeenCalledOnce();
  }));
it('probes the original engine freshly without preparing models or mutating the worker', () =>
  fixture(async (driver, c) => {
    expect(await driver.probe(worker)).toEqual({
      state: 'ready',
      session_id: 'session',
      active_job_id: undefined,
      workspace_id: 'workspace',
      worker_instance_id: 'instance',
    });
    expect(c.status).toHaveBeenCalledWith({ fresh: true });
    expect(c.json).not.toHaveBeenCalled();
    c.status.mockResolvedValue({ ...ready, state: 'busy', active_prompt_id: 'assigned-job' });
    expect(await driver.probe(worker)).toMatchObject({
      state: 'busy',
      active_job_id: 'assigned-job',
    });
    c.status.mockResolvedValue(null);
    await expect(driver.probe(worker)).rejects.toMatchObject({
      issue: { code: 'connection_failed' },
    });
    expect(c.json).not.toHaveBeenCalled();
  }));
it('rejects recovery probes for mismatched worker identity, runtime or role', () =>
  fixture(async (driver, c) => {
    const changes: Partial<WorkerStatus>[] = [
      { workspace_id: 'other' },
      { worker_instance_id: 'other' },
      { worker_class: 'image' },
      { runtime_revision: 'other' },
    ];
    for (const change of changes) {
      c.status.mockResolvedValue({ ...ready, ...change });
      await expect(driver.probe(worker)).rejects.toThrow('does not match');
    }
    expect(c.json).not.toHaveBeenCalled();
  }));
it('does not connect or pair when the original saved worker identity is missing or invalid', () =>
  fixture(async (driver, c, root) => {
    const file = path.join(
      resolvePaths(root).config,
      'workers',
      worker.id,
      'worker-connection.json',
    );
    rmSync(file);
    await expect(driver.probe(worker)).rejects.toThrow('original worker identity is unavailable');
    for (const saved of [
      '{}',
      '{invalid',
      JSON.stringify({ protocol_version: 2, workspace_id: 'workspace' }),
    ]) {
      writeFileSync(file, saved);
      await expect(driver.probe(worker)).rejects.toThrow('original worker identity is unavailable');
    }
    expect(driver.opened).not.toHaveBeenCalled();
    expect(c.status).not.toHaveBeenCalled();
    expect(c.json).not.toHaveBeenCalled();
  }));
it('does not probe a cached connection that differs from the recorded original identity', () =>
  fixture(async (driver, c) => {
    c.identity = { workspace_id: 'other', worker_instance_id: 'instance' };
    await expect(driver.probe(worker)).rejects.toThrow('recorded original worker');
    expect(c.status).not.toHaveBeenCalled();
    expect(c.json).not.toHaveBeenCalled();
  }));
it('reports a rejected preparation request separately from connection failures', () =>
  fixture(async (driver, c) => {
    c.json.mockImplementation((_route: string, options?: Options) =>
      options?.method === 'PUT'
        ? Promise.reject(new WorkerHttpError(400))
        : Promise.resolve({ state: 'waiting', revision: 0 }),
    );
    await expect(driver.prepare(worker)).rejects.toMatchObject({
      issue: { code: 'preparation_failed', retryable: false },
    });
  }));
it('waits for engine startup before judging GPU capability', () =>
  fixture(async (driver, c) => {
    c.status.mockResolvedValue(starting);
    const health = await driver.prepare(worker);
    expect(health.ready).toBe(false);
    expect(health.preparation.error).toBeUndefined();
    expect(health.preparation.phase).toBe('Starting generation engine');
    expect(health.preparation.stage).toBe('starting_engine');
    expect(health.preparation.eta_seconds).toBeNull();
    expect(c.json.mock.calls.map(([route]) => route)).not.toContain('/comfy/capabilities');
  }));
it('forwards live transfer measurements without treating downloaded bytes as readiness', () =>
  fixture(async (driver, c) => {
    c.status.mockResolvedValue(starting);
    c.json.mockResolvedValue({
      state: 'preparing',
      stage: 'downloading',
      phase: 'Downloading models',
      revision: 0,
      bytes_done: 400,
      bytes_total: 1000,
      bytes_per_second: 100,
      eta_seconds: 6,
      stalled: false,
      files: [],
    });
    const health = await driver.prepare(worker);
    expect(health.ready).toBe(false);
    expect(health.preparation).toMatchObject({
      stage: 'downloading',
      bytes_done: 400,
      bytes_total: 1000,
      bytes_per_second: 100,
      eta_seconds: 6,
      stalled: false,
    });
  }));
it('forwards only known active-file transfer report times, including stale reports', () =>
  fixture(async (driver, c) => {
    const at = 1750000000;
    const file = (name: string, size: number) => ({ path: name, size, url: '', sha256: '' });
    const record = { ...worker, manifest: [file('model', 1000), file('encoder', 500)] };
    c.status.mockResolvedValue(starting);
    c.json.mockResolvedValue({
      state: 'preparing',
      stage: 'downloading',
      stalled: true,
      files: [
        { path: 'model', state: 'downloading', updated_at: at },
        { path: 'encoder', state: 'needs_source', updated_at: at + 100, error: 'privateFile7462' },
        { path: 'not-in-manifest', state: 'downloading', updated_at: at + 200 },
      ],
    });
    const prep = (await driver.prepare(record)).preparation;
    expect(prep.last_transfer_update_at).toBe(new Date(at * 1000).toISOString());
    expect(prep.files[1]?.error).toBe('Download failed. Retry preparation.');
    for (const updated_at of [undefined, '1750000000', NaN, Infinity, -1, 9e12]) {
      c.json.mockResolvedValue({
        state: 'preparing',
        stage: 'downloading',
        files: [{ path: 'model', state: 'downloading', updated_at }],
      });
      expect((await driver.prepare(record)).preparation.last_transfer_update_at).toBeUndefined();
    }
    c.json.mockResolvedValue({
      state: 'ready',
      stage: 'pending',
      files: [{ path: 'model', state: 'downloading', updated_at: at }],
    });
    expect((await driver.prepare(record)).preparation.last_transfer_update_at).toBeUndefined();
  }));
it('reports missing status as a connection failure and retains rental identity when replacing a stalled tunnel', () =>
  fixture(async (driver, c) => {
    c.status.mockResolvedValueOnce(null);
    await expect(driver.prepare(worker)).rejects.toMatchObject({
      issue: { code: 'connection_failed', retryable: true },
    });
    const child = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 60000)']);
    const kill = vi.spyOn(child, 'kill');
    tunnels.mockReturnValue(pairedSession(child, c.connection));
    driver.fake = undefined;
    await driver.prepare(tunnelled);
    await driver.reconnect(tunnelled);
    expect(kill).toHaveBeenCalledOnce();
    // The stalled tunnel is gone and the rental is not retired: the next check opens a new one.
    await driver.prepare(tunnelled);
    expect(tunnels).toHaveBeenCalledTimes(2);
  }));
it('rejects disconnect and close when a tunnel cannot be stopped', () =>
  fixture(async (driver, c) => {
    const child = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 60000)']);
    const kill = vi.spyOn(child, 'kill').mockImplementation(() => {
      throw Error('Fixture tunnel cannot stop.');
    });
    tunnels.mockReturnValue(pairedSession(child, c.connection));
    driver.fake = undefined;
    await driver.prepare(tunnelled);
    await expect(driver.disconnect(tunnelled)).rejects.toThrow('Fixture tunnel cannot stop.');
    await expect(driver.close()).rejects.toThrow('Fixture tunnel cannot stop.');
    kill.mockRestore();
  }));
it('requires matching engine capability readiness, including the attention kernels', () =>
  fixture(async (driver, c) => {
    const reply = (capabilities: object) => (route: string) =>
      Promise.resolve(route.includes('capabilities') ? capabilities : preparedReply);
    c.json.mockImplementation(reply({ ...capable, ready: false }));
    const health = await driver.prepare(worker);
    expect(health.ready).toBe(false);
    expect(health.preparation.error).toContain('attention kernels');
    c.json.mockImplementation(reply({ ...engine, engine_session_id: 'other' }));
    await expect(driver.prepare(worker)).rejects.toThrow('engine changed');
  }));
it('does not schedule a worker with incompatible or unverified physical GPU hardware', () =>
  fixture(async (driver, c) => {
    expect((await driver.prepare(worker)).ready).toBe(true);
    for (const hardware of [{ ready: false }, undefined]) {
      c.json.mockImplementation((route: string) =>
        Promise.resolve(route.includes('capabilities') ? { ...capable, hardware } : preparedReply),
      );
      const health = await driver.prepare(worker);
      expect(health.ready).toBe(false);
      expect(health.preparation.error).toContain('GPU');
    }
  }));
it('surfaces failed preparation even when a subprocess failed before reporting an individual file', () =>
  fixture(async (driver, c) => {
    c.json.mockResolvedValue({
      state: 'needs_source',
      revision: 0,
      files: [],
      error: { message: 'private provider diagnostics' },
    });
    c.status.mockResolvedValue(starting);
    const health = await driver.prepare(worker);
    expect(health.preparation.error).toContain('Model preparation failed');
    expect(JSON.stringify(health)).not.toContain('private provider diagnostics');
  }));
it('checks receipt identity and the original manifest bytes before accepting remote outputs', () =>
  fixture(async (driver, c) => {
    const manifest = {
        job_id: 'job',
        workspace_id: 'workspace',
        engine_session_id: 'session',
        state: 'completed',
        outputs: [],
      },
      bytes = JSON.stringify(manifest);
    c.json.mockResolvedValue({
      submission: { job_id: 'job', workspace_id: 'workspace', engine_session_id: 'session' },
      manifest,
      manifest_bytes: bytes,
      manifest_digest: createHash('sha256').update(bytes).digest('hex'),
    });
    expect((await driver.receipt(worker, 'job'))?.manifest?.state).toBe('completed');
    await expect(driver.receipt(worker, 'different-job')).rejects.toThrow('identity');
    c.json.mockResolvedValue({
      submission: { job_id: 'job', workspace_id: 'workspace' },
      manifest,
      manifest_bytes: bytes,
      manifest_digest: 'wrong',
    });
    await expect(driver.receipt(worker, 'job')).rejects.toThrow('integrity');
  }));
it('resumes exact byte ranges, verifies the checksum, and publishes only a complete output', () =>
  fixture(async (driver, c, root) => {
    const bytes = Buffer.from('verified output'),
      target = path.join(root, 'output.png');
    const output: WorkerOutput = {
      id: '0',
      path: 'seed/job/output.png',
      size: bytes.length,
      sha256: createHash('sha256').update(bytes).digest('hex'),
      mime_type: 'image/png',
    };
    writeFileSync(target + '.part', bytes.subarray(0, 4));
    c.request.mockResolvedValue(
      new Response(bytes.subarray(4), {
        status: 206,
        headers: { 'Content-Range': `bytes 4-${bytes.length - 1}/${bytes.length}` },
      }),
    );
    await driver.download(worker, 'job', output, target);
    expect(readFileSync(target)).toEqual(bytes);
    expect(c.request.mock.calls[0]?.[1]).toEqual({ range: 4 });
  }));
it('clears a corrupt partial file so a save retry can download clean bytes', () =>
  fixture(async (driver, c, root) => {
    const bytes = Buffer.from('good'),
      target = path.join(root, 'output.png'),
      output: WorkerOutput = {
        id: '0',
        path: 'output.png',
        size: 4,
        sha256: createHash('sha256').update(bytes).digest('hex'),
        mime_type: 'image/png',
      };
    writeFileSync(target + '.part', 'evil');
    await expect(driver.download(worker, 'job', output, target)).rejects.toThrow('checksum');
    expect(statSync(target + '.part').size).toBe(0);
    c.request.mockResolvedValue(new Response(bytes));
    await driver.download(worker, 'job', output, target);
    expect(readFileSync(target)).toEqual(bytes);
  }));
