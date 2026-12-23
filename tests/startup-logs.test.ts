import { it, expect, vi } from 'vitest';
import { rmSync } from 'node:fs';
import { openDatabase } from '../server/core/db.js';
import { StartupLogs } from '../server/pool/startup-logs.js';
import { Diagnostics } from '../server/core/diagnostics.js';
import { LogCollectionError } from '../server/pool/provider-logs.js';
import type {
  RentalRecord,
  ProviderDriver,
  ProviderStartupLog,
} from '../server/worker/contracts.js';
import { rentalRecord, tempStudio } from './fake-pool.js';

function setup() {
  const { root, paths } = tempStudio('startup-');
  const db = openDatabase(paths.data);
  let now = Date.now();
  const d = new Diagnostics(db, paths, () => now),
    logs = new StartupLogs(db, d, () => now);
  const w = rentalRecord({
    id: 'worker',
    provider: 'vast',
    state: 'starting',
    manifest: [{ path: 'model.bin', url: 'https://example.test/model', sha256: '0', size: 1 }],
    resource: { id: 'resource', status: 'loading' },
  });
  // The saved snapshot is the worker as it stood before each change.
  let saved: RentalRecord | null = null;
  function save(change: Partial<RentalRecord> = {}, observe = true) {
    const old = saved;
    Object.assign(w, change);
    db.prepare(
      'INSERT INTO pool_workers VALUES (?,?) ON CONFLICT(id) DO UPDATE SET snapshot_json=excluded.snapshot_json',
    ).run(w.id, JSON.stringify(w));
    saved = structuredClone(w);
    if (observe) logs.observe(w, old);
  }
  save();
  return {
    root,
    db,
    w,
    logs,
    d,
    save,
    advance: (ms = 60000) => {
      now += ms;
    },
    restart: () => new StartupLogs(db, d, () => now),
  };
}
async function fixture(run: (f: ReturnType<typeof setup>) => Promise<void> | void) {
  const f = setup();
  try {
    await run(f);
  } finally {
    f.logs.close();
    f.db.close();
    rmSync(f.root, { recursive: true, force: true });
  }
}
const result = {
  source: 'Vast startup',
  text: 'Downloading container layer privateBoot7462, 0 failed',
  truncated: false,
};
const unused = () => Promise.reject(Error('Startup logs use only log collection.'));
const driver = (collectStartupLogs: ProviderDriver['collectStartupLogs']): ProviderDriver => ({
  configured: () => true,
  offers: unused,
  create: unused,
  find: unused,
  destroy: unused,
  collectStartupLogs,
});
const modelFile = {
  path: 'model.bin',
  name: 'Model',
  optional: false,
  ready: false,
  state: 'downloading',
} as const;
const preparation: NonNullable<RentalRecord['preparation']> = {
  phase: 'downloading',
  stage: 'downloading' as const,
  bytes_done: 10,
  bytes_total: 100,
  files: [modelFile],
};

it('coalesces reads, throttles and serves cache without any new provider call', () =>
  fixture(async ({ logs, w }) => {
    let resolve!: (r: ProviderStartupLog) => void;
    const collect = vi.fn(
        (_worker: RentalRecord, _signal: AbortSignal) =>
          new Promise<ProviderStartupLog>((r) => (resolve = r)),
      ),
      p = logs.collect(w, driver(collect));
    await logs.collect(w, driver(collect));
    resolve(result);
    await p;
    await logs.collect(w, driver(collect));
    expect(logs.read(w.id)?.sections[0]?.text).toContain('container');
    expect(collect).toHaveBeenCalledOnce();
    expect(JSON.stringify(logs.read(w.id))).not.toContain('privateBoot7462');
  }));
for (const [label, change] of Object.entries<Partial<RentalRecord>>({
  handoff: { preparation },
  ready: { ready: true, ready_at: '2026-09-25T00:00:00Z' },
  foreign: { adapters_frozen: true },
  quit: { quit_mode: 'now' },
  released: { state: 'released', released_at: '2026-09-25T00:00:00Z' },
})) {
  it(`discards a late result after ${label}`, () =>
    fixture(async ({ logs, w, save, db }) => {
      let resolve!: (r: ProviderStartupLog) => void;
      const collect = vi.fn(
        (_worker: RentalRecord, _signal: AbortSignal) =>
          new Promise<ProviderStartupLog>((r) => (resolve = r)),
      );
      const p = logs.collect(w, driver(collect));
      save(change);
      resolve({ ...result, text: 'PRIVATE_SENTINEL' });
      await p;
      expect(JSON.stringify(db.prepare('SELECT * FROM worker_startup_logs').all())).not.toContain(
        'PRIVATE_SENTINEL',
      );
      expect(collect.mock.calls[0]?.[1].aborted).toBe(true);
    }));
}
it('checks authoritative state even when a seal was not saved', () =>
  fixture(async ({ logs, w, save, db }) => {
    let resolve!: (r: ProviderStartupLog) => void;
    const p = logs.collect(
      w,
      driver(() => new Promise<ProviderStartupLog>((r) => (resolve = r))),
    );
    save({ adapters_frozen: true }, false);
    resolve({ ...result, text: 'PRIVATE_SENTINEL' });
    await p;
    expect(JSON.stringify(db.prepare('SELECT * FROM worker_startup_logs').all())).not.toContain(
      'PRIVATE_SENTINEL',
    );
  }));
