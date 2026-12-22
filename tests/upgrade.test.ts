import { restoreV11 } from './jobs-fixture.js';
import { it, expect, afterEach } from 'vitest';
import Database from 'better-sqlite3';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { openDatabase } from '../server/core/db.js';
import { listAssets } from '../server/library/routes.js';
import { upgradeConfig } from '../server/app/config-upgrade.js';
import { Loras } from '../server/loras/loras.js';
import { LoraImports } from '../server/loras/imports.js';
import { tempStudio } from './fake-pool.js';

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

/** Version 10 includes frame sequences. */
const v10 = `
  CREATE TABLE sequences (id TEXT PRIMARY KEY, mode TEXT NOT NULL, created_at TEXT NOT NULL, revision INTEGER NOT NULL DEFAULT 0, pending_json TEXT);
  CREATE TABLE sequence_frames (sequence_id TEXT NOT NULL REFERENCES sequences(id) ON DELETE CASCADE, asset_id TEXT NOT NULL UNIQUE REFERENCES assets(id) ON DELETE CASCADE, frame_index INTEGER NOT NULL, PRIMARY KEY(sequence_id,frame_index));
  DELETE FROM schema_migrations;
  INSERT INTO schema_migrations VALUES (7,'t'),(8,'t'),(9,'t'),(10,'t');`;

const at = '2026-01-01T00:00:00.000Z';
const request = (mode: 'sfw' | 'nsfw') => ({
  workflow: 'text-to-image',
  mode,
  prompt: 'Synthetic fixture',
  seed: '1',
  count: 1,
  output: { aspect: '16:9', size: 'image-768' },
});

function fixture(version = 10) {
  mkdirSync('.local/tests', { recursive: true });
  const data = mkdtempSync(path.resolve('.local/tests/migration-'));
  roots.push(data);
  mkdirSync(path.join(data, 'media/outputs'), { recursive: true });
  openDatabase(data).close();
  const db = new Database(path.join(data, 'studio.sqlite'));
  restoreV11(db);
  if (version === 10) db.exec(v10);
  const insert = (table: string, ...values: unknown[]) =>
    db.prepare(`INSERT INTO ${table} VALUES (${values.map(() => '?').join(',')})`).run(...values);
  const asset = (id: string, metadata: Record<string, unknown> = {}) => {
    const relative = `media/outputs/${id}.png`;
    writeFileSync(path.join(data, relative), 'synthetic');
    insert('assets', id, 'image', id, relative, JSON.stringify(metadata), at);
    return path.join(data, relative);
  };
  const job = (id: string, state: string, snapshot: Record<string, unknown>, submission = id) => {
    const body = JSON.stringify({ id, state, outputs: [], error: null, ...snapshot });
    insert('jobs', id, 'text-to-image', state, body, at, at, submission, 0);
  };
  return { data, db, insert, asset, job };
}

