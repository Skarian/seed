// Job records: their saved form, their states and how they are read and written.
import type Database from 'better-sqlite3';
import { Type, type Static } from 'typebox';
import { maybe, optional, type Mode } from '../../shared/contracts/common.js';
import { LoraSelection } from '../../shared/contracts/generation.js';
import { JobRecord } from '../../shared/contracts/jobs.js';
import { nextProgress } from '../../shared/generation-progress.js';
import type { Attempt } from '../core/db.js';
import { transition, type Transitions } from '../core/states.js';
import { matches } from '../core/storage.js';
import { PreparedReference } from '../library/prepare.js';
import { parseSavedRequests } from '../requests/workflows.js';
import { cancelIntent } from '../core/db.js';
import { outputMetadata } from './outputs.js';
import { localExecutor, type ExecutionWorker } from '../pool/executors.js';
import type { WorkerPool } from '../pool/pool.js';
import { OutputManifest, type WorkerOutput } from '../worker/contracts.js';

/**
 * What a worker reported about one attempt. Older releases saved the worker's record
 * unchecked, so only the fields the runner reads are checked here; each output is
 * checked when it is retrieved.
 */
const Receipt = Type.Object({
  submission: Type.Optional(Type.Object({ engine_session_id: maybe.string })),
  manifest: Type.Optional(
    Type.Object({
      state: OutputManifest.properties.state,
      outputs: Type.Array(Type.Unknown()),
      error: OutputManifest.properties.error,
    }),
  ),
  manifest_digest: optional.string,
});
export type Receipt = Static<typeof Receipt>;
const GraphLora = Type.Object({
  filename: Type.String(),
  sha256: Type.String(),
  strength_model: Type.Number(),
});
/** The worker assignment saved with a job: its route, graph, submission and receipt. */
const Assignment = Type.Object({
  ...JobRecord.properties.worker.properties,
  loras: Type.Array(LoraSelection),
  graph: Type.Optional(Type.Record(Type.String(), Type.Unknown())),
  submission: Type.Optional(Type.Object({ route: Type.String(), loras: Type.Array(GraphLora) })),
  receipt: Type.Optional(Receipt),
});
const StoredJob = Type.Object({
  ...Type.Omit(JobRecord, ['recovery', 'submission_pending', 'recovery_blocked']).properties,
  state: Type.Enum(['queued', 'running', 'completed', 'cancelled', 'failed']),
  current_attempt_id: optional.string,
  retry_after: optional.number,
  queued_at: optional.string,
  failure: Type.Optional(Type.Object({ code: Type.String(), message: Type.String() })),
  agent: Type.Optional(Type.Object({ directory: Type.String(), file: optional.string })),
  worker: Type.Optional(Assignment),
  prepared: Type.Optional(Type.Array(PreparedReference)),
});
export type Job = Static<typeof StoredJob>;

type JobState = Job['state'];
export const jobTransitions = {
  queued: ['running', 'cancelled'],
  running: ['queued', 'completed', 'failed', 'cancelled'],
  completed: [],
  failed: ['queued'],
  cancelled: ['queued'],
} as const satisfies Transitions<JobState>;
export const move = (job: Job, next: JobState) => transition(jobTransitions, job, next);
export const executionId = (job: Job) => {
  if (!job.current_attempt_id) throw Error('Missing current attempt.');
  return job.current_attempt_id;
};
const endings = ['failed', 'lost', 'cancelled'] as const;
const attempts = {
  starting: ['submitted', ...endings],
  submitted: ['running', 'saving', ...endings],
  running: ['saving', ...endings],
  saving: ['succeeded', ...endings],
  succeeded: [],
  lost: [],
  failed: [],
  cancelled: [],
} as const satisfies Transitions<Attempt['state']>;
export const assignment = (job: Job) => {
  if (!job.worker) throw Error('This job has no worker assignment.');
  return job.worker;
};
export const terminal = ['completed', 'failed', 'cancelled'];
/** Newest first, after the job with id `cursor` when it is not empty. */
const PAGE = `WITH scoped AS NOT MATERIALIZED (
  SELECT id,snapshot_json,created_at FROM jobs WHERE CASE WHEN json_valid(snapshot_json)
    THEN json_extract(snapshot_json,'$.request.mode') ELSE 'sfw' END = ?
) SELECT id,snapshot_json FROM scoped WHERE (? = '' OR (created_at,id) <
  (SELECT created_at,id FROM scoped WHERE id=?)) ORDER BY created_at DESC,id DESC LIMIT ?`;

