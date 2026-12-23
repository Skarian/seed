import { it, expect, vi } from 'vitest';
import { existsSync, writeFileSync, readFileSync, rmSync } from 'node:fs';
import path from 'node:path';
import { createApp } from '../server/app/http.js';
import { Diagnostics, sanitize, boundedText } from '../server/core/diagnostics.js';
it('redacts nested JSON strings in the observed Vast SSH response shape', () => {
  const response = {
    key: JSON.stringify({
      id: 1420984,
      public_key: 'public-key-fixture',
      private_key: 'private-key-fixture',
    }),
  };
  expect(JSON.parse(String(sanitize(response).key))).toEqual({
    id: 1420984,
    public_key: '[REDACTED]',
    private_key: '[REDACTED]',
  });
});
import { openDatabase } from '../server/core/db.js';
import { isRecord, type StudioPaths } from '../server/core/storage.js';
import type Database from 'better-sqlite3';
import { createProviders } from '../server/pool/providers.js';
import { fakePool, tempStudio } from './fake-pool.js';
import { WorkerPool } from '../server/pool/pool.js';
import { Loras } from '../server/loras/loras.js';
import { PoolError } from '../server/worker/errors.js';

async function fixture(
  fn: (f: { root: string; paths: StudioPaths; db: Database.Database }) => void | Promise<void>,
) {
  const { root, paths } = tempStudio('diagnostics-');
  const db = openDatabase(paths.data);
  try {
    await fn({ root, paths, db });
  } finally {
    if (db.open) db.close();
    rmSync(root, { recursive: true, force: true });
  }
}
it('identifies invalid fields without echoing submitted text or file names', async () => {
  const { root, paths } = tempStudio('private-http-');
  const host = '127.0.0.1:4311';
  const app = await createApp({ paths, port: 4311, webRoot: path.resolve('dist/web') });
  try {
    const marker = 'privateHttp7462';
    const headers = { host, origin: 'http://' + host, 'idempotency-key': 'private-field-fixture' };
    for (const [extra, field] of [
      [{ note: marker.repeat(300) }, 'note'],
      [{ loras: [{ name: marker }] }, 'LoRA'],
    ] as const) {
      const response = await app.inject({
        method: 'POST',
        url: '/api/v1/jobs',
        headers,
        payload: {
          workflow: 'text-to-image',
          prompt: marker,
          mode: 'sfw',
          output: { aspect: '16:9', size: 'image-768' },
          ...extra,
        },
      });
      expect(response.statusCode).toBe(409);
      expect(response.body).toContain(field);
      expect(response.body).not.toContain(marker);
    }
    const create = () =>
      app.inject({
        method: 'POST',
        url: '/api/v1/collections',
        headers,
        payload: { mode: 'sfw', name: marker },
      });
    expect((await create()).statusCode).toBe(201);
    const duplicate = await create();
    expect(duplicate.statusCode).toBe(409);
    expect(duplicate.body).not.toContain(marker);
    const upload = await app.inject({
      method: 'POST',
      url: '/api/v1/uploads',
      headers: {
        ...headers,
        'tus-resumable': '1.0.0',
        'upload-length': '1',
        'upload-metadata': 'filename ' + Buffer.from(marker).toString('base64'),
      },
    });
    expect(upload.statusCode).toBe(400);
    expect(upload.body).not.toContain(marker);
    expect(JSON.stringify(app.seedDiagnostics.events())).not.toContain(marker);
  } finally {
    await app.close();
    rmSync(root, { recursive: true, force: true });
  }
});
it('removes secrets recursively, from nested exceptions and URLs before persistence', () =>
  fixture(({ paths, db }) => {
    const key = 'example-private-key-123';
    writeFileSync(
      path.join(paths.config, 'credentials.json'),
      JSON.stringify({ runpodApiKey: key }),
    );
    const d = new Diagnostics(db, paths);
    d.registerSecret('pairing-very-private');
    d.event({
      category: 'provider',
      operation: 'create',
      worker_id: 'worker',
      level: 'error',
      data: {
        env: { CUSTOM: 'anything' },
        extra_env: { CUSTOM: 'unknown-private-environment' },
        log: "SECRET='unknown-quoted-secret'",
        prompt: 'private art idea',
        response: {
          message: `failed with ${key} and pairing-very-private`,
          url: 'https://files.example/model?X-Amz-Signature=do-not-log',
          nested: [{ authorization: 'other-secret' }],
        },
        error: new Error('failure ' + key, { cause: new Error('token=unrecognized-value') }),
      },
    });
    const marker = 'privateException7462';
    d.error(
      'test.error',
      Object.assign(new Error(marker, { cause: Error(marker) }), { name: marker, code: marker }),
    );
    d.error('test.string', marker);
    const stored =
      JSON.stringify(db.prepare('SELECT * FROM diagnostic_events').all()) +
      JSON.stringify(db.prepare('SELECT * FROM acquisition_failures').all());
    for (const secret of [
      key,
      'pairing-very-private',
      'do-not-log',
      'private art idea',
      'other-secret',
      'unrecognized-value',
      'anything',
      'unknown-private-environment',
      'unknown-quoted-secret',
      marker,
    ])
      expect(stored).not.toContain(secret);
    expect(stored).toContain('failed with');
    expect(stored).toContain('REDACTED');
  }));