it('upgrades a version 10 database once, keeping Library assets and their files', () => {
  const f = fixture();
  // Retired API provider jobs: no worker. Their outputs and files must remain.
  const falOutput = f.asset('fal-0', { job_id: 'fal' });
  f.job('fal', 'completed', { request: request('nsfw'), outputs: ['fal-0'] }, 'fal-submission');
  f.job('fal-parked', 'needs_attention', { request: request('sfw') }, 'fal-submission-2');
  f.insert('submissions', 'fal-submission', 'k1', '{}');
  f.insert('submissions', 'fal-submission-2', 'k2', '{}');
  f.insert('pool_workers', 'worker', '{}');
  f.insert('job_attempts', 'fal-attempt', 'fal', 'worker', 'finished', '{}');
  f.insert('job_cancel_intents', 'fal-parked');
  // Pool jobs: one current, one saved before submission envelopes existed.
  f.job('pool', 'completed', { request: request('sfw'), worker: { loras: [] } }, 'pool-sub');
  f.insert('submissions', 'pool-sub', 'k3', '{}');
  f.job('pre-envelope', 'needs_attention', {
    request: request('sfw'),
    worker: { loras: [], graph: { '1': {} } },
  });
  f.insert('job_attempts', 'stuck', 'pre-envelope', 'worker', 'active', '{}');
  f.job('enveloped', 'needs_attention', {
    request: request('sfw'),
    worker: { loras: [], graph: { '1': {} }, submission: { route: 'image', loras: [] } },
  });
  // Chat records saved before job sources and group anchors.
  f.job('chat-job', 'completed', { request: request('sfw'), worker: { loras: [] } });
  f.insert(
    'chats',
    'chat',
    'sfw',
    JSON.stringify({
      id: 'chat',
      messages: [{ id: 'm1' }, { id: 'm2' }],
      groups: [
        { cards: [{ id: 'card', revisions: [{ number: 2, job_ids: ['chat-job', 'gone'] }] }] },
        { after_message_id: 'm1', cards: [] },
      ],
    }),
  );
  // A sequence with notes, an inherited mode and a finished frame; another with a pending deletion.
  f.asset('frame-a');
  f.asset('frame-b', { mode: 'sfw' });
  f.insert('sequences', 'seq', 'nsfw', at, 0, null);
  f.insert('sequence_frames', 'seq', 'frame-a', 0);
  f.insert('sequence_frames', 'seq', 'frame-b', 1);
  f.insert('asset_notes', 'seq', 'Sequence note', 3);
  f.insert('asset_notes', 'frame-b', 'Own note', 1);
  const kept = f.asset('kept'),
    removed = f.asset('removed', { mode: 'sfw' });
  f.insert(
    'sequences',
    'pending',
    'sfw',
    at,
    1,
    JSON.stringify({ keep: ['kept'], remove: ['removed'] }),
  );
  f.insert('sequence_frames', 'pending', 'kept', 0);
  f.insert('sequence_frames', 'pending', 'removed', 1);
  f.job('sequence-job', 'completed', {
    request: request('sfw'),
    worker: { loras: [] },
    outputs: ['kept', 'removed'],
  });
  // Orphaned notes, an untouched pool job output, and old acquisition coverage.
  f.insert('asset_notes', 'deleted-asset', 'Orphan', 0);
  f.asset('pool-0', { job_id: 'pool' });
  f.insert(
    'acquisition_history',
    'worker',
    at,
    'vast',
    'image',
    JSON.stringify({ coverage: 'legacy_snapshot' }),
  );
  f.db.close();

  const db = openDatabase(f.data);
  try {
    const value = (sql: string, ...args: string[]) =>
      db.prepare<string[], { v: string | number }>(sql).get(...args)?.v;
    const json = (sql: string, ...args: string[]): unknown => {
      const parsed: unknown = JSON.parse(String(value(sql, ...args)));
      return parsed;
    };
    const snapshot = (id: string) => json('SELECT snapshot_json AS v FROM jobs WHERE id=?', id);
    expect(value('SELECT MAX(version) AS v FROM schema_migrations')).toBe(12);

    // Retired provider history is gone; dependent rows went first; Library outputs stay.
    expect(db.prepare('SELECT id FROM jobs ORDER BY id').all()).toEqual(
      ['chat-job', 'enveloped', 'pool', 'pre-envelope', 'sequence-job'].map((id) => ({ id })),
    );
    expect(db.prepare('SELECT id FROM submissions').all()).toEqual([{ id: 'pool-sub' }]);
    expect(value("SELECT COUNT(*) AS v FROM job_attempts WHERE id='fal-attempt'")).toBe(0);
    expect(db.prepare('SELECT * FROM job_cancel_intents').all()).toEqual([]);
    expect(existsSync(falOutput)).toBe(true);
    expect(existsSync(path.join(f.data, 'studio-before-v11.sqlite'))).toBe(true);
    const backup = new Database(path.join(f.data, 'studio-before-v12.sqlite'), { readonly: true });
    try {
      expect(backup.prepare('SELECT max(version) v FROM schema_migrations').get()).toEqual({
        v: 11,
      });
    } finally {
      backup.close();
    }
    expect(json("SELECT metadata_json AS v FROM assets WHERE id='fal-0'")).toEqual({
      job_id: 'fal',
      mode: 'nsfw',
    });

    // Pre-envelope submissions fail; current ones are untouched.
    expect(snapshot('pre-envelope')).toMatchObject({
      state: 'failed',
      error: 'This request was saved by an older release and cannot be recovered. Create it again.',
    });
    expect(value("SELECT state AS v FROM jobs WHERE id='pre-envelope'")).toBe('failed');
    expect(value("SELECT state AS v FROM job_attempts WHERE id='stuck'")).toBe('failed');
    expect(snapshot('enveloped')).toMatchObject({ state: 'queued' });

    // Chat backfills.
    expect(snapshot('chat-job')).toMatchObject({
      source: { chat_id: 'chat', card_id: 'card', revision: 2 },
    });
    expect(json("SELECT body_json AS v FROM chats WHERE id='chat'")).toMatchObject({
      groups: [{ after_message_id: 'm2' }, { after_message_id: 'm1' }],
    });

    // Sequences flattened into ordinary Library images.
    expect(
      value("SELECT name AS v FROM sqlite_master WHERE name IN ('sequences','sequence_frames')"),
    ).toBe(undefined);
    const modes = new Map(listAssets(db, '', 50).map((a) => [a.id, a.mode]));
    expect(Object.fromEntries(modes)).toEqual({
      'fal-0': 'nsfw',
      'frame-a': 'nsfw',
      'frame-b': 'sfw',
      kept: 'sfw',
      'pool-0': 'sfw',
    });
    expect(db.prepare('SELECT * FROM asset_notes ORDER BY id').all()).toEqual([
      { id: 'frame-a', note: 'Sequence note', revision: 0 },
      { id: 'frame-b', note: 'Own note', revision: 1 },
    ]);
    expect(existsSync(kept)).toBe(true);
    expect(existsSync(removed)).toBe(false);
    expect(snapshot('sequence-job')).toMatchObject({ outputs: ['kept'] });
    expect(
      json("SELECT snapshot_json AS v FROM acquisition_history WHERE worker_id='worker'"),
    ).toEqual({ coverage: 'not_captured' });
  } finally {
    db.close();
  }

  // Reopening applies nothing again.
  const again = openDatabase(f.data);
  try {
    expect(again.prepare('SELECT version FROM schema_migrations').all()).toHaveLength(6);
    expect(again.prepare('SELECT COUNT(*) AS n FROM assets').get()).toEqual({ n: 5 });
  } finally {
    again.close();
  }
});

