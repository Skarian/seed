import { expect, it, vi } from 'vitest';
import { createServer } from 'node:http';
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { WorkerConnection } from '../server/worker/connection.js';
import { PoolWorkerDriver } from '../server/pool/worker-driver.js';
import { Diagnostics } from '../server/core/diagnostics.js';
import { openDatabase } from '../server/core/db.js';
import { Type } from 'typebox';
import { Value } from 'typebox/value';
import { rentalRecord, serverPort, tempStudio } from './fake-pool.js';

const worker = rentalRecord({
  id: 'worker-fixture',
  worker_class: 'image',
  session_id: 'engine-fixture',
});
const SubmissionEvent = Type.Object({
  stage: Type.String(),
  outcome: Type.String(),
  post_invoked: Type.Boolean(),
  error_class: Type.Optional(Type.String()),
  status: Type.Optional(Type.Number()),
});
/** Always hands out one prepared connection instead of opening an SSH tunnel. */
class FixtureDriver extends PoolWorkerDriver {
  fixed?: WorkerConnection;
  protected override connection() {
    if (!this.fixed) throw Error('The fixture connection is not ready.');
    return Promise.resolve(this.fixed);
  }
}
const envelope = {
  prompt_id: 'cbe792a7-8e18-486f-87f4-7c90c9234694',
  prompt: { private_fixture: 'synthetic-private-graph' },
  route: 'image',
  loras: [],
};

const statusRequest = { method: 'GET', url: '/worker/v1/status' };
it('retains terminal persistence failures through the real status parser without exposing private fields', () =>
  fixture(async (f) => {
    f.state.identity.terminal_error = {
      job_id: 'attempt-fixture',
      message: 'synthetic-private-error',
    };
    f.state.identity.execution_activity = {
      phase: 'sampling',
      percent: 42,
      private: 'synthetic-private-extra',
    };
    const status = await f.connection.status({ fresh: true });
    expect(status?.terminal_error).toEqual({
      job_id: 'attempt-fixture',
      message: 'The local engine could not persist its terminal output record.',
    });
    expect(status?.execution_activity).toEqual({ phase: 'sampling', percent: 42 });
    expect(JSON.stringify(status)).not.toContain('synthetic-private');
    expect(f.posts).toEqual([]);
  }));