/**
 * Saved jobs, and the tasks this process has in flight for them. Only Seed writes jobs, so
 * one that does not match its schema is damaged: lists skip it and opening it throws.
 */
export class JobStore {
  readonly db: Database.Database;
  readonly pool: WorkerPool;
  stopped = false;
  private inFlight = new Map<string, Promise<void>>();
  readonly uploads = new Map<string, AbortController>();
  private damaged = new Set<string>();
  constructor(db: Database.Database, pool: WorkerPool) {
    this.db = db;
    this.pool = pool;
  }
  cancelled(id: string) {
    return cancelIntent(this.db, id);
  }
  private rows(sql: string, ...values: unknown[]) {
    return this.db.prepare<unknown[], { id: string; snapshot_json: string }>(sql).all(...values);
  }
  /** The readable jobs among `rows`. A damaged one is skipped and reported once. */
  private readable(rows: { id: string; snapshot_json: string }[]): Job[] {
    return rows.flatMap(({ id, snapshot_json }) => {
      try {
        const job = parseSavedRequests(snapshot_json);
        if (!matches(StoredJob, job)) throw Error('A saved job is damaged.');
        return [job];
      } catch {
        // The parse error can quote the saved text, which holds the prompt, so report only the id.
        if (!this.damaged.has(id))
          this.pool.diagnostics?.error('job.damaged', Error('A saved job is damaged.'), {
            job_id: id,
          });
        this.damaged.add(id);
        return [];
      }
    });
  }
  /** A page of up to `limit` jobs. The cursor counts damaged rows too, so paging reaches every job. */
  page(limit: number, cursor = '', mode: Mode = 'sfw') {
    const rows = this.rows(PAGE, mode, cursor, cursor, limit + 1);
    const next = rows.length > limit ? (rows[limit - 1]?.id ?? null) : null;
    return { items: this.readable(rows.slice(0, limit)), next_cursor: next };
  }
  agentJobs(ids?: string[]) {
    const scope =
      "CASE WHEN json_valid(snapshot_json) THEN json_type(snapshot_json,'$.agent') END='object'";
    return this.readable(
      ids
        ? this.rows(
            `SELECT jobs.id,snapshot_json FROM json_each(?) ids JOIN jobs ON jobs.id=ids.value WHERE ${scope} ORDER BY ids.key`,
            JSON.stringify(ids),
          )
        : this.rows(
            `SELECT id,snapshot_json FROM jobs WHERE ${scope} ORDER BY created_at DESC,submission_index LIMIT 20`,
          ),
    );
  }
  all(ids?: string[]): Job[] {
    if (ids)
      return this.readable(
        this.rows(
          'SELECT jobs.id,snapshot_json FROM json_each(?) ids JOIN jobs ON jobs.id=ids.value ORDER BY ids.key',
          JSON.stringify(ids),
        ),
      );
    return this.readable(
      this.rows('SELECT id,snapshot_json FROM jobs ORDER BY created_at, submission_index'),
    );
  }
  private lookup(id: string) {
    const rows = this.rows('SELECT id,snapshot_json FROM jobs WHERE id = ?', id);
    const [job = null] = this.readable(rows);
    return { job, damaged: rows.length > 0 && !job };
  }
  /** Job `id`, or null when it is missing or damaged. */
  get(id: string): Job | null {
    return this.lookup(id).job;
  }
  /** Job `id` for a request that opens it; a damaged job is refused rather than reported missing. */
  open(id: string): Job | null {
    const { job, damaged } = this.lookup(id);
    if (damaged) throw Error('This saved job is damaged and cannot be opened.');
    return job;
  }
  isInFlight(id: string) {
    return this.inFlight.has(id);
  }
  tasks() {
    return Promise.allSettled(this.inFlight.values());
  }
  track(id: string, action: () => Promise<void>) {
    // Reserve before action's first await; an older task cannot delete its successor.
    const task = Promise.resolve()
      .then(action)
      .catch((error: unknown) => {
        this.pool.diagnostics?.error('job.background', error, {
          job_id: id,
          worker_id: this.get(id)?.worker?.id,
        });
      })
      .finally(() => {
        if (this.inFlight.get(id) === task) this.inFlight.delete(id);
      });
    this.inFlight.set(id, task);
    return task;
  }
  save(job: Job) {
    const { job: latest, damaged } = this.lookup(job.id);
    // Only Seed writes jobs, so a damaged record is kept for review, never overwritten.
    if (damaged) throw Error('This saved job is damaged and cannot be changed.');
    if (
      job.current_attempt_id &&
      latest?.current_attempt_id &&
      latest.current_attempt_id !== job.current_attempt_id
    )
      return;
    if (this.cancelled(job.id) && !terminal.includes(job.state)) move(job, 'cancelled');
    if (job.metrics && terminal.includes(job.state) && !job.metrics.terminal_at) {
      job.metrics.terminal_at = new Date().toISOString();
      job.metrics.elapsed_to_terminal_seconds =
        (Date.parse(job.metrics.terminal_at) - Date.parse(job.created_at)) / 1000;
    }

    this.updateProgress(job);
    job.updated_at = new Date(
      Math.max(Date.now(), Date.parse(latest?.updated_at ?? '') + 1 || 0),
    ).toISOString();
    const { id: job_id, state, error, metrics, outputs } = job;
    if (latest?.state !== state || latest.error !== error)
      this.pool.diagnostics?.event({
        category: 'job',
        operation: 'state_changed',
        worker_id: job.worker?.id,
        level: error ? 'warn' : 'info',
        data: { job_id, workflow: job.request.workflow, state, error, metrics, outputs },
      });
    this.db
      .prepare('UPDATE jobs SET state=?, snapshot_json=?, updated_at=? WHERE id=?')
      .run(job.state, JSON.stringify(job), job.updated_at, job.id);
  }
  queued() {
    return this.readable(
      this.rows(
        "SELECT id,snapshot_json FROM jobs WHERE state='queued' ORDER BY coalesce(json_extract(CASE WHEN json_valid(snapshot_json) THEN snapshot_json END,'$.queued_at'),created_at),rowid",
      ),
    );
  }
  openAttempts() {
    return this.db.prepare<[], Attempt>('SELECT * FROM job_attempts WHERE ended_at IS NULL').all();
  }
  current(job: Job) {
    return (
      !!this.db
        .prepare('SELECT 1 FROM job_attempts WHERE id=? AND ended_at IS NULL')
        .get(job.current_attempt_id) &&
      this.get(job.id)?.current_attempt_id === job.current_attempt_id
    );
  }
  counts(job: Job) {
    const row = this.db
      .prepare<
        [number, string],
        { attempts: number; losses: number; last: number; storage: number }
      >(
        "SELECT count(*) attempts,count(*) FILTER(WHERE state='saving' AND reason='storage') storage,count(*) FILTER(WHERE state='lost' AND coalesce(reason,'') NOT IN ('seed_restart','user_stopped','worker_gone','worker_down','worker_unreachable') AND rowid>?) losses,coalesce(max(rowid),0) last FROM job_attempts WHERE job_id=?",
      )
      .get(job.retry_after ?? 0, job.id);
    if (!row) throw Error('Attempt count unavailable.');
    return row;
  }
  requeue(job: Job) {
    move(job, 'queued');
    job.worker = { loras: assignment(job).loras };
    job.queued_at = new Date().toISOString();
    delete job.current_attempt_id;
    delete job.failure;
    if (
      this.db.prepare('SELECT 1 FROM job_attempts WHERE job_id=? AND ended_at IS NULL').get(job.id)
    )
      job.waiting_reason = 'Waiting for the previous attempt to finish cancelling.';
    else delete job.waiting_reason;
    if (job.metrics) job.metrics = { inputs: job.metrics.inputs };
    job.error = null;
    this.save(job);
  }
  change(
    job: Job,
    a: Attempt,
    state: Attempt['state'],
    reason: string | null = null,
    message = 'The worker could not generate this output.',
  ) {
    const code = reason ?? 'unknown';
    const cleanup = Number(
      code === 'worker_unreachable' ||
        (['running', 'submitted'].includes(a.state) &&
          [
            'receipt_failed',
            'submit_failed',
            'probe_failed',
            'cancel_failed',
            'engine_unavailable',
            'storage',
          ].includes(code)),
    );
    this.db.transaction(() => {
      const end = ['lost', 'failed', 'cancelled', 'succeeded'].includes(state);
      const previous = a.state;
      transition(attempts, a, state);
      const changed = this.db
        .prepare(
          `UPDATE job_attempts SET state=?,engine_session_id=?,reason=?,ended_at=?,failure_since=NULL,retry_at=NULL,failures=0,cleanup=(? AND worker_id NOT LIKE 'local-%') WHERE id=? AND ended_at IS NULL`,
        )
        .run(
          state,
          a.engine_session_id,
          reason,
          end ? new Date(this.pool.now()).toISOString() : null,
          cleanup,
          a.id,
        );
      if (!changed.changes) return;
      a.failures = 0;
      a.failure_since = null;
      a.retry_at = null;
      a.reason = reason;
      if (previous !== 'saving' && (end || state === 'saving'))
        this.pool.local?.idleAfterAttempt(a.worker_id);
      if (this.get(job.id)?.current_attempt_id !== a.id) return;
      if (terminal.includes(job.state)) return;
      if (state === 'saving') this.pool.saving(job.id);
      if (this.cancelled(job.id) || state === 'cancelled') move(job, 'cancelled');
      else if (state === 'succeeded') move(job, 'completed');
      else if (state === 'lost' || state === 'failed') {
        if (state === 'lost' && this.counts(job).losses <= 3) return this.requeue(job);
        move(job, 'failed');
        job.error =
          state === 'lost' ? 'Generation failed after four attempts. ' + message : message;
        job.failure = { code, message: job.error };
      }
      this.save(job);
    })();
  }
  /** Commit the Library entry, current attempt and job together. */
  publish(
    job: Job,
    a: Attempt,
    id: string,
    kind: string,
    relative: string,
    media: object,
    w: ExecutionWorker,
    output: WorkerOutput,
  ) {
    const metadata = { ...media, ...outputMetadata(job, w, output, a.id) };
    this.db.transaction(() => {
      if (!this.current(job) || this.cancelled(job.id)) return;
      this.db
        .prepare('INSERT INTO assets VALUES (?,?,?,?,?,?)')
        .run(id, kind, 'Generated ' + kind, relative, JSON.stringify(metadata), job.created_at);
      const { note } = job.request;
      if (note) this.db.prepare('INSERT OR IGNORE INTO asset_notes VALUES (?,?,0)').run(id, note);
      job.outputs = [id];

      if (job.metrics) {
        job.metrics.saved_at = new Date().toISOString();
        job.metrics.elapsed_to_saved_seconds = (Date.now() - Date.parse(job.created_at)) / 1000;
      }
      this.change(job, a, 'succeeded');
    })();
  }
  refreshProgress(job: Job) {
    const previous = job.progress;
    this.updateProgress(job);
    if (JSON.stringify(job.progress) !== JSON.stringify(previous) && this.current(job))
      this.save(job);
  }
  private updateProgress(job: Job) {
    if (job.state !== 'running') {
      delete job.progress;
      return;
    }
    const shown = job.worker?.receipt ? 'saving' : job.worker?.submission ? 'running' : 'starting';
    const worker = job.worker?.id && this.pool.executor(job.worker.id);
    const held = worker && worker.current_job_id === job.id ? worker : undefined;
    if (shown === 'starting') {
      const loras = held && localExecutor(held) && held.adapters_ready === false;
      const previous = Boolean(job.progress?.preparing_loras) === loras ? job.progress : undefined;
      const next = nextProgress(previous, 'starting', undefined, new Date());
      job.progress = loras ? { ...next, preparing_loras: true } : next;
    } else if (shown === 'running' && held?.current_phase) {
      const { phase, percent } = held.current_phase;
      job.progress = nextProgress(job.progress, phase, percent, new Date());
    } else if (shown === 'saving')
      job.progress = nextProgress(job.progress, 'finishing', undefined, new Date());
    else delete job.progress;
  }
}