it('upgrades past rows whose saved JSON is damaged and leaves them as they were', () => {
  const f = fixture();
  const truncated = '{"request":';
  const insertJob = f.db.prepare('INSERT INTO jobs VALUES (?,?,?,?,?,?,?,?)');
  insertJob.run('damaged-job', 'text-to-image', 'completed', truncated, at, at, 'sub-1', 0);
  insertJob.run('array-job', 'text-to-image', 'completed', '[]', at, at, 'sub-2', 0);
  f.insert('chats', 'damaged-chat', 'sfw', truncated);
  f.asset('damaged-asset');
  f.db.prepare("UPDATE assets SET metadata_json=? WHERE id='damaged-asset'").run(truncated);
  f.asset('array-asset');
  f.db.prepare("UPDATE assets SET metadata_json='[1]' WHERE id='array-asset'").run();
  f.asset('good-asset');
  f.insert('sequences', 'damaged-sequence', 'sfw', at, 1, truncated);
  f.insert('acquisition_history', 'worker', at, 'vast', 'image', truncated);
  f.job('pool', 'completed', { request: request('sfw'), worker: { loras: [] } });
  f.db.close();

  const db = openDatabase(f.data);
  try {
    const text = (sql: string) => db.prepare<[], { v: string }>(sql).get()?.v;
    expect(text('SELECT MAX(version) AS v FROM schema_migrations')).toBe(12);
    expect(text("SELECT snapshot_json AS v FROM jobs WHERE id='damaged-job'")).toBe(truncated);
    expect(text("SELECT snapshot_json AS v FROM jobs WHERE id='array-job'")).toBe('[]');
    expect(text("SELECT body_json AS v FROM chats WHERE id='damaged-chat'")).toBe(truncated);
    expect(text("SELECT metadata_json AS v FROM assets WHERE id='damaged-asset'")).toBe(truncated);
    expect(text("SELECT metadata_json AS v FROM assets WHERE id='array-asset'")).toBe('[1]');
    expect(text('SELECT snapshot_json AS v FROM acquisition_history')).toBe(truncated);
    // Damaged assets drop out of the Library instead of failing it.
    expect(listAssets(db, '', 50).map((a) => a.id)).toEqual(['good-asset']);
  } finally {
    db.close();
  }
});

function configFixture() {
  const { root, paths } = tempStudio('config-upgrade-');
  roots.push(root);
  const file = (name: string) => path.join(paths.config, name);
  const write = (name: string, value: unknown) => writeFileSync(file(name), JSON.stringify(value));
  const read = (name: string): unknown => {
    const value: unknown = JSON.parse(readFileSync(file(name), 'utf8'));
    return value;
  };
  return { paths, write, read };
}
const sha = 'a'.repeat(64);
const kept = {
  id: 'old-entry',
  name: 'Synthetic adapter',
  revision: sha,
  route: 'image',
  compatibility: 'verified',
  source_url: 'https://civitai.com/models/5?modelVersionId=10',
};
const entry = {
  ...kept,
  file: 'C:/synthetic/old.safetensors',
  format: 'lora',
  conversion: 'h3-kohya-v1',
  source_sha256: sha,
  upload: { url: 'https://upload.test/private', expires_at: '2099-01-01' },
  verification: { request_id: 'r', endpoint: 'api/old-endpoint', at: '2026-01-01' },
};