it('retains provider evidence, preparation failure and retry through readiness/restart/release', () =>
  fixture(async ({ logs, w, save, advance, restart }) => {
    await logs.collect(
      w,
      driver(() => Promise.resolve(result)),
    );
    advance();
    save({
      preparation: {
        ...preparation,
        error: 'Checksum mismatch',
        files: [{ ...modelFile, error: 'Checksum mismatch' }],
      },
    });
    logs.action(w.id, 'retry_preparation');
    save({ preparation: { ...preparation, stage: 'starting_engine' } });
    save({ ready: true, ready_at: '2026-09-25T00:00:00Z' });
    const restored = restart();
    expect(JSON.stringify(restored.read(w.id))).toMatch(/Checksum mismatch/);
    expect(JSON.stringify(restored.read(w.id))).toContain('Retrying');
    expect(restored.read(w.id)?.collection).toBe('sealed');
    save({ state: 'released', released_at: '2026-09-25T00:01:00Z', ready: false });
    const collect = vi.fn();
    advance();
    await restored.collect(w, driver(collect));
    expect(collect).not.toHaveBeenCalled();
    expect(JSON.stringify(restored.read(w.id))).toContain('Downloading container image.');
  }));
it('does not capture workers without a log record or expose old mixed diagnostic events', () =>
  fixture(async ({ logs, w, db }) => {
    db.prepare('DELETE FROM worker_startup_logs').run();
    const collect = vi.fn();
    await logs.collect(w, driver(collect));
    expect(logs.read(w.id)?.sealed_reason).toBe('not_captured');
    expect(collect).not.toHaveBeenCalled();
  }));
it('retains text on temporary errors and suspends auth failures until credentials change', () =>
  fixture(async ({ logs, w, advance }) => {
    await logs.collect(
      w,
      driver(() => Promise.resolve(result)),
    );
    advance();
    const collect = vi.fn(() => Promise.reject(new LogCollectionError('Access denied', true)));
    await logs.collect(w, driver(collect));
    expect(logs.read(w.id)?.availability).toBe('unavailable');
    expect(JSON.stringify(logs.read(w.id))).toContain('Downloading container image.');
    advance();
    await logs.collect(w, driver(collect));
    expect(collect).toHaveBeenCalledOnce();
    logs.credentialsChanged();
    await logs.collect(w, driver(collect));
    expect(collect).toHaveBeenCalledTimes(2);
  }));
it('bounds retained data, avoids duplicate snapshots, and scrubs before persistence', () =>
  fixture(({ logs, w, save, advance, db, d }) => {
    d.registerSecret('fixture-private-key');
    for (let i = 0; i < 120; i++) {
      advance();
      save({
        preparation: {
          ...preparation,
          error: `Failure ${i} fixture-private-key ` + 'x'.repeat(900),
        },
      });
    }
    const before = logs.read(w.id)?.revision;
    save({});
    expect(logs.read(w.id)?.revision).toBe(before);
    const raw = db
      .prepare<[], { snapshot_json: string }>('SELECT snapshot_json FROM worker_startup_logs')
      .get()?.snapshot_json;
    expect(Buffer.byteLength(raw ?? '')).toBeLessThanOrEqual(64000);
    expect(raw).not.toContain('fixture-private-key');
    expect(logs.read(w.id)?.truncated).toBe(true);
  }));
it('storage failures do not prevent closing collection or observing shutdown', () =>
  fixture(async ({ logs, w, save, db }) => {
    db.exec(
      "CREATE TRIGGER fail_startup BEFORE UPDATE ON worker_startup_logs BEGIN SELECT RAISE(FAIL,'disk fixture'); END;",
    );
    expect(() => save({ quit_mode: 'now' })).not.toThrow();
    const collect = vi.fn();
    await logs.collect(w, driver(collect));
    expect(collect).not.toHaveBeenCalled();
  }));
