// Job records: their saved form, their states and how they are read and written.
import type Database from 'better-sqlite3';
import { Type, type Static } from 'typebox';
import { Compile } from 'typebox/compile';
import { LoraSelection } from '../../shared/contracts/generation.js';
import { JobRecord, type JobState } from '../../shared/contracts/jobs.js';
import { nextProgress } from '../../shared/generation-progress.js';
import { jobState } from '../../shared/jobs.js';
import { transition, type Transitions } from '../core/states.js';
import { parseJson, type StudioPaths } from '../core/storage.js';
import { Media } from '../library/media.js';
import { PreparedReference } from '../library/prepare.js';
import { Loras } from '../loras/loras.js';
import { cancelIntent } from '../local/worker.js';
import { localExecutor, type ExecutionWorker } from '../pool/executors.js';
import type { WorkerPool } from '../pool/pool.js';

const text = Type.Optional(Type.String()),
  flag = Type.Optional(Type.Boolean());
/** What a worker reports about one attempt: its acceptance and, once done, its outputs. */
const Receipt = Type.Object({
  submission: Type.Optional(
    Type.Object({
      graph_digest: text,
      job_id: text,
      workspace_id: text,
      engine_session_id: text,
    }),
  ),
  manifest: Type.Optional(
    Type.Object({
      state: Type.Enum(['completed', 'failed', 'cancelled']),
      outputs: Type.Array(
        Type.Object({
          id: Type.String(),
          path: Type.String(),
          size: Type.Number(),
          sha256: Type.String(),
          mime_type: Type.String(),
        }),
      ),
      error: Type.Optional(Type.Union([Type.String(), Type.Null()])),
    }),
  ),
  manifest_digest: text,
});
/** The worker assignment saved with a job: its route, graph, submission and receipt. */
const Assignment = Type.Object({
  ...JobRecord.properties.worker.properties,
  execution_id: text,
  local_retry_count: Type.Optional(Type.Number()),
  local_preparation_blocked: flag,
  loras: Type.Array(LoraSelection),
  graph: Type.Optional(Type.Record(Type.String(), Type.Unknown())),
  submission: Type.Optional(
    Type.Object({
      route: Type.String(),
      loras: Type.Array(
        Type.Object({
          filename: Type.String(),
          sha256: Type.String(),
          strength_model: Type.Number(),
        }),
      ),
    }),
  ),
  interruption: Type.Optional(Type.Literal('engine_interrupted')),
  submitted: flag,
  receipt: Type.Optional(Receipt),
  acknowledged: flag,
  quit_now: flag,
});
const StoredJob = Type.Object({
  ...JobRecord.properties,
  worker: Type.Optional(Assignment),
  prepared: Type.Optional(Type.Array(PreparedReference)),
});
export type Job = Static<typeof StoredJob>;
const storedJob = Compile(StoredJob);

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
  if (!job.worker) throw Error('This job has no worker assignment.');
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
const PAGE =
  "SELECT snapshot_json FROM jobs WHERE (? = '' OR (created_at,id) < (SELECT created_at,id FROM jobs WHERE id=?)) ORDER BY created_at DESC,id DESC LIMIT ?";

/** Saved jobs. Only Seed writes them, so one that does not match its schema is damaged. */
export class JobStore {
  readonly media: Media;
  readonly loras: Loras;
  protected readonly db: Database.Database;
  protected readonly paths: StudioPaths;
  readonly pool: WorkerPool;
  constructor(db: Database.Database, paths: StudioPaths, pool: WorkerPool) {
    this.db = db;
    this.paths = paths;
    this.pool = pool;
    this.media = new Media(db, paths);
    this.loras = new Loras(paths);
  }
  protected cancelled(id: string) {
    return cancelIntent(this.db, id);
  }
  private snapshots(sql: string, ...values: unknown[]): Job[] {
    return this.db
      .prepare<unknown[], { snapshot_json: string }>(sql)
      .all(...values)
      .map((row) => {
        const job = parseJson(row.snapshot_json);
        if (!storedJob.Check(job)) throw Error('A saved job is damaged.');
        return job;
      });
  }
  list(limit = 50, cursor = ''): Job[] {
    return this.snapshots(PAGE, cursor, cursor, limit);
  }
  all(): Job[] {
    return this.snapshots('SELECT snapshot_json FROM jobs ORDER BY created_at, submission_index');
  }
  get(id: string): Job | null {
    return this.snapshots('SELECT snapshot_json FROM jobs WHERE id = ?', id)[0] ?? null;
  }
  save(job: Job) {
    const latest = this.get(job.id);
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
  private updateProgress(job: Job) {
    const shown = jobState(job);
    if (shown === 'starting') {
      const assigned = job.worker?.id ? this.pool.executor(job.worker.id) : null;
      const local = assigned && localExecutor(assigned) ? assigned : undefined;
      const loras = local?.state === 'preparing' && Boolean(local.adapter_download);
      const previous = job.progress?.preparing_loras === loras ? job.progress : undefined;
      const next = nextProgress(previous, 'starting', undefined, new Date());
      job.progress = loras ? { ...next, preparing_loras: true } : next;
    } else if (shown === 'saving')
      job.progress = nextProgress(job.progress, 'finishing', undefined, new Date());
    else if (shown !== 'running') delete job.progress;
  }
  /** Moves a job and saves it; `error` replaces its error unless omitted, `release` frees its worker. */
  protected settle(job: Job, state: JobState, error?: string | null, release = false) {
    move(job, state);
    if (error !== undefined) job.error = error;
    this.save(job);
    if (release) this.pool.complete(job.id);
  }
}