it('recovers pinned sources once and drops fields no code reads', () => {
  const f = configFixture();
  f.write('loras.json', [
    entry,
    {
      ...entry,
      id: 'tested',
      revision: 'b'.repeat(64),
      verification: { request_id: 'r', endpoint: 'worker:image', at: '2026-01-01' },
    },
  ]);
  f.write('lora-imports.json', [
    {
      id: 'import',
      state: 'ready',
      mode: 'sfw',
      name: 'Synthetic adapter',
      source_url: entry.source_url,
      version_id: 10,
      input: { version_id: 10 },
      files: [
        {
          lora_id: 'old-entry',
          sha256: sha,
          file_id: 20,
          download_url: 'https://civitai.com/api/download/models/10?format=SafeTensor',
          total: 1024,
          name: 'file',
          route: 'image',
          state: 'ready',
          bytes: 0,
        },
      ],
    },
  ]);
  upgradeConfig(f.paths);
  expect(f.read('loras.json')).toEqual([
    {
      ...kept,
      compatibility: 'untested',
      source: {
        provider: 'civitai',
        model_id: 5,
        version_id: 10,
        file_id: 20,
        url: 'https://civitai.com/api/download/models/10?format=SafeTensor',
        sha256: sha,
        size_bytes: 1024,
      },
    },
    {
      ...kept,
      id: 'tested',
      revision: 'b'.repeat(64),
      compatibility: 'verified',
      verification: { request_id: 'r', endpoint: 'worker:image', at: '2026-01-01' },
    },
  ]);
  expect(JSON.stringify(f.read('lora-imports.json'))).not.toContain('"input"');
  const loras = new Loras(f.paths);
  expect(loras.list().map((l) => l.source_status)).toEqual(['ready', 'needs_source']);
});

it('marks interrupted imports failed and gives old records the current shape', async () => {
  const f = configFixture();
  f.write('loras.json', [{ ...entry, group_id: 'group' }]);
  f.write('lora-imports.json', [
    {
      id: 'flat',
      lora_id: 'old-entry',
      state: 'downloading',
      mode: 'sfw',
      name: 'Old',
      created_at: '2026-01-01',
      route: 'image',
      bytes: 1,
      total: 2,
    },
  ]);
  upgradeConfig(f.paths);
  const imports = new LoraImports(f.paths, new Loras(f.paths));
  expect(imports.list('sfw')).toEqual([
    {
      id: 'flat',
      name: 'Old',
      state: 'failed',
      created_at: '2026-01-01',
      updated_at: '2026-01-01',
      error:
        'This earlier import was interrupted. Add its Civitai version again to prepare it on new workers.',
      files: [{ name: 'Imported adapter', route: 'image', state: 'failed', bytes: 1, total: 2 }],
    },
  ]);
  expect(f.read('lora-imports.json')).toEqual([expect.objectContaining({ group_id: 'group' })]);
  await imports.close();
});

it('moves the old Civitai key name and removes retired credentials', () => {
  const f = configFixture();
  f.write('credentials.json', { civitaiApiToken: 'old', falKey: 'retired', vastApiKey: 'kept' });
  upgradeConfig(f.paths);
  expect(f.read('credentials.json')).toEqual({ civitaiKey: 'old', vastApiKey: 'kept' });

  const removed = configFixture();
  removed.write('credentials.json', { civitaiKey: null, civitaiApiToken: 'old' });
  upgradeConfig(removed.paths);
  expect(removed.read('credentials.json')).toEqual({ civitaiKey: null });
});

it('runs once per config directory and refuses an unknown version', () => {
  const f = configFixture();
  upgradeConfig(f.paths);
  expect(f.read('config-version.json')).toEqual({ version: 1 });
  f.write('credentials.json', { civitaiApiToken: 'written later' });
  upgradeConfig(f.paths);
  expect(f.read('credentials.json')).toEqual({ civitaiApiToken: 'written later' });
  f.write('config-version.json', { version: 99 });
  expect(() => upgradeConfig(f.paths)).toThrow('another Seed version');
});

it('reconciles competing legacy reservations and unacknowledged released outputs', () => {
  const f = fixture(11);
  for (const id of ['local-gpu', 'rental']) {
    const local = id === 'local-gpu';
    const state = local ? 'ready' : 'released',
      current_job_id = local ? 'local-gpu1' : undefined;
    f.insert('pool_workers', id, JSON.stringify({ id, state, current_job_id }));
    for (const n of [1, 2])
      f.job(id + n, local ? 'needs_attention' : 'completed', {
        worker: { id, graph: {}, receipt: local ? undefined : { manifest_digest: 'saved' } },
      });
  }
  f.db.close();
  for (let i = 0; i < 2; i++) {
    const db = openDatabase(f.data);
    try {
      expect(db.prepare('SELECT job_id FROM job_attempts WHERE ended_at IS NULL').all()).toEqual([
        { job_id: 'local-gpu1' },
      ]);
      expect(db.prepare('SELECT state FROM jobs ORDER BY id').all()).toEqual(
        ['running', 'queued', 'completed', 'completed'].map((state) => ({ state })),
      );
    } finally {
      db.close();
    }
  }
});
