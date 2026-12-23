import { globSync, statSync } from 'node:fs';
import path from 'node:path';
import { parseArgs } from 'node:util';
import { metadataSql, openDatabase } from '../server/core/db.ts';
import { resolvePaths } from '../server/core/storage.ts';

// Extract only scalar leaves, even if a future schema replaces a leaf with an object.
const leaf = (key: string, column = 'snapshot_json') => {
  const source = metadataSql(column);
  return `CASE WHEN json_type(${source}, '$.${key}') IN ('text','integer','real','true','false')
    THEN json_extract(${source}, '$.${key}') END`;
};
const data = (key: string) => leaf(key, 'data_json');
const recent = "updated_at >= @cutoff OR state NOT IN ('completed','failed','cancelled')";

try {
  const {
    values: { profile, since = '2h' },
  } = parseArgs({ options: { profile: { type: 'string' }, since: { type: 'string' } } });
  if (!profile || !/^[1-9]\d*[mhd]$/.test(since)) throw Error();
  const minutes = since.endsWith('h') ? 60 : since.endsWith('d') ? 1440 : 1;
  const cutoff = new Date(Date.now() - Number(since.slice(0, -1)) * minutes * 60000).toISOString();
  const { data: directory } = resolvePaths(profile);
  // Each local launch gets a fresh runtime directory. Never open the log.
  const cwd = path.join(
    process.env.SEED_LOCAL_ROOT ?? path.join(directory, 'local-worker'),
    'instances',
  );
  const engine_launches = globSync('*/engine.log', { cwd })
    .map((file) => statSync(path.join(cwd, file)).birthtime.toISOString())
    .sort();
  // Enable SQLite URI options before better-sqlite3 initializes in this process.
  process.env.SQLITE_USE_URI = '1';
  const db = openDatabase(directory, { readonly: true });
  try {
    const rows = (sql: string) => db.prepare(sql).all({ cutoff });
    const report = db.transaction(() => ({
      since: cutoff,
      engine_launches: engine_launches.filter(
        (at) => at >= cutoff || at === engine_launches.at(-1),
      ),
      service: rows(`SELECT at, operation FROM diagnostic_events WHERE category='server'
        AND operation IN ('started','stopped') AND (at>=@cutoff OR id=(SELECT max(id) FROM diagnostic_events
          WHERE category='server' AND operation IN ('started','stopped'))) ORDER BY id`),
      workers: rows(`SELECT id, ${leaf('state')} state,
        coalesce(${leaf('executor')},'cloud') executor,
        ${leaf('created_at')} created_at, ${leaf('allocated_at')} allocated_at, ${leaf('ready')} ready,
        ${leaf('ready_at')} ready_at, ${leaf('released_at')} released_at,
        ${leaf('current_job_id')} current_job_id, ${leaf('session_id')} engine_session_id
        FROM pool_workers WHERE released_at IS NULL OR released_at>=@cutoff ORDER BY created_at`),
      jobs: rows(`WITH recent_jobs AS (SELECT id, workflow, state, created_at, updated_at,
        ${leaf('worker.id')} worker_id, ${leaf('worker.executor')} executor,
        ${leaf('worker.execution_id')} execution_id, ${leaf('worker.local_retry_count')} local_retry_count,
        ${leaf('metrics.submitted_at')} submitted_at, ${leaf('metrics.terminal_at')} terminal_at,
        ${leaf('metrics.saved_at')} saved_at,
        ${leaf('metrics.elapsed_to_terminal_seconds')} elapsed_to_terminal_seconds,
        ${leaf('metrics.elapsed_to_saved_seconds')} elapsed_to_saved_seconds,
        CASE ${leaf('worker.receipt.manifest.error.code')}
          WHEN 'out_of_memory' THEN 'out_of_memory' WHEN 'interrupted' THEN 'interrupted'
          WHEN 'unknown' THEN 'unknown' ELSE CASE WHEN state='failed' OR json_type(${metadataSql('snapshot_json')},'$.error')='text'
            THEN 'unclassified' END END error_code
        FROM jobs WHERE ${recent})
        SELECT *, CASE error_code WHEN 'out_of_memory' THEN 'The engine ran out of memory.'
          WHEN 'interrupted' THEN 'Execution was interrupted.'
          WHEN 'unknown' THEN 'Generation stopped before producing a complete output.'
          WHEN 'unclassified' THEN 'No recognized worker error code. Free text withheld.' END error_message
        FROM recent_jobs ORDER BY updated_at DESC`),
      attempts: rows(`SELECT id,job_id,worker_id,state,${leaf('created_at')} created_at
        FROM job_attempts WHERE job_id IN (SELECT id FROM jobs WHERE ${recent}) ORDER BY created_at`),
      // http.response stores Fastify's route template, never the request URL.
      events: rows(`SELECT at,operation,level,worker_id,${data('job_id')} job_id,
        CASE WHEN operation='state_changed' THEN ${data('state')} END state,
        CASE WHEN operation='http.response' THEN ${data('method')} END method,
        CASE WHEN operation='http.response' THEN ${data('path')} END path,
        CASE WHEN typeof(${data('status')})='integer' THEN ${data('status')} END status
        FROM diagnostic_events WHERE at>=@cutoff AND (level!='info' OR operation='state_changed')
        UNION ALL SELECT at,operation,'info',worker_id,NULL,${data('state')},NULL,NULL,NULL
        FROM acquisition_events WHERE operation='state_changed' AND at>=@cutoff ORDER BY at`),
    }))();
    console.log(JSON.stringify(report, null, 2));
  } finally {
    db.close();
  }
} catch {
  console.error(
    'Cannot read diagnostics. Check --profile <directory>, --since <2h|30m|1d> and the Seed database.',
  );
  process.exitCode = 1;
}
