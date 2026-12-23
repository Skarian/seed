import { SeedError } from '../../shared/client-failure.ts';
import Database from 'better-sqlite3';
import { existsSync, rmSync } from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const damaged = '{"state":"damaged"}';
/**
 * `metadata_json` for SQL reads. Text that is not a JSON object reads as state `damaged`,
 * so one damaged asset drops out of Library queries instead of failing them. CASE checks
 * its branches in order, so json_type never sees text that is not JSON.
 */
export const metadataSql = (column = 'metadata_json') =>
  `(CASE WHEN NOT json_valid(${column}) THEN '${damaged}' WHEN json_type(${column})<>'object' THEN '${damaged}' ELSE ${column} END)`;

const schema = `
  CREATE TABLE assets (id TEXT PRIMARY KEY, kind TEXT NOT NULL CHECK(kind IN ('image','video','audio')), name TEXT NOT NULL, relative_path TEXT NOT NULL UNIQUE, metadata_json TEXT NOT NULL DEFAULT '{}', created_at TEXT NOT NULL);
  CREATE TABLE jobs (id TEXT PRIMARY KEY, workflow TEXT NOT NULL, state TEXT NOT NULL, snapshot_json TEXT NOT NULL, created_at TEXT NOT NULL, updated_at TEXT NOT NULL, submission_id TEXT NOT NULL, submission_index INTEGER NOT NULL);
  CREATE UNIQUE INDEX jobs_submission_index ON jobs(submission_id,submission_index);
  CREATE TABLE submissions (id TEXT PRIMARY KEY, idempotency_key TEXT NOT NULL UNIQUE, body_json TEXT NOT NULL);
  CREATE TABLE asset_notes (id TEXT PRIMARY KEY, note TEXT NOT NULL, revision INTEGER NOT NULL);
  CREATE TABLE chats (id TEXT PRIMARY KEY, mode TEXT NOT NULL, body_json TEXT NOT NULL);
  CREATE TABLE job_cancel_intents (id TEXT PRIMARY KEY REFERENCES jobs(id) ON DELETE CASCADE);
  CREATE TABLE pool_workers (id TEXT PRIMARY KEY, snapshot_json TEXT NOT NULL);
  CREATE TABLE pool_launches (id TEXT PRIMARY KEY, idempotency_key TEXT NOT NULL UNIQUE, body_json TEXT NOT NULL, worker_ids_json TEXT NOT NULL);
  CREATE TABLE pool_offers (id TEXT PRIMARY KEY, snapshot_json TEXT NOT NULL);
  CREATE TABLE job_attempts (id TEXT PRIMARY KEY, job_id TEXT NOT NULL REFERENCES jobs(id), worker_id TEXT NOT NULL REFERENCES pool_workers(id), state TEXT NOT NULL, snapshot_json TEXT NOT NULL);
  CREATE UNIQUE INDEX one_worker_attempt ON job_attempts(worker_id) WHERE state='active';
  CREATE UNIQUE INDEX one_job_attempt ON job_attempts(job_id) WHERE state='active';
  CREATE TABLE diagnostic_events (
    id INTEGER PRIMARY KEY AUTOINCREMENT, at TEXT NOT NULL, category TEXT NOT NULL,
    level TEXT NOT NULL, worker_id TEXT, provider TEXT, request_id TEXT, operation TEXT NOT NULL, data_json TEXT NOT NULL);
  CREATE INDEX diagnostic_worker ON diagnostic_events(worker_id,id);
  CREATE INDEX diagnostic_time ON diagnostic_events(at);
  CREATE TABLE worker_startup_logs (worker_id TEXT PRIMARY KEY, snapshot_json TEXT NOT NULL);
  CREATE TABLE acquisition_history (
    worker_id TEXT PRIMARY KEY, created_at TEXT NOT NULL, provider TEXT NOT NULL,
    worker_class TEXT NOT NULL, snapshot_json TEXT NOT NULL);
  CREATE TABLE acquisition_events (
    id INTEGER PRIMARY KEY AUTOINCREMENT, worker_id TEXT NOT NULL, at TEXT NOT NULL,
    operation TEXT NOT NULL, data_json TEXT NOT NULL);
  CREATE INDEX acquisition_worker ON acquisition_events(worker_id,id);
  CREATE TABLE acquisition_failures (
    worker_id TEXT NOT NULL, signature TEXT NOT NULL, first_at TEXT NOT NULL, last_at TEXT NOT NULL,
    occurrences INTEGER NOT NULL, operation TEXT NOT NULL, data_json TEXT NOT NULL,
    PRIMARY KEY(worker_id,signature));
  CREATE TABLE asset_favorites (asset_id TEXT PRIMARY KEY REFERENCES assets(id) ON DELETE CASCADE);
  CREATE TABLE collections (
    id TEXT PRIMARY KEY, name TEXT NOT NULL, mode TEXT NOT NULL CHECK(mode IN ('sfw','nsfw')), created_at TEXT NOT NULL);
  CREATE UNIQUE INDEX collection_names ON collections(mode,name COLLATE NOCASE);
  CREATE TABLE collection_assets (
    collection_id TEXT NOT NULL REFERENCES collections(id) ON DELETE CASCADE,
    asset_id TEXT NOT NULL REFERENCES assets(id) ON DELETE CASCADE,
    PRIMARY KEY(collection_id,asset_id));
  CREATE INDEX asset_collections ON collection_assets(asset_id);`;

