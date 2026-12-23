import { randomUUID } from 'node:crypto';
import Database from 'better-sqlite3';
import { existsSync, rmSync } from 'node:fs';
import path from 'node:path';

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

export function openDatabase(dataDirectory: string) {
  const db = new Database(path.join(dataDirectory, 'studio.sqlite'));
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
    // Version 10 is the oldest schema an existing database may have; 12 is current.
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
      } else if (current < 10 || current > 12)
        throw Error('This database belongs to another Seed schema. Use a fresh data directory.');
      return current;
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
    if (version < 12) {
      const backup = path.join(dataDirectory, 'studio-before-v12.sqlite');
      if (version && !existsSync(backup)) db.prepare('VACUUM INTO ?').run(backup);
      db.transaction(() => {
        migrateAttempts(db);
        record(12);
      })();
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

// This PC's spool survives engine shutdown. Rental spools disappear on release.
const holdsGpu = "ended_at IS NULL AND (state!='saving' OR worker_id NOT LIKE 'local-%')";
function migrateAttempts(db: Database.Database) {
  db.exec(`
    DROP INDEX one_worker_attempt;
    DROP INDEX one_job_attempt;
    ALTER TABLE job_attempts DROP COLUMN snapshot_json;
    ALTER TABLE job_attempts ADD COLUMN engine_session_id TEXT;
    ALTER TABLE job_attempts ADD COLUMN reason TEXT;
    ALTER TABLE job_attempts ADD COLUMN ended_at TEXT;
    ALTER TABLE job_attempts ADD COLUMN null_since INTEGER;
    ALTER TABLE job_attempts ADD COLUMN failure_since INTEGER;
    ALTER TABLE job_attempts ADD COLUMN retry_at INTEGER;
    ALTER TABLE job_attempts ADD COLUMN failures INTEGER DEFAULT 0;
    ALTER TABLE job_attempts ADD COLUMN cleanup INTEGER DEFAULT 0;
    CREATE TABLE worker_health(worker_id TEXT PRIMARY KEY, since INTEGER, due INTEGER, failures INTEGER DEFAULT 0, starts INTEGER DEFAULT 0, restart_session TEXT);
    CREATE INDEX jobs_state ON jobs(state,created_at);
    CREATE INDEX attempt_history ON job_attempts(job_id);
    UPDATE job_attempts AS a SET ended_at=j.updated_at,
      state=CASE j.state WHEN 'completed' THEN 'succeeded' WHEN 'failed' THEN 'failed' WHEN 'cancelled' THEN 'cancelled' ELSE 'lost' END
      FROM jobs j WHERE j.id=a.job_id AND a.state!='active';
    CREATE TEMP TABLE owners AS SELECT id,json_extract(snapshot_json,'$.current_job_id') job_id,
      json_extract(snapshot_json,'$.attempt_id') attempt FROM pool_workers
      WHERE json_extract(${valid('snapshot_json')},'$.current_job_id') IS NOT NULL;
    CREATE TEMP TABLE migrating AS SELECT j.id job_id,
      coalesce(json_extract(j.snapshot_json,'$.worker.id'),a.worker_id,w.id) worker_id,
      coalesce(json_extract(j.snapshot_json,'$.worker.execution_id'),a.id,w.attempt,j.id) attempt,
      json_extract(j.snapshot_json,'$.worker.receipt.submission.engine_session_id') session,
      CASE WHEN j.state IN ('completed','cancelled','failed','copying') OR json_extract(j.snapshot_json,'$.worker.receipt.manifest.state')='completed' THEN 'saving'
        WHEN j.state IN ('queued','uploading') OR json_extract(j.snapshot_json,'$.worker.graph') IS NULL AND j.state='needs_attention' THEN 'starting'
        WHEN j.state='submitting' OR json_extract(j.snapshot_json,'$.submission_pending') THEN 'submitted' ELSE 'running' END phase
      FROM jobs j LEFT JOIN job_attempts a ON a.job_id=j.id AND a.state='active'
      LEFT JOIN owners w ON w.job_id=j.id
      WHERE ${valid('j.snapshot_json')} IS NOT NULL AND (a.id IS NOT NULL OR j.state IN ('uploading','submitting','running','copying','cancel_requested','needs_attention')
        OR (j.state IN ('completed','cancelled','failed') AND json_extract(j.snapshot_json,'$.worker.receipt') IS NOT NULL AND NOT coalesce(json_extract(j.snapshot_json,'$.worker.acknowledged'),0)));
    UPDATE migrating SET attempt=job_id WHERE worker_id NOT LIKE 'local-%';
    UPDATE job_attempts SET state='lost',reason='worker_gone',ended_at=strftime('%Y-%m-%dT%H:%M:%fZ','now')
      WHERE state='active' AND job_id NOT IN (SELECT job_id FROM migrating);
    DELETE FROM job_attempts WHERE state='active';
    INSERT OR REPLACE INTO job_attempts(id,job_id,worker_id,state,engine_session_id)
      SELECT attempt,job_id,worker_id,phase,session FROM migrating JOIN pool_workers ON id=worker_id;
    -- Legacy snapshots can claim the same GPU. Prefer its recorded owner, then
    -- unfinished work, then the newest job. A released rental has no spool left.
    WITH ranked AS (
      SELECT a.id, j.state job_state, j.updated_at, json_extract(${valid('p.snapshot_json')},'$.state')='released' released,
        row_number() OVER (PARTITION BY a.worker_id ORDER BY w.job_id IS NOT NULL DESC,
          j.state NOT IN ('completed','failed','cancelled') DESC, j.updated_at DESC, j.id) position
      FROM (SELECT * FROM job_attempts WHERE ${holdsGpu}) a JOIN jobs j ON j.id=a.job_id JOIN pool_workers p ON p.id=a.worker_id
      LEFT JOIN owners w ON w.id=a.worker_id AND w.job_id=j.id
    )
    UPDATE job_attempts SET ended_at=r.updated_at,
      state=CASE r.job_state WHEN 'completed' THEN 'succeeded' WHEN 'failed' THEN 'failed' WHEN 'cancelled' THEN 'cancelled' ELSE 'lost' END,
      reason=CASE WHEN r.job_state NOT IN ('completed','failed','cancelled') THEN 'worker_gone' END,
      cleanup=worker_id NOT LIKE 'local-%' AND NOT coalesce(r.released,0)
      FROM ranked r WHERE r.id=job_attempts.id AND (r.released OR r.position>1);
    INSERT OR IGNORE INTO job_cancel_intents SELECT id FROM jobs WHERE state='cancel_requested';
    UPDATE jobs SET snapshot_json=json_set(snapshot_json,'$.current_attempt_id',json_extract(snapshot_json,'$.worker.execution_id'))
      WHERE json_extract(${valid('snapshot_json')},'$.worker.execution_id') IS NOT NULL AND state IN ('failed','cancelled','completed');
    UPDATE jobs SET snapshot_json=json_set(jobs.snapshot_json,'$.current_attempt_id',a.id,'$.worker.id',a.worker_id)
      FROM job_attempts a WHERE jobs.id=a.job_id AND a.ended_at IS NULL;
    UPDATE jobs SET state=CASE WHEN state='cancel_requested' THEN 'cancelled' WHEN state IN ('completed','cancelled','failed') THEN state
      WHEN id IN (SELECT job_id FROM job_attempts WHERE ended_at IS NULL) THEN 'running' ELSE 'queued' END
      WHERE ${valid('snapshot_json')} IS NOT NULL;
    UPDATE jobs SET snapshot_json=json_remove(json_set(snapshot_json,'$.state',state),
      '$.interruption','$.local_retry_count','$.recovery_blocked','$.submission_pending','$.recovery','$.worker.interruption','$.worker.local_retry_count','$.worker.local_preparation_blocked','$.worker.submitted','$.worker.execution_id','$.worker.acknowledged','$.worker.quit_now')
      WHERE ${valid('snapshot_json')} IS NOT NULL;
    UPDATE jobs SET snapshot_json=json_set(snapshot_json,'$.failure',json_object('code','unknown','message',coalesce(json_extract(snapshot_json,'$.error'),'Generation failed.'))) WHERE state='failed' AND ${valid('snapshot_json')} IS NOT NULL;
    UPDATE pool_workers SET snapshot_json=json_remove(snapshot_json,'$.current_job_id','$.attempt_id','$.interrupted') WHERE ${valid('snapshot_json')} IS NOT NULL;
    UPDATE pool_workers SET snapshot_json=json_set(snapshot_json,'$.state','starting') WHERE json_extract(${valid('snapshot_json')},'$.state')='recovering';
    DROP TABLE owners;
    DROP TABLE migrating;
    CREATE UNIQUE INDEX one_worker_attempt ON job_attempts(worker_id) WHERE ${holdsGpu};
    CREATE UNIQUE INDEX one_job_attempt ON job_attempts(job_id) WHERE ended_at IS NULL;
    CREATE INDEX pending_cleanup ON job_attempts(worker_id) WHERE cleanup!=0;
  `);
}

export type Attempt = {
  id: string;
  job_id: string;
  worker_id: string;
  state:
    'starting' | 'submitted' | 'running' | 'saving' | 'succeeded' | 'failed' | 'lost' | 'cancelled';
  engine_session_id: string | null;
  reason: string | null;
  null_since: number | null;
  failure_since: number | null;
  retry_at: number | null;
  failures: number;
};
export function reservation(db: Database.Database, worker: string) {
  return db
    .prepare<[string], Attempt>(`SELECT * FROM job_attempts WHERE worker_id=? AND ${holdsGpu}`)
    .get(worker);
}
export function beginAttempt(db: Database.Database, job: string, worker: string) {
  const id = randomUUID();
  db.prepare("INSERT INTO job_attempts(id,job_id,worker_id,state) VALUES(?,?,?,'starting')").run(
    id,
    job,
    worker,
  );
  return id;
}