it('drops raw adapter error bodies and request correlation while keeping public errors controlled', () =>
  fixture(async ({ paths, db }) => {
    writeFileSync(
      path.join(paths.config, 'credentials.json'),
      JSON.stringify({ vastApiKey: 'secret-test-credential' }),
    );
    const d = new Diagnostics(db, paths),
      p = createProviders(
        paths,
        () =>
          Promise.resolve(
            new Response(
              JSON.stringify({
                error: 'insufficient_funds',
                msg: 'Insufficient account balance private-provider-7462',
                token: 'secret-test-credential',
              }),
              { status: 400, headers: { 'x-request-id': 'provider-trace-123' } },
            ),
          ),
        d,
      );
    await expect(
      d.within({ worker_id: 'worker-a', request_id: 'request-a' }, () =>
        p.vast.offers('image', { image: 'image', disk_gb: 160 }),
      ),
    ).rejects.toMatchObject({ issue: { code: 'insufficient_funds' } });
    const details = d.details('worker-a');
    expect(JSON.stringify(details)).not.toContain('private-provider-7462');
    expect(JSON.stringify(details)).not.toContain('provider-trace-123');
    expect(
      details.events.some(
        (e) =>
          e.request_id === 'request-a' &&
          isRecord(e.data) &&
          e.data.status === 400 &&
          typeof e.data.exchange_id === 'string',
      ),
    ).toBe(true);
    expect(JSON.stringify(details)).not.toContain('secret-test-credential');
  }));
it('retains acquisition outcomes and failure counts after restart and detailed-log expiry', () =>
  fixture(async ({ paths, db }) => {
    const f = fakePool(db, paths),
      d = new Diagnostics(db, paths, f.deps.now),
      pool = new WorkerPool(db, new Loras(paths), f.deps, d);
    await pool.offers('image');
    await pool.launch(
      { selections: [{ offer_id: 'vast-image', quantity: 1 }], max_hourly: 1 },
      'diagnostics-launch-key',
    );
    await pool.tick();
    const w = pool.all()[0]!;
    d.annotate(w.id, {
      campaign: 'regression',
      manual_intervention: true,
      note: 'Recorded manual repair',
    });
    expect(() => d.annotate(w.id, { manual_intervention: false })).toThrow('cannot be erased');
    for (let i = 0; i < 3; i++)
      d.event({
        category: 'provider',
        operation: 'GET instance',
        worker_id: w.id,
        level: 'error',
        data: { status: 503, response: { message: 'Temporarily unavailable' } },
      });
    await pool.action(w.id, 'quit');
    await pool.close();
    const before = d.history();
    expect(before.summary.ready).toBe(1);
    expect(before.summary.manually_assisted).toBe(1);
    expect(before.summary.ready_without_recovery).toBe(0);
    const reopened = new Diagnostics(db, paths, () => Date.now() + 91 * 86400000);
    reopened.event({ category: 'server', operation: 'restart' });
    expect(reopened.details(w.id).events).toHaveLength(0);
    expect(
      reopened.details(w.id).failures.find((x) => x.operation === 'GET instance')?.occurrences,
    ).toBe(3);
    expect(reopened.history().items[0]!.released_at).toBeTruthy();
    expect(reopened.details(w.id).milestones.length).toBeGreaterThan(1);
    db.close();
    const db2 = openDatabase(paths.data);
    try {
      expect(new Diagnostics(db2, paths).history().items[0]!.campaign).toBe('regression');
    } finally {
      db2.close();
    }
  }));