/**
 * Reads a JSON column as SQL NULL unless it holds a JSON object, so one damaged row cannot
 * fail the upgrade. CASE checks its branches in order, so json_type never sees damaged text.
 */
const valid = (column: string) =>
  `(CASE WHEN NOT json_valid(${column}) THEN NULL WHEN json_type(${column})='object' THEN ${column} END)`;
const providerJobs = `SELECT id FROM jobs WHERE ${valid('snapshot_json')} IS NOT NULL AND json_extract(${valid('snapshot_json')},'$.worker') IS NULL`;
const unrecoverable = `state='needs_attention' AND json_extract(${valid('snapshot_json')},'$.worker.graph') IS NOT NULL
  AND json_extract(${valid('snapshot_json')},'$.worker.submission') IS NULL`;

/**
 * v11 retires records from older releases so read paths need no compatibility code:
 * jobs from the retired API provider, pre-envelope pool submissions, chat backfills,
 * assets without a mode, and frame sequences. Library assets and files are kept,
 * except frames whose deletion was already pending. Rows whose JSON is damaged are left
 * as they are; the read paths skip and report them.
 */
function retireLegacyRecords(db: Database.Database, dataDirectory: string) {
  const now = new Date().toISOString();
  // Write each asset's mode first: retired jobs and sequences are its only other source.
  db.exec(`UPDATE assets SET metadata_json=json_set(metadata_json,'$.mode',COALESCE(
      (SELECT json_extract(${valid('j.snapshot_json')},'$.request.mode') FROM jobs j WHERE j.id=json_extract(assets.metadata_json,'$.job_id')),
      (SELECT s.mode FROM sequence_frames f JOIN sequences s ON s.id=f.sequence_id WHERE f.asset_id=assets.id),
      'sfw'))
    WHERE ${valid('metadata_json')} IS NOT NULL AND json_extract(${valid('metadata_json')},'$.mode') IS NULL;`);

  // Chat-originated jobs record their source, and every group has a timeline position.
  db.exec(`WITH refs AS (
      SELECT j.value AS job_id, c.id AS chat_id, json_extract(card.value,'$.id') AS card_id,
        json_extract(revision.value,'$.number') AS revision
      FROM chats c, json_each(${valid('c.body_json')},'$.groups') g, json_each(g.value,'$.cards') card,
        json_each(card.value,'$.revisions') revision, json_each(revision.value,'$.job_ids') j)
    UPDATE jobs SET snapshot_json=json_set(snapshot_json,'$.source',
      json_object('chat_id',refs.chat_id,'card_id',refs.card_id,'revision',refs.revision))
    FROM refs WHERE jobs.id=refs.job_id AND ${valid('jobs.snapshot_json')} IS NOT NULL
      AND json_type(${valid('jobs.snapshot_json')},'$.source') IS NULL;
    UPDATE chats SET body_json=json_set(body_json,'$.groups',json((
      SELECT json_group_array(CASE WHEN json_type(value,'$.after_message_id') IS NULL
        THEN json_set(value,'$.after_message_id',json_extract(chats.body_json,'$.messages[#-1].id'))
        ELSE json(value) END)
      FROM (SELECT value FROM json_each(chats.body_json,'$.groups') ORDER BY key))))
    WHERE EXISTS(SELECT 1 FROM json_each(${valid('body_json')},'$.groups') WHERE json_type(value,'$.after_message_id') IS NULL);`);

  // Jobs from the retired API provider have no worker. Delete their history, not their outputs.
  db.exec(`DELETE FROM job_attempts WHERE job_id IN (${providerJobs});
    DELETE FROM job_cancel_intents WHERE id IN (${providerJobs});
    DELETE FROM submissions WHERE id IN (SELECT submission_id FROM jobs WHERE id IN (${providerJobs}))
      AND id NOT IN (SELECT submission_id FROM jobs WHERE id NOT IN (${providerJobs}));
    DELETE FROM jobs WHERE id IN (${providerJobs});`);

  // Unresolved submissions saved before their envelope was recorded cannot be retried.
  db.exec(
    `UPDATE job_attempts SET state='finished' WHERE state='active' AND job_id IN (SELECT id FROM jobs WHERE ${unrecoverable})`,
  );
  db.prepare(
    `UPDATE jobs SET state='failed', updated_at=?, snapshot_json=json_set(snapshot_json,'$.state','failed','$.updated_at',?,
      '$.error','This request was saved by an older release and cannot be recovered. Create it again.')
    WHERE ${unrecoverable}`,
  ).run(now, now);

  // Finish frame deletions that were pending, then make the rest ordinary Library images
  // that keep their sequence's note.
  db.exec(`CREATE TEMP TABLE retired_frames AS SELECT DISTINCT r.value AS id
    FROM sequences s, json_each(${valid('s.pending_json')},'$.remove') r`);
  const root = path.resolve(dataDirectory) + path.sep;
  const files = db
    .prepare<[], { relative_path: string }>(
      'SELECT relative_path FROM assets WHERE id IN (SELECT id FROM retired_frames)',
    )
    .all()
    .map((row) => path.resolve(dataDirectory, row.relative_path))
    .filter((file) => file.startsWith(root));
  db.exec(`DELETE FROM assets WHERE id IN (SELECT id FROM retired_frames);
    UPDATE jobs SET snapshot_json=json_set(snapshot_json,'$.outputs',json((
      SELECT json_group_array(value) FROM json_each(jobs.snapshot_json,'$.outputs')
      WHERE value NOT IN (SELECT id FROM retired_frames))))
    WHERE EXISTS(SELECT 1 FROM json_each(${valid('snapshot_json')},'$.outputs') WHERE value IN (SELECT id FROM retired_frames));
    DROP TABLE retired_frames;
    INSERT INTO asset_notes(id,note,revision)
      SELECT f.asset_id, n.note, 0 FROM sequence_frames f JOIN asset_notes n ON n.id=f.sequence_id WHERE n.note<>''
      ON CONFLICT(id) DO UPDATE SET note=excluded.note, revision=asset_notes.revision+1 WHERE asset_notes.note='';
    DELETE FROM asset_notes WHERE id NOT IN (SELECT id FROM assets);
    DROP TABLE sequence_frames;
    DROP TABLE sequences;
    UPDATE acquisition_history SET snapshot_json=json_set(snapshot_json,'$.coverage','not_captured')
      WHERE json_extract(${valid('snapshot_json')},'$.coverage')='legacy_snapshot';`);
  // Remove files only after the records are gone, so a failed migration keeps every file.
  return () => {
    for (const file of files)
      try {
        rmSync(file, { force: true });
      } catch {
        /* An unreferenced file left on disk is harmless. */
      }
  };
}