async function setup() {
  const { root, paths } = tempStudio('worker-submission-');
  const db = openDatabase(paths.data);
  const requests: Array<{ method: string; url: string }> = [],
    posts: unknown[] = [];
  const state = {
    stall: false,
    identity: {} as Record<string, unknown>,
    postStatus: 200,
    postBody: '{}',
    statusGate: undefined as Promise<void> | undefined,
    uploaded: {} as Record<string, unknown>,
  };
  const server = createServer((req, res) => {
    requests.push({ method: req.method!, url: req.url! });
    if (req.url === '/worker/v1/status') {
      if (state.stall) return;
      void (state.statusGate ?? Promise.resolve()).then(() => {
        res.setHeader('Content-Type', 'application/json');
        res.end(
          JSON.stringify({
            protocol_version: 2,
            runtime_revision: 'seed-pool-v2',
            worker_class: 'image',
            worker_instance_id: 'instance-fixture',
            workspace_id: 'workspace-fixture',
            state: 'ready',
            engine_session_id: 'engine-fixture',
            active_prompt_id: null,
            preparation: { phase: 'ready' },
            ...state.identity,
          }),
        );
      });
      return;
    }
    if (req.url === '/comfy/upload' && req.method === 'POST') {
      req.resume();
      req.on('end', () => {
        res.setHeader('Content-Type', 'application/json');
        res.end(JSON.stringify(state.uploaded));
      });
      return;
    }
    if (req.url === '/comfy/prompt' && req.method === 'POST') {
      let raw = '';
      req.setEncoding('utf8');
      req.on('data', (chunk) => {
        raw += chunk;
      });
      req.on('end', () => {
        posts.push(JSON.parse(raw));
        res.writeHead(state.postStatus, { 'Content-Type': 'application/json' });
        res.end(state.postBody);
      });
      return;
    }
    res.writeHead(404);
    res.end();
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const origin = 'http://127.0.0.1:' + serverPort(server);
  const savedConnection = JSON.stringify({
    endpoint: origin,
    worker_credential: 'synthetic-worker-credential-'.repeat(3),
    worker_instance_id: 'instance-fixture',
    workspace_id: 'workspace-fixture',
    protocol_version: 2,
  });
  writeFileSync(path.join(paths.config, 'worker-connection.json'), savedConnection);
  const workerDirectory = path.join(paths.config, 'workers', worker.id);
  mkdirSync(workerDirectory, { recursive: true });
  writeFileSync(path.join(workerDirectory, 'worker-connection.json'), savedConnection);
  const connection = new WorkerConnection(paths, origin),
    driver = new FixtureDriver(paths, new Diagnostics(db, paths));
  driver.fixed = connection;
  const events = () =>
    db
      .prepare<[], { data_json: string }>(
        "SELECT data_json FROM diagnostic_events WHERE operation='submission.transport' ORDER BY id",
      )
      .all()
      .map((row) => {
        const event: unknown = JSON.parse(row.data_json);
        if (!Value.Check(SubmissionEvent, event)) throw Error('Unexpected submission event.');
        return event;
      });
  const close = async () => {
    await driver.close();
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    vi.restoreAllMocks();
    db.close();
    rmSync(root, { recursive: true, force: true });
  };
  return { root, connection, driver, state, requests, posts, events, close };
}
async function fixture(run: (f: Awaited<ReturnType<typeof setup>>) => Promise<void>) {
  const f = await setup();
  try {
    await run(f);
  } finally {
    await f.close();
  }
}

it('distinguishes a cached verification timeout from an invoked POST and recovers with a fresh read-only probe', () =>
  fixture(async (f) => {
    const timeout = AbortSignal.timeout.bind(AbortSignal);
    vi.spyOn(AbortSignal, 'timeout').mockImplementation((ms) => timeout(ms === 7000 ? 30 : ms));
    f.state.stall = true;
    expect(await f.connection.status()).toBeNull();
    await expect(f.driver.submit(worker, envelope)).rejects.toMatchObject({ name: 'TimeoutError' });
    expect(f.requests).toEqual([statusRequest]);
    expect(f.posts).toEqual([]);
    const firstFailure = f.events().find((event) => event.outcome === 'failed');
    expect(firstFailure).toMatchObject({
      stage: 'identity_verification',
      post_invoked: false,
      error_class: 'TimeoutError',
    });
    f.state.stall = false;
    expect(await f.driver.probe(worker)).toEqual({
      state: 'ready',
      session_id: 'engine-fixture',
      active_job_id: undefined,
      workspace_id: 'workspace-fixture',
      worker_instance_id: 'instance-fixture',
    });
    await f.driver.submit(worker, envelope);
    expect(f.posts).toEqual([envelope]);
    expect(f.requests).toEqual([
      statusRequest,
      statusRequest,
      { method: 'POST', url: '/comfy/prompt' },
    ]);
    expect(f.events()).toContainEqual(firstFailure);
    expect(f.events()).toContainEqual(
      expect.objectContaining({ stage: 'submission_post', outcome: 'invoked', post_invoked: true }),
    );
    expect(JSON.stringify(f.events())).not.toContain('synthetic-private-graph');
  }));

it.each(['workspace_id', 'worker_instance_id'])(
  'fresh probing rejects changed %s even after a successful cached status',
  (key) =>
    fixture(async (f) => {
      expect(await f.connection.status()).toMatchObject({ state: 'ready' });
      f.state.identity[key] = 'different-identity';
      await expect(f.driver.probe(worker)).rejects.toMatchObject({
        issue: { code: 'connection_failed' },
      });
      await expect(f.driver.submit(worker, envelope)).rejects.toThrow('identity');
      expect(f.requests).toEqual([statusRequest, statusRequest]);
      expect(f.posts).toEqual([]);
      expect(f.events().at(-1)).toMatchObject({
        stage: 'identity_verification',
        post_invoked: false,
        error_class: 'TransferIntegrityError',
      });
    }),
);

it('rejects a status from another worker protocol and submits nothing', () =>
  fixture(async (f) => {
    f.state.identity.protocol_version = 1;
    expect(await f.connection.status({ fresh: true })).toBeNull();
    await expect(f.driver.probe(worker)).rejects.toMatchObject({
      issue: { code: 'connection_failed' },
    });
    await expect(f.driver.submit(worker, envelope)).rejects.toThrow('Unexpected worker identity.');
    expect(f.posts).toEqual([]);
    expect(f.events().at(-1)).toMatchObject({
      stage: 'identity_verification',
      post_invoked: false,
    });
  }));

it('accepts an uploaded reference only when the worker reports the same file', () =>
  fixture(async (f) => {
    const file = path.join(f.root, 'reference.png'),
      bytes = Buffer.from('synthetic reference');
    writeFileSync(file, bytes);
    const stored = {
      name: 'reference.png',
      subfolder: 'seed/job-fixture',
      type: 'input',
      size: bytes.length,
      sha256: createHash('sha256').update(bytes).digest('hex'),
    };
    f.state.uploaded = stored;
    await f.connection.upload('job-fixture', file, 'reference.png');
    for (const change of [
      { sha256: 'a'.repeat(64) },
      { size: String(bytes.length) },
      { type: 1 },
    ]) {
      f.state.uploaded = { ...stored, ...change };
      await expect(f.connection.upload('job-fixture', file, 'reference.png')).rejects.toThrow(
        'Worker could not verify the uploaded reference.',
      );
    }
  }));

it('records an invoked POST rejection without retaining its private response body', () =>
  fixture(async (f) => {
    const marker = 'synthetic-private-response';
    f.state.postStatus = 409;
    f.state.identity.protocol_version = 3;
    f.state.postBody = JSON.stringify({
      code: 'queue_busy',
      error: marker,
      prompt: marker,
      credential: marker,
    });
    await expect(f.driver.submit(worker, envelope)).rejects.toMatchObject({
      status: 409,
      code: 'queue_busy',
    });
    expect(f.posts).toEqual([envelope]);
    expect(f.events().at(-1)).toMatchObject({
      stage: 'submission_post',
      outcome: 'failed',
      post_invoked: true,
      error_class: 'WorkerHttpError',
      code: 'queue_busy',
      status: 409,
    });
    const saved = JSON.stringify(f.events());
    expect(saved).not.toContain(marker);
    expect(saved).not.toContain('synthetic-private-graph');
  }));

it('runs the final cancellation fence after asynchronous verification and prevents the HTTP POST', () =>
  fixture(async (f) => {
    let release!: () => void,
      cancelled = false;
    f.state.statusGate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const beforePost = vi.fn(() => {
      if (cancelled) throw Error('Request was cancelled before submission.');
    });
    const submitted = f.driver.submit(worker, envelope, { beforePost });
    try {
      await vi.waitFor(() => expect(f.requests).toEqual([statusRequest]));
      expect(beforePost).not.toHaveBeenCalled();
      cancelled = true;
      release();
      await expect(submitted).rejects.toThrow('cancelled before submission');
      expect(beforePost).toHaveBeenCalledOnce();
      expect(f.requests).toEqual([statusRequest]);
      expect(f.posts).toEqual([]);
      expect(f.events().at(-1)).toMatchObject({
        stage: 'submission_gate',
        outcome: 'failed',
        post_invoked: false,
      });
    } finally {
      release();
      await submitted.catch(() => {});
    }
  }));

it('allowlists error classes instead of retaining arbitrary exception names or details', () =>
  fixture(async (f) => {
    const marker = 'synthetic-private-error';
    vi.spyOn(f.connection, 'json').mockRejectedValue(
      Object.assign(new Error(marker, { cause: { body: marker } }), { name: marker }),
    );
    await expect(f.driver.submit(worker, envelope)).rejects.toMatchObject({ name: marker });
    expect(f.events().at(-1)).toMatchObject({
      stage: 'identity_verification',
      outcome: 'failed',
      post_invoked: false,
      error_class: 'UnknownError',
    });
    expect(JSON.stringify(f.events())).not.toContain(marker);
    expect(f.posts).toEqual([]);
  }));
