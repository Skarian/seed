import Database from 'better-sqlite3';
import { afterEach, describe, expect, it } from 'vitest';
import { existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { resolvePaths, prepareStorage } from '../server/core/storage.js';
import { openDatabase } from '../server/core/db.js';
import { Diagnostics } from '../server/core/diagnostics.js';
import { settings } from '../server/core/settings.js';
import { Jobs } from '../server/jobs/jobs.js';
import { readAsset } from '../server/library/media.js';
import { listAssets } from '../server/library/routes.js';
import { LoraImports } from '../server/loras/imports.js';
import { Loras } from '../server/loras/loras.js';
import { WorkerPool } from '../server/pool/pool.js';
import { fakePool, tempStudio } from './fake-pool.js';

const roots: string[] = [];
function fixture() {
  const { root, paths } = tempStudio('storage-');
  roots.push(root);
  return paths;
}
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

describe('persistent local storage', () => {
  it('preserves media and metadata across repeated setup/reopen', () => {
    const paths = fixture();
    const file = path.join(paths.data, 'media/originals/example.txt');
    writeFileSync(file, 'unique original');
    const db = openDatabase(paths.data);
    db.prepare(
      'INSERT INTO assets(id, kind, name, relative_path, created_at) VALUES (?, ?, ?, ?, ?)',
    ).run('asset-1', 'image', 'My original', 'media/originals/example.txt', '2026-09-09T00:00:00Z');
    db.close();
    prepareStorage(paths);
    const reopened = openDatabase(paths.data);
    try {
      expect(readFileSync(file, 'utf8')).toBe('unique original');
      expect(listAssets(reopened)).toEqual([
        {
          id: 'asset-1',
          kind: 'image',
          mode: 'sfw',
          name: 'My original',
          created_at: '2026-09-09T00:00:00Z',
          favorite: false,
        },
      ]);
      expect(reopened.prepare('SELECT COUNT(*) AS count FROM schema_migrations').get()).toEqual({
        count: 2,
      });
      expect(reopened.pragma('synchronous', { simple: true })).toBe(2);
    } finally {
      reopened.close();
    }
  });

  it('keeps durable media outside disposable cache and temp', () => {
    const paths = fixture();
    const file = path.join(paths.data, 'media/outputs/saved.txt');
    writeFileSync(file, 'saved result');
    for (const directory of [paths.cache, paths.temp]) rmSync(directory, { recursive: true });
    prepareStorage(paths);
    expect(readFileSync(file, 'utf8')).toBe('saved result');
  });

  it.runIf(process.platform === 'win32')('uses the standard Windows profile folders', () => {
    const standard = resolvePaths();
    expect(standard.data).toBe(path.join(process.env.LOCALAPPDATA!, 'Seed', 'Data'));
    expect(standard.config).toBe(path.join(process.env.APPDATA!, 'Seed', 'Config'));
  });
});

// Synthetic records in the oldest shapes Seed's writers produced, taken from git history.
// Image jobs saved before 2026-12-09 named the legacy 1mp and 0.5mp sizes, which Repeat keeps.
const savedJob = (id: string, size: string, seed: unknown) => ({
  id,
  state: 'completed',
  submission_id: id,
  submission_index: 0,
  seed,
  outputs: [],
  error: null,
  created_at: id,
  updated_at: id,
  activity: 'Generating',
  request: {
    workflow: 'text-to-image',
    prompt: 'p',
    mode: 'sfw',
    seed: 'random',
    count: 1,
    output: { aspect: '16:9', size },
  },
  worker: { loras: [], submission: { route: 'image', loras: [] }, acknowledged: true },
});
describe('records saved by older versions', () => {
  it('reports each damaged job and rental once, without quoting what was saved', async () => {
    const paths = fixture(),
      db = openDatabase(paths.data),
      { loras, deps } = fakePool(db, paths),
      pool = new WorkerPool(db, loras, deps, new Diagnostics(db, paths)),
      jobs = new Jobs(db, paths, pool);
    // JSON.parse quotes text like this in its error message.
    const unreadable = 'Private words';
    db.prepare("INSERT INTO jobs VALUES ('j','text-to-image','completed',?,'c','u','s',0)").run(
      unreadable,
    );
    db.prepare("INSERT INTO pool_workers(id,snapshot_json) VALUES ('w',?)").run(unreadable);
    for (let read = 0; read < 3; read++) {
      expect(jobs.all()).toEqual([]);
      expect(pool.all()).toEqual([]);
    }
    const events = db
      .prepare<[], { operation: string; data_json: string }>(
        'SELECT operation, data_json FROM diagnostic_events ORDER BY id',
      )
      .all();
    expect(events.map((e) => e.operation).sort()).toEqual(['job.damaged', 'rental.damaged']);
    expect(JSON.stringify(events)).not.toContain('Private');
    await jobs.close();
    db.close();
  });
  it('reads old jobs, file details and rental history, and skips damaged ones', async () => {
    const paths = fixture(),
      db = openDatabase(paths.data),
      jobs = new Jobs(db, paths, fakePool(db, paths).pool);
    const insert = db.prepare(
      "INSERT INTO jobs VALUES (?,'text-to-image','completed',?,'c','u',?,0)",
    );
    for (const [id, size, seed] of [
      ['a', '1mp', '1'],
      ['b', '0.5mp', '2'],
      ['c', '2mp', 3],
    ] as const)
      insert.run(id, JSON.stringify(savedJob(id, size, seed)), id);
    expect(jobs.all().map((j) => j.request.output.size)).toEqual(['1mp', '0.5mp']);
    expect(jobs.get('c')).toBeNull();
    expect(() => jobs.open('c')).toThrow('This saved job is damaged');
    await jobs.close();
    db.prepare("INSERT INTO assets VALUES ('old','image','Generated image','old.png',?,?)").run(
      JSON.stringify({ job_id: 'j0', sha256: 'f'.repeat(64), size: 1234, mode: 'sfw' }),
      '2026-09-26T00:00:00Z',
    );
    expect(readAsset(db, 'old')?.metadata.size).toBe(1234);
    const snapshot = { worker_id: 'w1', provider: 'vast', worker_class: 'image', hourly: 0.5 };
    const history = db.prepare('INSERT INTO acquisition_history VALUES (?,?,?,?,?)');
    history.run('w1', 'c', 'vast', 'image', JSON.stringify({ ...snapshot, created_at: 'c' }));
    history.run('w2', 'c', 'vast', 'image', JSON.stringify({ ...snapshot, hourly: 'free' }));
    expect(new Diagnostics(db, paths).history().items.map((w) => w.hourly)).toEqual([0.5]);
    db.close();
  });

  it('reads receipts saved whole and unchecked before 2026-12-10', async () => {
    const paths = fixture(),
      db = openDatabase(paths.data),
      jobs = new Jobs(db, paths, fakePool(db, paths).pool);
    // The worker's whole job record, as the transport returned it. Its empty output was
    // refused at download, so the job kept its receipt.
    const manifest = {
      job_id: 'r',
      workspace_id: 'w',
      engine_session_id: 's',
      prompt_id: 'r',
      state: 'completed',
      outputs: [
        { id: '0', path: 'seed/r/0.png', size: 0, sha256: 'e'.repeat(64), mime_type: 'image/png' },
      ],
      error: null,
    };
    const receipt = {
      submission: { job_id: 'r', workspace_id: 'w', engine_session_id: 's', graph: {}, loras: [] },
      manifest_bytes: JSON.stringify(manifest),
      manifest_digest: 'd'.repeat(64),
      manifest,
    };
    const job = savedJob('r', 'image-768', '1');
    const saved = {
      ...job,
      state: 'running',

      worker: { ...job.worker, id: 'w1', submitted: true, acknowledged: false, receipt },
    };
    db.prepare("INSERT INTO jobs VALUES ('r','text-to-image','running',?,'c','u','r',0)").run(
      JSON.stringify(saved),
    );
    expect(jobs.get('r')).toMatchObject({
      state: 'running',
      worker: { receipt: { manifest_digest: 'd'.repeat(64) } },
    });

    await jobs.close();
    db.close();
  });

  it('reads old settings and keeps unreadable LoRA entries without listing them', () => {
    const paths = fixture(),
      write = (name: string, value: unknown) =>
        writeFileSync(path.join(paths.config, name), JSON.stringify(value));
    write('settings.json', { host: '127.0.0.1', port: 4311, startup: false });
    expect(settings(paths)).toMatchObject({ host: '127.0.0.1', port: 4311 });
    write('settings.json', { port: '4312' }); // Edited by hand, as older releases accepted.
    expect(settings(paths)).toMatchObject({ host: '127.0.0.1', port: 4312 });
    const lora = { id: 'image-1', name: 'Old', route: 'image', revision: 'r', format: 'lora' };
    write('loras.json', [lora, { id: 'broken' }]);
    const loras = new Loras(paths);
    expect(loras.all().map((entry) => [entry.id, entry.compatibility])).toEqual([
      ['image-1', 'untested'],
    ]);
    loras.setAvailability('image-1', 'spicy');
    expect(readFileSync(path.join(paths.config, 'loras.json'), 'utf8')).toContain('broken');
    const files = [{ name: 'f', route: 'image', state: 'ready', bytes: 0, total: 1 }];
    const old = { id: 'i1', name: 'Old', group_id: 'g', mode: 'sfw', state: 'failed', files };
    write('lora-imports.json', [
      { ...old, created_at: 'c', updated_at: 'u', version_id: 10, family: 'krea2' },
      { ...old, id: 'i2', mode: undefined },
    ]);
    expect(new LoraImports(paths, loras).list('sfw').map((job) => job.id)).toEqual(['i1']);
  });
});
it('creates the current schema for a new database and refuses older or newer schemas', () => {
  const fresh = fixture().data;
  const db = openDatabase(fresh);
  try {
    expect(db.prepare('SELECT MAX(version) AS v FROM schema_migrations').get()).toEqual({ v: 12 });
    expect(db.prepare("SELECT name FROM sqlite_master WHERE name='sequences'").get()).toBe(
      undefined,
    );
  } finally {
    db.close();
  }
  expect(existsSync(path.join(fresh, 'studio-before-v11.sqlite'))).toBe(false);
  expect(existsSync(path.join(fresh, 'studio-before-v12.sqlite'))).toBe(false);
  for (const version of [9, 13]) {
    const data = fixture().data;
    const old = new Database(path.join(data, 'studio.sqlite'));
    old.exec(
      'CREATE TABLE schema_migrations (version INTEGER PRIMARY KEY, applied_at TEXT NOT NULL)',
    );
    old.prepare('INSERT INTO schema_migrations VALUES (?,?)').run(version, 't');
    old.close();
    expect(() => openDatabase(data)).toThrow('another Seed schema');
  }
});
