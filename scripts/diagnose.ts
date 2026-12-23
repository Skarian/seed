import { spawnSync } from 'node:child_process';
import { globSync, statSync } from 'node:fs';
import path from 'node:path';
import { parseArgs } from 'node:util';
import { metadataSql, openDatabase } from '../server/core/db.ts';
import { resolvePaths } from '../server/core/storage.ts';
import { jobErrors } from '../server/jobs/messages.ts';

// Extract only scalar leaves, even if a future schema replaces a leaf with an object.
const leaf = (key: string, column = 'snapshot_json') => {
  const source = metadataSql(column);
  return `CASE WHEN json_type(${source}, '$.${key}') IN ('text','integer','real','true','false')
    THEN json_extract(${source}, '$.${key}') END`;
};
const data = (key: string) => leaf(key, 'data_json');
const fixedError = (column: string) =>
  `(SELECT value FROM json_each(@errors) WHERE value=${leaf('error', column)})`;
const recent = "updated_at >= @cutoff OR state NOT IN ('completed','failed','cancelled')";

try {
  const {
    values: { profile, since = '2h' },
  } = parseArgs({ options: { profile: { type: 'string' }, since: { type: 'string' } } });
  if (!profile || !/^[1-9]\d*[mhd]$/.test(since)) throw Error();
  const minutes = since.endsWith('h') ? 60 : since.endsWith('d') ? 1440 : 1;
  const cutoff = new Date(Date.now() - Number(since.slice(0, -1)) * minutes * 60000).toISOString();
  const { data: directory } = resolvePaths(profile);
  const smi = spawnSync('nvidia-smi', ['-q', '-x'], {
    encoding: 'utf8',
    windowsHide: true,
    timeout: 5000,
  });
  const gpus =
    smi.status === 0
      ? Array.from(smi.stdout.matchAll(/<gpu\s[^>]*>(.*?)<\/gpu>/gs), ([gpu]) => {
          const memory = /<fb_memory_usage>(.*?)<\/fb_memory_usage>/s.exec(gpu)?.[1] ?? '';
          return {
            utilization_percent: Number(/<gpu_util>(\d+) %/.exec(gpu)?.[1]),
            used_mib: Number(/<used>(\d+) MiB/.exec(memory)?.[1]),
            total_mib: Number(/<total>(\d+) MiB/.exec(memory)?.[1]),
            processes: Array.from(gpu.matchAll(/<process_info>(.*?)<\/process_info>/gs)).flatMap(
              ([entry]) => {
                if (!/<type>C(?:\+G)?<\/type>/.test(entry)) return [];
                const executable =
                  /<process_name>"?([A-Za-z]:\\[^<"]*?\.exe|[^\s<"]+)(?=["\s<])/i.exec(entry)?.[1];
                return executable ? [path.win32.basename(executable)] : [];
              },
            ),
          };
        })
      : undefined;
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
    const errors = JSON.stringify(Object.values(jobErrors));
    const rows = (sql: string) => db.prepare(sql).all({ cutoff, errors });
    const report = db.transaction(() => ({
      since: cutoff,
      gpus,
      chat_turns: rows(`SELECT c.id chat_id,c.mode,
        ${leaf('transcript.state', 'm.value')} state,
        ${leaf('transcript.started_at', 'm.value')} started_at,
        ${leaf('transcript.ended_at', 'm.value')} ended_at
        FROM chats c,json_each(${metadataSql('c.body_json')},'$.messages') m
        WHERE m.type='object' AND state IN ('running','completed','stopped','failed')
          AND (state='running' OR started_at>=@cutoff OR ended_at>=@cutoff)
        ORDER BY started_at DESC`),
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
        ${fixedError('snapshot_json')} seed_error,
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
          WHEN 'unclassified' THEN coalesce(seed_error,'No recognized worker error code. Free text withheld.') END error_message
        FROM recent_jobs ORDER BY updated_at DESC,id`),
      attempts: rows(`SELECT id,job_id,worker_id,state,${leaf('created_at')} created_at
        FROM job_attempts WHERE job_id IN (SELECT id FROM jobs WHERE ${recent}) ORDER BY created_at`),
      // http.response stores Fastify's route template, never the request URL.
      events: rows(`SELECT at,operation,level,worker_id,${data('job_id')} job_id,
        CASE WHEN operation='state_changed' THEN ${data('state')} END state,
        CASE WHEN operation='state_changed' THEN ${fixedError('data_json')} END seed_error,
        CASE WHEN operation='http.response' THEN ${data('method')} END method,
        CASE WHEN operation='http.response' THEN ${data('path')} END path,
        CASE WHEN typeof(${data('status')})='integer' THEN ${data('status')} END status
        FROM diagnostic_events WHERE at>=@cutoff AND (level!='info' OR operation='state_changed')
        UNION ALL SELECT at,operation,'info',worker_id,NULL,${data('state')},NULL,NULL,NULL,NULL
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