it('bounds response streams before decoding and rejects oversized error bodies', async () => {
  await expect(boundedText(new Response('x'.repeat(1025)), 1024)).rejects.toThrow('limit');
  expect(sanitize({ error: { password: 'hidden', message: 'useful' } })).toEqual({
    error: { password: '[REDACTED]', message: 'useful' },
  });
});
it('surfaces broken diagnostic storage without blocking provider cleanup', () =>
  fixture(async ({ paths, db }) => {
    const stderr = vi.spyOn(process.stderr, 'write').mockReturnValue(true);
    const f = fakePool(db, paths),
      d = new Diagnostics(db, paths, f.deps.now),
      pool = new WorkerPool(db, new Loras(paths), f.deps, d);
    try {
      await pool.offers('image');
      await pool.launch(
        { selections: [{ offer_id: 'vast-image', quantity: 1 }], max_hourly: 1 },
        'diagnostics-failed-disk',
      );
      await pool.tick();
      const w = pool.all()[0]!;
      for (const table of ['diagnostic_events', 'acquisition_events', 'acquisition_history'])
        db.exec(
          `CREATE TRIGGER fail_${table} BEFORE INSERT ON ${table} BEGIN SELECT RAISE(FAIL, 'test diagnostic storage unavailable'); END`,
        );
      await pool.action(w.id, 'quit');
      await pool.tick();
      expect(pool.all()[0]!.state).toBe('released');
      expect(d.history().diagnostics_write_failed).toBe(true);
      expect(readFileSync(path.join(paths.log, 'diagnostics-errors.jsonl'), 'utf8')).toContain(
        'diagnostics_write_failed',
      );
      expect(stderr).toHaveBeenCalledTimes(1);
    } finally {
      await pool.close();
      stderr.mockRestore();
    }
  }));
it('ignores events after shutdown instead of reporting broken storage', () =>
  fixture(({ paths, db }) => {
    const stderr = vi.spyOn(process.stderr, 'write').mockReturnValue(true);
    try {
      const d = new Diagnostics(db, paths);
      db.close();
      d.event({ category: 'server', operation: 'http.response', level: 'warn', data: {} });
      expect(stderr).not.toHaveBeenCalled();
      expect(existsSync(path.join(paths.log, 'diagnostics-errors.jsonl'))).toBe(false);
    } finally {
      stderr.mockRestore();
    }
  }));
it('waits for the provider release retry window and then verifies deletion automatically', () =>
  fixture(async ({ paths, db }) => {
    const f = fakePool(db, paths);
    await f.ready();
    const w = f.pool.all()[0]!;
    f.providers.vast.destroy.mockRejectedValueOnce(
      new PoolError({ code: 'rate_limited', message: 'Rate limited', retryable: true }, true, 3000),
    );
    await f.pool.action(w.id, 'quit');
    await f.pool.tick();
    expect(f.pool.all()[0]!.state).toBe('releasing');
    f.advance(2000);
    await f.pool.tick();
    expect(f.providers.vast.destroy).toHaveBeenCalledTimes(1);
    f.advance(1000);
    await f.pool.tick();
    await new Promise((resolve) => setImmediate(resolve));
    expect(f.providers.vast.destroy).toHaveBeenCalledTimes(2);
    expect(f.pool.all()[0]!.state).toBe('released');
    await f.pool.close();
  }));