/** Whether the user asked to cancel this job. */
export const cancelIntent = (db: Database.Database, id: string) =>
  Boolean(db.prepare('SELECT id FROM job_cancel_intents WHERE id=?').get(id));

export function openDatabase(dataDirectory: string, { readonly = false } = {}) {
  const file = path.join(dataDirectory, 'studio.sqlite');
  if (readonly) {
    // A stopped WAL database would create sidecars even on a read-only connection.
    // Never ignore an existing WAL or rebuild a missing shared index in the profile.
    if (!existsSync(file + '-wal'))
      return new Database(pathToFileURL(file).href + '?immutable=1', { readonly });
    if (!existsSync(file + '-shm')) throw new SeedError('Missing WAL index.');
    return new Database(file, { readonly });
  }
  const db = new Database(file);
  try {
    db.pragma('journal_mode = WAL');
    db.pragma('synchronous = FULL');
    db.pragma('foreign_keys = ON');
    db.pragma('busy_timeout = 5000');
    db.exec(
      'CREATE TABLE IF NOT EXISTS schema_migrations (version INTEGER PRIMARY KEY, applied_at TEXT NOT NULL)',
    );
    const record = (version: number) =>
      db
        .prepare('INSERT INTO schema_migrations VALUES (?,?)')
        .run(version, new Date().toISOString());
    // Version 10 is the oldest schema an existing database may have; 11 is current.
    const version = db.transaction(() => {
      const current =
        db
          .prepare<[], { version: number | null }>(
            'SELECT MAX(version) AS version FROM schema_migrations',
          )
          .get()?.version ?? 0;
      if (current === 0) {
        db.exec(schema);
        record(11);
      } else if (current < 10 || current > 11)
        throw new SeedError(
          'This database belongs to another Seed schema. Use a fresh data directory.',
        );
      return current || 11;
    })();
    if (version === 10) {
      // The migration deletes retired records, so keep a copy of the database as it was.
      const backup = path.join(dataDirectory, 'studio-before-v11.sqlite');
      if (!existsSync(backup)) db.prepare('VACUUM INTO ?').run(backup);
      db.transaction(() => {
        record(11);
        return retireLegacyRecords(db, dataDirectory);
      })()();
    }
    db.exec(
      `CREATE INDEX IF NOT EXISTS assets_library_scope ON assets(COALESCE(json_extract(${metadataSql()},'$.mode'),'sfw'), created_at DESC,id DESC,kind) WHERE COALESCE(json_extract(${metadataSql()},'$.state'),'ready')='ready'`,
    );
    db.exec('CREATE INDEX IF NOT EXISTS assets_newest ON assets(created_at DESC,id DESC)');
    return db;
  } catch (error) {
    db.close();
    throw error;
  }
}
