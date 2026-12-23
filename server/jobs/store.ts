// Job records: their saved form, their states and how they are read and written.
import { SeedError } from '../../shared/client-failure.js';
import type Database from 'better-sqlite3';
import { Type, type Static } from 'typebox';
import { maybe, optional, type Mode } from '../../shared/contracts/common.js';
import { LoraSelection } from '../../shared/contracts/generation.js';
import { JobRecord, type JobState } from '../../shared/contracts/jobs.js';
import { nextProgress } from '../../shared/generation-progress.js';
import { jobState } from '../../shared/jobs.js';
import { transition, type Transitions } from '../core/states.js';
import { matches } from '../core/storage.js';
import { PreparedReference } from '../library/prepare.js';
import { parseSavedRequests } from '../requests/workflows.js';
import { cancelIntent } from '../core/db.js';
import { localExecutor, type ExecutionWorker } from '../pool/executors.js';
import type { WorkerPool } from '../pool/pool.js';
import { OutputManifest } from '../worker/contracts.js';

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
      error: Type.Optional(Type.Unknown()),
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
  execution_id: optional.string,
  local_retry_count: optional.number,
  local_preparation_blocked: optional.boolean,
  loras: Type.Array(LoraSelection),
  graph: Type.Optional(Type.Record(Type.String(), Type.Unknown())),
  submission: Type.Optional(Type.Object({ route: Type.String(), loras: Type.Array(GraphLora) })),
  interruption: Type.Optional(Type.Literal('engine_interrupted')),
  submitted: optional.boolean,
  receipt: Type.Optional(Receipt),
  acknowledged: optional.boolean,
  quit_now: optional.boolean,
});
const StoredJob = Type.Object({
  ...JobRecord.properties,
  agent: Type.Optional(Type.Object({ directory: Type.String(), file: optional.string })),
  worker: Type.Optional(Assignment),
  prepared: Type.Optional(Type.Array(PreparedReference)),
});
export type Job = Static<typeof StoredJob>;

/** Every way a job in flight can stop. */
const ending = ['needs_attention', 'cancel_requested', 'failed', 'cancelled'] as const;
/**
 * Every job state change the scheduler makes. A finished job with an unacknowledged
 * receipt is still reconciled, so it can return to needs_attention when its worker fails.
 */
export const jobTransitions = {
  queued: ['uploading', 'needs_attention', 'cancelled'],
  blocked: ['queued', 'needs_attention', 'failed', 'cancelled'],
  uploading: ['submitting', 'running', 'copying', ...ending],
  submitting: ['running', 'copying', ...ending],
  running: ['copying', ...ending],
  copying: ['completed', ...ending],
  needs_attention: ['uploading', 'running', 'copying', 'cancel_requested', 'failed', 'cancelled'],
  cancel_requested: ['uploading', 'needs_attention', 'failed', 'cancelled'],
  completed: ['needs_attention'],
  failed: ['needs_attention', 'cancelled'],
  cancelled: ['needs_attention'],
} as const satisfies Transitions<JobState>;
export const move = (job: Job, next: JobState) => transition(jobTransitions, job, next);
export const executionId = (job: Job) => job.worker?.execution_id ?? job.id;
export const assignment = (job: Job) => {
  if (!job.worker) throw new SeedError('This job has no worker assignment.');
  return job.worker;
};
export const terminal = ['completed', 'failed', 'cancelled'];
export const unavailable = (worker: ExecutionWorker) =>
  ['released', 'releasing', 'reconnecting', 'starting', 'preparing'].includes(worker.state);
/** Whether `worker` is available, staying, and still assigned job `id`. */
export const holds = (worker: ExecutionWorker | null, id: string): worker is ExecutionWorker =>
  worker != null &&
  !unavailable(worker) &&
  worker.quit_mode !== 'now' &&
  worker.current_job_id === id;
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
  private inFlight = new Map<string, { task: Promise<void>; recovery: boolean }>();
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
        if (!matches(StoredJob, job)) throw new SeedError('A saved job is damaged.');
        return [job];
      } catch {
        // The parse error can quote the saved text, which holds the prompt, so report only the id.
        if (!this.damaged.has(id))
          this.pool.diagnostics?.error('job.damaged', new SeedError('A saved job is damaged.'), {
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
    if (damaged) throw new SeedError('This saved job is damaged and cannot be opened.');
    return job;
  }
  isInFlight(id: string) {
    return this.inFlight.has(id);
  }
  /** The task running for job `id`, and whether it is a requested recovery. */
  task(id: string) {
    return this.inFlight.get(id);
  }
  tasks() {
    return Promise.allSettled([...this.inFlight.values()].map((entry) => entry.task));
  }
  track(id: string, action: () => Promise<void>, recovery = false) {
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
        if (this.inFlight.get(id)?.task === task) this.inFlight.delete(id);
      });
    this.inFlight.set(id, { task, recovery });
    return task;
  }
  save(job: Job) {
    const { job: latest, damaged } = this.lookup(job.id);
    // Only Seed writes jobs, so a damaged record is kept for review, never overwritten.
    if (damaged) throw new SeedError('This saved job is damaged and cannot be changed.');
    this.applyStop(job, latest);
    if (job.metrics && terminal.includes(job.state) && !job.metrics.terminal_at) {
      job.metrics.terminal_at = new Date().toISOString();
      job.metrics.elapsed_to_terminal_seconds =
        (Date.parse(job.metrics.terminal_at) - Date.parse(job.created_at)) / 1000;
    }
    delete job.recovery; // Recovery activity belongs to the current process, never restart intent.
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
  /** A quit worker or a recorded cancellation stops the job, whatever its caller intended. */
  private applyStop(job: Job, latest: Job | null) {
    if (latest?.worker?.quit_now) {
      move(job, 'cancelled');
      if (job.worker) job.worker.quit_now = true;
    }
    if (!this.cancelled(job.id)) return;
    if (['queued', 'blocked'].includes(job.state)) move(job, 'cancelled');
    else if (['uploading', 'submitting', 'running', 'needs_attention'].includes(job.state))
      move(job, 'cancel_requested');
  }
  refreshProgress(job: Job) {
    const previous = job.progress;
    this.updateProgress(job);
    if (JSON.stringify(job.progress) !== JSON.stringify(previous)) this.save(job);
  }
  private updateProgress(job: Job) {
    const shown = jobState(job);
    const worker = job.worker?.id && this.pool.executor(job.worker.id);
    const held = worker && worker.current_job_id === job.id ? worker : undefined;
    if (shown === 'starting' && held && localExecutor(held) && !held.ready) {
      const loras = held.adapters_ready === false;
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
  /** Moves a job and saves it; `error` replaces its error unless omitted, `release` frees its worker. */
  settle(job: Job, state: JobState, error?: string | null, release = false) {
    move(job, state);
    if (error !== undefined) job.error = error;
    this.save(job);
    if (release) this.pool.complete(job.id);
  }
}
