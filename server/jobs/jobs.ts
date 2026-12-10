import { localExecutor, type ExecutionWorker } from '../pool/executors.js';
import { Media, probe } from '../library/media.js';
import { prepareReference, type PreparedReference } from '../library/prepare.js';
import {
  loraRoute,
  executionProfile,
  executionRoute,
  isVideoWorkflow,
  supportsWorkflow,
  QWEN_PROFILE,
  QWEN_SETTINGS,
} from '../../shared/workflows.js';
import { workerClassFor } from '../../shared/pool.js';
import { fileDigest as digest } from '../core/runtime.js';
import { Loras, sourceReady, type LoraSelection } from '../loras/loras.js';
import { WorkerPool } from '../pool/pool.js';
import type { WorkerReceipt } from '../worker/contracts.js';
import { graphFor, type GraphLora } from './graphs.js';
import { cancelIntent } from '../local/worker.js';
import { hardwareProfile } from '../core/hardware.js';
import { resolveDimensions } from '../../shared/resolution.js';
import { nextProgress } from '../../shared/generation-progress.js';
import type { JobState } from '../../shared/contracts/jobs.js';
import { jobState } from '../../shared/jobs.js';
import { transition, type Transitions } from '../core/states.js';
import { WorkerHttpError, TransferIntegrityError, actionableTransfer } from '../worker/transfer.js';
import sharp from 'sharp';
import type Database from 'better-sqlite3';
import { randomUUID } from 'node:crypto';
import { existsSync, statSync, rmSync } from 'node:fs';
import path from 'node:path';
import type { StudioPaths } from '../core/storage.js';
import { imageRequest, seeds } from '../requests/workflows.js';
export type Job = import('../../shared/contracts/jobs.js').JobRecord & {
  worker?: {
    id?: string;
    execution_id?: string;
    local_retry_count?: number;
    local_preparation_blocked?: boolean;
    loras: LoraSelection[];
    graph?: Record<string, unknown>;
    submission?: { route: string; loras: GraphLora[] };
    interruption?: 'engine_interrupted';
    submitted?: boolean;
    receipt?: WorkerReceipt;
    acknowledged?: boolean;
    quit_now?: boolean;
  };
  prepared?: PreparedReference[];
};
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
const move = (job: Job, next: JobState) => transition(jobTransitions, job, next);
const executionId = (job: Job) => job.worker?.execution_id ?? job.id;
const assignment = (job: Job) => {
  if (!job.worker) throw Error('This job has no worker assignment.');
  return job.worker;
};
const terminal = ['completed', 'failed', 'cancelled'];
const unavailable = (worker: ExecutionWorker) =>
  ['released', 'releasing', 'reconnecting', 'starting', 'preparing'].includes(worker.state);
/** Whether `worker` is available, staying, and still assigned job `id`. */
const holds = (worker: ExecutionWorker | null, id: string): worker is ExecutionWorker =>
  worker != null &&
  !unavailable(worker) &&
  worker.quit_mode !== 'now' &&
  worker.current_job_id === id;
/** Newest first, after the job with id `cursor` when it is not empty. */
const PAGE =
  "SELECT snapshot_json FROM jobs WHERE (? = '' OR (created_at,id) < (SELECT created_at,id FROM jobs WHERE id=?)) ORDER BY created_at DESC,id DESC LIMIT ?";
const RETAINED =
  'The output is retained on the worker. Retry saving after checking local storage or reconnecting.';
export class Jobs {
  private chain: Promise<unknown> = Promise.resolve();
  private timer?: ReturnType<typeof setInterval>;
  private stopped = false;
  private inFlight = new Map<string, { task: Promise<void>; recovery: boolean }>();
  public media: Media;
  public loras: Loras;
  private db: Database.Database;
  private cancelled = (id: string) => cancelIntent(this.db, id);
  private paths: StudioPaths;
  readonly pool: WorkerPool;
  constructor(db: Database.Database, paths: StudioPaths, pool: WorkerPool) {
    this.db = db;
    this.paths = paths;
    this.pool = pool;
    this.media = new Media(db, paths);
    this.loras = new Loras(paths);
    pool.bindJobs({
      pending: (w) =>
        this.all().some(
          (j) =>
            j.state === 'queued' &&
            j.request.target !== 'local' &&
            j.worker &&
            workerClassFor(j.request.workflow) === w.worker_class &&
            (supportsWorkflow(w, j.request.workflow) || (!w.ready_at && !w.workflows)) &&
            (!w.finish_before || j.created_at <= w.finish_before) &&
            j.worker.loras.every((l) =>
              (w.adapters_frozen ? w.installed_loras : w.requested_loras).some(
                (i) => i.id === l.id && i.revision === l.revision,
              ),
            ),
        ),
      cancel: (id) => this.quitJobs(id),
      assigned: (id) => ({
        unknown: this.get(id)?.state === 'needs_attention',
        recovering: this.inFlight.get(id)?.recovery ?? false,
      }),
    });
  }
  serialize<T>(fn: () => T | Promise<T>): Promise<T> {
    const next = this.chain.then(fn);
    this.chain = next.catch(() => {});
    return next;
  }
  isInFlight(id: string) {
    return this.inFlight.has(id);
  }
  publicJob(job: Job): Job {
    const pending = this.inFlight.get(job.id)?.recovery ?? false;
    if (!job.worker || (job.state !== 'needs_attention' && !pending)) return job;
    const worker = job.worker.id ? this.pool.executor(job.worker.id) : null;
    const local = worker && localExecutor(worker) && (worker.issue || worker.interrupted);
    let reason: NonNullable<Job['recovery']>['reason'] = 'submission_unknown';
    if (local)
      reason =
        worker.issue?.code === 'local_adapter_failed'
          ? 'local_preparation_failed'
          : worker.issue?.code === 'local_stop_pending'
            ? 'local_stop_pending'
            : worker.interrupted || job.worker.interruption
              ? 'engine_interrupted'
              : 'worker_unavailable';
    else if (this.cancelled(job.id) || job.worker.quit_now) reason = 'cancelled';
    else if (!holds(worker, job.id) || !this.pool.executionDriver(worker).probe)
      reason = 'worker_unavailable';
    else if (job.worker.interruption) reason = 'engine_interrupted';
    else if (!job.worker.graph || !job.worker.submission) reason = 'submission_unavailable';
    const action = local
      ? !pending && reason === 'engine_interrupted' && this.localRetryWorker(job.id)
        ? ('retry_local' as const)
        : undefined
      : reason === 'submission_unknown' && !pending
        ? ('retry' as const)
        : undefined;
    return {
      ...job,
      recovery: { pending, reason, worker_id: job.worker.id, ...(action ? { action } : {}) },
    };
  }
  recover(id: string): Job {
    const job = this.get(id);
    if (!job) throw Error('Job not found.');
    const previous = this.inFlight.get(id);
    if (previous?.recovery || [...terminal, 'running', 'copying'].includes(job.state))
      return this.publicJob(job);
    const action = this.publicJob(job).recovery?.action;
    if (this.stopped || !action)
      throw Error('This request cannot be retried safely. View its worker for recovery options.');
    void this.track(
      id,
      async () => {
        await previous?.task;
        try {
          if (action === 'retry_local') await this.retryLocal(id);
          else await this.recoverOriginal(id);
        } catch (error) {
          this.recoveryEvent(id, 'failed', error);
          const current =
            action === 'retry_local' ? this.localRetryWorker(id) : this.recoveryWorker(id);
          if (current?.job.worker?.receipt?.manifest?.state === 'completed') {
            current.job.recovery_blocked = actionableTransfer(error);
            current.job.error = RETAINED;
            this.save(current.job);
          } else if (current) {
            current.job.error =
              action === 'retry_local'
                ? 'Local retry could not proceed. The prior attempt and any output files are preserved; check the worker before retrying.'
                : 'The worker could not confirm recovery. The original request is still reserved; check its worker before trying again.';
            this.settle(current.job, 'needs_attention');
          }
        } finally {
          // A fast check can finish between polls; timestamp also retires client pending state.
          const current = this.get(id);
          if (current) this.save(current);
        }
      },
      true,
    );
    return this.publicJob(job);
  }
  private localRetryWorker(id: string) {
    const job = this.get(id),
      local = this.pool.local,
      worker = local?.get();
    if (this.stopped || !job?.worker || job.state !== 'needs_attention' || !worker) return null;
    // Only an interrupted, otherwise healthy This PC still holding this attempt can replay it.
    if (worker.current_job_id !== id || worker.attempt_id !== job.worker.execution_id) return null;
    if (!worker.interrupted || worker.issue || worker.paused || !worker.enabled) return null;
    if (!local?.runtime.recovering || this.cancelled(id) || job.worker.quit_now) return null;
    return { job, worker };
  }
  private async retryLocal(id: string) {
    let current = this.localRetryWorker(id);
    if (!current) return;
    const attempt = executionId(current.job);
    const receipt = await this.pool.executionDriver(current.worker).receipt(attempt);
    current = this.localRetryWorker(id);
    if (!current || executionId(current.job) !== attempt) return;
    if (receipt?.manifest && receipt.manifest.state !== 'cancelled')
      return await this.advance(current.job, current.worker, receipt);
    const { job, worker } = current;
    this.pool.local!.replay(id, (next) => {
      job.worker = {
        id: worker.id,
        loras: assignment(job).loras,
        executor: 'local',
        profile: worker.profile,
        runtime_revision: worker.runtime_revision,
        execution_id: next,
        local_retry_count: (assignment(job).local_retry_count ?? 0) + 1,
      };
      job.submission_pending = false;
      this.settle(job, 'uploading', null);
    });
    this.recoveryEvent(id, 'local_retry_requested');
  }
  private recoveryWorker(id: string) {
    const job = this.get(id),
      worker = job?.worker?.id ? this.pool.executor(job.worker.id) : null;
    if (this.stopped || !job?.worker || !holds(worker, id) || this.cancelled(id)) return null;
    if (terminal.includes(job.state) || job.worker.quit_now) return null;
    if (localExecutor(worker) && (worker.issue || worker.interrupted)) return null;
    return { job, worker };
  }
  private recoveryEvent(id: string, outcome: string, error?: unknown) {
    const failure =
      error instanceof WorkerHttpError
        ? { failure: 'http', status: error.status }
        : { failure: error instanceof TransferIntegrityError ? 'integrity' : 'transport' };
    this.pool.diagnostics?.event({
      category: 'job',
      operation: 'recovery',
      worker_id: this.get(id)?.worker?.id,
      level: error ? 'warn' : 'info',
      data: { job_id: id, outcome, ...(error ? failure : {}) },
    });
  }
  private async recoverOriginal(id: string) {
    let current = this.recoveryWorker(id);
    if (!current || current.job.state !== 'needs_attention') return;
    const driver = this.pool.executionDriver(current.worker);
    this.recoveryEvent(id, 'checking');
    const probe = await driver.probe!();
    current = this.recoveryWorker(id);
    if (!current) return;
    const receipt = await driver.receipt(executionId(current.job));
    current = this.recoveryWorker(id);
    if (!current) return;
    if (receipt) {
      this.recoveryEvent(id, 'receipt_found');
      return await this.advance(current.job, current.worker, receipt, probe.session_id);
    }
    if (probe.state !== 'ready' || probe.active_job_id || !probe.session_id) {
      current.job.error =
        'The worker is not idle and ready. The original request is still reserved; view its worker before retrying.';
      this.save(current.job);
      return this.recoveryEvent(id, 'worker_not_ready');
    }
    const body = this.submission(current.job);
    current.job.submission_pending = true;
    this.save(current.job);
    current = this.recoveryWorker(id);
    if (!current) return;
    this.recoveryEvent(id, 'replaying_original');
    const workerId = current.worker.id;
    await this.pool
      .executionDriver({ ...current.worker, session_id: probe.session_id })
      .submit(body, {
        beforePost: () => {
          if (this.recoveryWorker(id)?.worker.id !== workerId)
            throw Error('Recovery was stopped before submission.');
        },
      });
    current = this.recoveryWorker(id);
    if (!current) return;
    assignment(current.job).submitted = true;
    current.job.submission_pending = false;
    current.job.error = null;
    this.save(current.job);
    await this.advance(current.job, current.worker);
  }
  private submission(job: Job) {
    if (!job.worker?.graph || !job.worker.submission)
      throw Error('The original submission is unavailable.');
    return { prompt_id: executionId(job), prompt: job.worker.graph, ...job.worker.submission };
  }
  usesAsset(id: string) {
    return this.all().some(
      (job) =>
        (!terminal.includes(job.state) || this.isInFlight(job.id)) &&
        [...(job.request.references ?? []), ...(job.prepared ?? [])].some(
          (ref) => ref.asset_id === id,
        ),
    );
  }
  start() {
    this.timer = setInterval(() => void this.tick(), 1500);
    void this.tick();
  }
  async close() {
    this.stopped = true;
    clearInterval(this.timer);
    await this.chain;
    await Promise.allSettled([...this.inFlight.values()].map((entry) => entry.task));
  }
  retrySave(id: string) {
    const job = this.get(id);
    if (!job?.recovery_blocked || !job.worker?.receipt)
      throw Error('This output does not need saving again.');
    job.recovery_blocked = false;
    job.error = null;
    this.save(job);
    return job;
  }
  continueRequest(id: string) {
    const job = this.get(id);
    if (!job || job.state !== 'blocked') throw Error('This request is not waiting for action.');
    const batch = () => this.all().filter((j) => j.submission_id === job.submission_id);
    for (const item of batch()) if (item.state === 'blocked') this.settle(item, 'queued', null);
    return { jobs: batch() };
  }
  private snapshots(sql: string, ...values: unknown[]): Job[] {
    const rows = this.db.prepare(sql).all(...values) as { snapshot_json: string }[];
    return rows.map((r) => JSON.parse(r.snapshot_json) as Job);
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
    if (latest?.worker?.quit_now) {
      move(job, 'cancelled');
      if (job.worker) job.worker.quit_now = true;
    }
    if (this.cancelled(job.id)) {
      if (['queued', 'blocked'].includes(job.state)) move(job, 'cancelled');
      else if (['uploading', 'submitting', 'running', 'needs_attention'].includes(job.state))
        move(job, 'cancel_requested');
    }
    if (job.metrics && terminal.includes(job.state) && !job.metrics.terminal_at) {
      job.metrics.terminal_at = new Date().toISOString();
      job.metrics.elapsed_to_terminal_seconds =
        (Date.parse(job.metrics.terminal_at) - Date.parse(job.created_at)) / 1000;
    }
    delete job.recovery; // Recovery activity belongs to the current process, never restart intent.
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
    job.updated_at = new Date(
      Math.max(Date.now(), Date.parse(latest?.updated_at ?? '') + 1 || 0),
    ).toISOString();
    const { id: job_id, state, error, metrics, outputs } = job;
    if (latest?.state !== state || latest?.error !== error)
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
  /** Moves a job and saves it; `error` replaces its error unless omitted, `release` frees its worker. */
  private settle(job: Job, state: JobState, error?: string | null, release = false) {
    move(job, state);
    if (error !== undefined) job.error = error;
    this.save(job);
    if (release) this.pool.complete(job.id);
  }
  async submit(raw: unknown, key: string) {
    return this.db.transaction((await this.prepareSubmission(raw, key)).commit)();
  }
  async prepareSubmission(raw: unknown, key: string, source?: Job['source']) {
    const request = imageRequest(raw);
    if (!/^[\w-]{16,128}$/.test(key)) throw new Error('A submission key is required.');
    const body = JSON.stringify(request);
    const previous = this.db
      .prepare('SELECT id,body_json FROM submissions WHERE idempotency_key=?')
      .get(key) as { id: string; body_json: string } | undefined;
    if (previous) {
      if (previous.body_json !== body)
        throw new Error('This submission key belongs to different settings.');
      const jobs = () => this.all().filter((j) => j.submission_id === previous.id);
      return { commit: () => ({ submission_id: previous.id, jobs: jobs() }) };
    }
    const selected =
      request.workflow === 'image-to-image'
        ? []
        : this.loras.resolve(request.loras, loraRoute(request), request.mode);
    if (selected.some((l) => !sourceReady(l.source)))
      throw Error('Reimport this LoRA in Admin so new workers can download its pinned source.');
    const prepared: PreparedReference[] = [];
    for (const ref of request.references ?? []) {
      const asset = this.media.get(ref.asset_id);
      if (!asset || (request.mode === 'sfw' && asset.metadata.mode === 'nsfw'))
        throw Error('This input is unavailable. Choose another image.');
      const { aspect, duration_seconds, size } = request.output;
      prepared.push(await prepareReference(this.media, ref, aspect, duration_seconds!, size));
    }
    const dimensions =
      request.workflow === 'image-to-image'
        ? { width: prepared[0]!.width!, height: prepared[0]!.height! }
        : resolveDimensions(request.workflow, request.output.size, request.output.aspect);
    const submission_id = randomUUID(),
      now = new Date().toISOString(),
      count = (kind: string) => prepared.filter((r) => r.kind === kind).length;
    const jobs = seeds(request).map((seed, index): Job => ({
      source,
      input_snapshot: (request.references ?? []).map(({ asset_id: id }) => {
        const { name, kind, metadata } = this.media.get(id)!;
        const note = this.db.prepare('SELECT note FROM asset_notes WHERE id=?').get(id) as
          { note: string } | undefined;
        return { id, name, kind, note: note?.note ?? '', metadata };
      }),
      metrics: {
        inputs: {
          total: prepared.length,
          image: count('image'),
          video: count('video'),
          audio: count('audio'),
          video_soundtracks: prepared.filter((r) => r.audio_file).length,
          prepared_bytes: prepared.reduce(
            (n, r) => n + statSync(r.file).size + (r.audio_file ? statSync(r.audio_file).size : 0),
            0,
          ),
        },
      },
      id: randomUUID(),
      state: 'queued',
      submission_id,
      submission_index: index,
      request,
      output_dimensions: dimensions,
      seed,
      worker: { loras: selected.map(({ id, revision, scale }) => ({ id, revision, scale })) },
      ...(prepared.length ? { prepared } : {}),
      outputs: [],
      error: null,
      created_at: now,
      updated_at: now,
    }));
    return {
      commit: () => {
        this.db.prepare('INSERT INTO submissions VALUES (?,?,?)').run(submission_id, key, body);
        const insert = this.db.prepare(
          'INSERT INTO jobs(id,workflow,state,snapshot_json,created_at,updated_at,submission_id,submission_index) VALUES (?,?,?,?,?,?,?,?)',
        );
        for (const job of jobs)
          insert.run(
            job.id,
            request.workflow,
            job.state,
            JSON.stringify(job),
            now,
            now,
            submission_id,
            job.submission_index,
          );
        return { submission_id, jobs };
      },
    };
  }
  stopJobs(ids: string[]) {
    this.db.transaction(() => {
      for (const id of ids) {
        const job = this.get(id);
        if (!job || terminal.includes(job.state)) continue;
        this.db.prepare('INSERT OR IGNORE INTO job_cancel_intents VALUES (?)').run(id);
        move(job, ['queued', 'blocked'].includes(job.state) ? 'cancelled' : 'cancel_requested');
        job.recovery_blocked = false;
        this.save(job);
      }
    })();
  }
  async cancel(id: string) {
    if (!this.get(id)) throw Error('Job not found.');
    this.stopJobs([id]);
    void this.tick();
    return this.get(id)!;
  }
  private quitJobs(workerId?: string) {
    // Quitting one worker stops its jobs; quitting every rental stops each job not on This PC.
    const local = this.pool.local?.get()?.id;
    const quits = (j: Job) =>
      workerId
        ? j.worker?.id === workerId
        : j.request.target !== 'local' && (!j.worker?.id || local !== j.worker.id);
    for (const job of this.all().filter((j) => !terminal.includes(j.state) && quits(j))) {
      if (job.worker) job.worker.quit_now = true;
      job.error = 'Cancelled when the worker was terminated. Unsaved output may be unavailable.';
      this.settle(job, 'cancelled', undefined, true);
    }
  }
  async tick() {
    if (!this.stopped) await this.reconcile(true);
  }
  async reconcile(background = false) {
    for (const job of this.all()) {
      if (!job.worker || this.inFlight.has(job.id) || job.recovery_blocked || job.worker.quit_now)
        continue;
      if (terminal.includes(job.state) && (!job.worker.receipt || job.worker.acknowledged))
        continue;
      if (job.state === 'queued') {
        const w =
          this.pool.assignedExecutor(job.id) ??
          this.pool.claimExecutor(job.id, job.request, job.worker.loras, job.created_at);
        if (!w) {
          const local = this.pool.local,
            localWorker = local?.get();
          const localSupported =
            job.request.target !== 'cloud' && localWorker?.enabled && local?.supports(job.request);
          job.waiting_reason = localSupported
            ? localWorker.issue
              ? 'This PC needs attention. Open Workers to review its status.'
              : localWorker.paused
                ? 'Resume This PC in Workers to run this request.'
                : job.worker.loras.length
                  ? 'Waiting for This PC to finish its current output. Missing LoRAs download automatically when this request starts.'
                  : 'Waiting for This PC to finish its current output.'
            : job.request.target === 'local'
              ? !localWorker?.enabled
                ? 'Enable and set up This PC in Workers to run this request locally.'
                : 'These settings are unavailable on This PC. Check the workflow, output settings, and selected LoRA sources in Admin.'
              : job.worker.loras.length
                ? 'Waiting for a ready worker with the selected LoRAs. Start a new worker to include recently added adapters.'
                : job.request.workflow === 'image-to-image'
                  ? 'Waiting for an Image worker with image editing support. Start a new Image worker if your current worker uses an older image.'
                  : `Waiting for a ready ${workerClassFor(job.request.workflow)} worker.`;
          this.save(job);
          continue;
        }
        job.worker.id = w.id;
        job.worker.executor = localExecutor(w) ? 'local' : 'cloud';
        job.worker.profile = executionProfile(job.request);
        if (localExecutor(w)) job.worker.runtime_revision = w.runtime_revision;
        if (localExecutor(w)) job.worker.execution_id = w.attempt_id;
        delete job.waiting_reason;
        this.settle(job, 'uploading');
      }
      const worker = job.worker.id ? this.pool.executor(job.worker.id) : null;
      if (!worker) {
        job.error =
          'The assigned worker record is missing. This request will not be submitted again automatically.';
        this.settle(job, 'needs_attention');
        continue;
      }
      const unsent = !job.worker.submitted && !job.submission_pending;
      if (localExecutor(worker) && this.cancelled(job.id) && unsent && !worker.interrupted) {
        const task = this.track(job.id, async () => {
          await this.pool.local!.cancelPreparation(job.id);
          this.settle(job, 'cancelled', null, true);
        });
        if (!background) await task;
        continue;
      }
      if (localExecutor(worker) && worker.issue) {
        if (worker.issue.code === 'local_adapter_failed' && unsent)
          job.worker.local_preparation_blocked = true;
        this.settle(job, 'needs_attention', worker.issue.message);
        continue;
      }
      if (localExecutor(worker) && job.worker.local_preparation_blocked && unsent) {
        delete job.worker.local_preparation_blocked;
        this.settle(job, 'uploading', null);
      }
      if (worker.state === 'released') {
        if (terminal.includes(job.state)) this.pool.complete(job.id);
        else {
          job.error =
            'The worker rental ended before this output was saved. Submit a new request to try again.';
          this.settle(job, 'failed', undefined, true);
        }
        continue;
      }
      if (unavailable(worker)) continue;
      const task = this.track(job.id, async () => {
        try {
          if (localExecutor(worker) && worker.interrupted) {
            const record = await this.pool.executionDriver(worker).receipt(executionId(job));
            if (record?.manifest) return await this.advance(job, worker, record);
            if (this.cancelled(job.id) || worker.quit_mode === 'now')
              return this.settle(job, 'cancelled', null, true);
            job.error =
              'The local engine was interrupted. Saved output recovery was checked. Retry on This PC when you are ready; generation will not restart automatically.';
            return this.settle(job, 'needs_attention');
          }
          if (job.state === 'uploading' && !assignment(job).submitted && !job.submission_pending)
            await this.dispatch(job, worker);
          else await this.advance(job, worker);
        } catch (error) {
          const context = { worker_id: worker.id, job_id: job.id };
          this.pool.diagnostics?.error('job.execute', error, context);
          if (this.stopped) return;
          if (job.worker?.receipt?.manifest && this.finishCancellation(job)) return;
          if (job.worker?.receipt?.manifest?.state === 'completed') {
            job.recovery_blocked = actionableTransfer(error);
            job.error = RETAINED;
          } else if (localExecutor(worker) && worker.interrupted) {
            move(job, 'needs_attention');
            job.error = error instanceof Error ? error.message : 'Local recovery needs attention.';
          } else if (job.submission_pending) {
            move(job, 'needs_attention');
            job.error =
              'The worker has not confirmed this submission. Seed will check its receipt without generating it twice.';
          } else {
            job.error = localExecutor(worker)
              ? 'Cannot reach This PC. Check its worker card for recovery options.'
              : 'Cannot reach the assigned worker. Reconnect it or quit the rental; no replacement worker will be rented automatically.';
          }
          this.save(job);
        }
      });
      if (!background) await task;
    }
    if (!background)
      await Promise.allSettled([...this.inFlight.values()].map((entry) => entry.task));
  }
  private track(id: string, action: () => Promise<void>, recovery = false) {
    // Reserve before action's first await; an older task cannot delete its successor.
    const task = Promise.resolve()
      .then(action)
      .catch((error) => {
        this.pool.diagnostics?.error('job.background', error, {
          worker_id: this.get(id)?.worker?.id,
        });
      })
      .finally(() => {
        if (this.inFlight.get(id)?.task === task) this.inFlight.delete(id);
      });
    this.inFlight.set(id, { task, recovery });
    return task;
  }
  private async dispatch(job: Job, w: ExecutionWorker) {
    const driver = this.pool.executionDriver(w),
      attempt = executionId(job);
    if (this.cancelled(job.id)) return this.settle(job, 'cancelled', undefined, true);
    for (const ref of job.prepared ?? []) {
      await driver.upload(attempt, ref.file, ref.filename);
      if (ref.audio_file) await driver.upload(attempt, ref.audio_file, ref.audio_filename!);
    }
    if (this.stopped || this.get(job.id)?.worker?.quit_now) return;
    if (this.cancelled(job.id)) return this.settle(job, 'cancelled', undefined, true);
    const loras = assignment(job).loras.map((l) => {
      const installed = w.installed_loras.find(
        (i) => i.id === l.id && i.revision === l.revision && i.route === loraRoute(job.request),
      );
      if (!installed) throw Error('The assigned worker is missing a selected adapter.');
      return { filename: installed.filename, sha256: installed.sha256, strength_model: l.scale };
    });
    const hardware = hardwareProfile(w.gpu);
    assignment(job).graph = graphFor(job.request, attempt, job.seed, loras, job.prepared, hardware);
    assignment(job).submission = { route: executionRoute(job.request), loras };
    job.submission_pending = true;
    if (job.metrics) job.metrics.submitted_at = new Date().toISOString();
    this.settle(job, 'submitting');
    try {
      await driver.submit(this.submission(job));
    } catch (error) {
      // A rejection is safe only after the durable receipt lookup confirms absence.
      if (
        error instanceof WorkerHttpError &&
        [400, 401, 403, 409, 422].includes(error.status) &&
        !(await driver.receipt(attempt))
      ) {
        job.submission_pending = false;
        job.error =
          'The worker rejected these settings before generation. Review the request and worker version.';
        return this.settle(job, 'failed', undefined, true);
      }
      throw error;
    }
    assignment(job).submitted = true;
    job.submission_pending = false;
    this.settle(job, 'running');
    await this.advance(job, w);
  }
  private async advance(
    job: Job,
    w: ExecutionWorker,
    found?: WorkerReceipt,
    engineSession?: string | null,
  ) {
    const driver = this.pool.executionDriver(w),
      attempt = executionId(job);
    if (job.worker?.quit_now || this.get(job.id)?.worker?.quit_now) return;
    if (this.cancelled(job.id) && !terminal.includes(job.state)) await driver.cancel(attempt);
    const record = found ?? assignment(job).receipt ?? (await driver.receipt(attempt));
    if (!record) {
      job.error =
        'The worker has no receipt for this request. Retry checks the worker and safely resubmits the original request if needed.';
      return this.settle(job, 'needs_attention');
    }
    assignment(job).submitted = true;
    job.submission_pending = false;
    if (!record.manifest) {
      // A recorded acceptance from a dead engine is not an executing request.
      // Never infer a crash merely from an idle observation of the same engine.
      const accepted = record.submission?.engine_session_id;
      if (accepted && driver.probe && engineSession === undefined)
        engineSession = (await driver.probe()).session_id;
      if (accepted && engineSession === null && !assignment(job).interruption) {
        job.error =
          'The worker has a receipt, but its engine is not ready. View the worker while Seed continues checking for a result.';
        return this.settle(job, 'needs_attention');
      }
      if (
        assignment(job).interruption ||
        (engineSession && accepted && engineSession !== accepted)
      ) {
        assignment(job).interruption = 'engine_interrupted';
        job.error =
          'The worker restarted after accepting this request, before saving a result. Automatic replay is unsafe; view the worker to reconnect or quit.';
        return this.settle(job, 'needs_attention');
      }
      move(job, this.cancelled(job.id) ? 'cancel_requested' : 'running');
      const phase = w.current_phase?.phase ?? 'loading';
      if (job.state === 'running')
        job.progress = nextProgress(job.progress, phase, w.current_phase?.percent, new Date());
      job.error = null;
      return this.save(job);
    }
    if (
      localExecutor(w) &&
      record.manifest.state === 'cancelled' &&
      !this.cancelled(job.id) &&
      w.quit_mode !== 'now'
    ) {
      assignment(job).interruption = 'engine_interrupted';
      job.error =
        'The local engine stopped without a cancellation request. The prior attempt and any output files are preserved. Retry on This PC after recovery.';
      return this.settle(job, 'needs_attention'); // No acknowledgement: preserve the old attempt for explicit recovery.
    }
    delete assignment(job).interruption;
    assignment(job).receipt = record;
    if (this.finishCancellation(job)) {
      // The remote terminal receipt still needs acknowledgement below. Do not
      // publish an output after the app has accepted cancellation.
    } else if (record.manifest.state === 'completed') {
      if (!job.outputs.length) await this.retrieve(job, w, record);
    } else {
      const failed = record.manifest.state === 'failed';
      move(job, record.manifest.state);
      if (failed)
        this.pool.diagnostics?.event({
          category: 'worker',
          operation: 'generation.failed',
          worker_id: w.id,
          level: 'error',
          data: { job_id: job.id, error: record.manifest.error },
        });
      job.error = failed
        ? 'The worker could not generate this output. Review the request or reconnect the worker.'
        : null;
      this.save(job);
    }
    if (this.get(job.id)?.worker?.quit_now) return;
    this.finishCancellation(job);
    await driver.acknowledge(attempt, record.manifest_digest!);
    assignment(job).acknowledged = true;
    this.save(job);
    this.pool.complete(job.id);
  }
  private outputFile(job: Job) {
    const extension = isVideoWorkflow(job.request.workflow) ? '.mp4' : '.png';
    return path.join(this.paths.data, 'media/outputs', job.id + '-0' + extension);
  }
  private finishCancellation(job: Job) {
    if (!this.cancelled(job.id) || job.outputs.length) return false;
    move(job, 'cancelled');
    job.error = null;
    job.recovery_blocked = false;
    const file = this.outputFile(job);
    for (const target of [file, file + '.part']) {
      try {
        rmSync(target, { force: true });
      } catch (error) {
        const context = { job_id: job.id, worker_id: job.worker?.id };
        this.pool.diagnostics?.error('job.cancel_cleanup', error, context);
      }
    }
    this.save(job);
    return true;
  }
  private async retrieve(job: Job, w: ExecutionWorker, record: WorkerReceipt) {
    const image = !isVideoWorkflow(job.request.workflow),
      outputs = record.manifest!.outputs,
      output = outputs[0]!;
    if (
      outputs.length !== 1 ||
      output.id !== '0' ||
      output.mime_type !== (image ? 'image/png' : 'video/mp4') ||
      !record.manifest_digest
    )
      throw new TransferIntegrityError('Unexpected worker output.');
    const id = job.id + '-0',
      file = this.outputFile(job);
    this.settle(job, 'copying');
    this.pool.saving(job.id);
    const intact = async () =>
      statSync(file).size === output.size && (await digest(file)) === output.sha256;
    if (!existsSync(file) || !(await intact()))
      await this.pool.executionDriver(w).download(executionId(job), output, file);
    if (this.finishCancellation(job)) return;
    if (!(await intact())) throw new TransferIntegrityError('Saved output checksum failed.');
    let metadata: Record<string, unknown>;
    if (image) {
      const m = await sharp(file).metadata();
      if (!m.width || !m.height || m.format !== 'png')
        throw new TransferIntegrityError('Invalid image output.');
      await sharp(file).stats();
      metadata = { width: m.width, height: m.height };
    } else {
      const m = await probe(file);
      if (!m.has_video || !m.duration) throw new TransferIntegrityError('Invalid video output.');
      metadata = m;
    }
    if (this.get(job.id)?.worker?.quit_now || this.finishCancellation(job)) return;
    Object.assign(metadata, {
      ...(job.request.workflow === 'image-to-image'
        ? {
            runtime_profile: QWEN_PROFILE,
            runtime_settings: QWEN_SETTINGS,
            source_asset_id: job.request.references?.find((r) => r.role === 'source')?.asset_id,
            input_asset_ids: job.request.references?.map((r) => r.asset_id),
            resolved_width: job.prepared?.[0]?.width,
            resolved_height: job.prepared?.[0]?.height,
          }
        : {}),
      job_id: job.id,
      mode: job.request.mode,
      mime_type: output.mime_type,
      size: output.size,
      sha256: output.sha256,
      worker_id: w.id,
      executor: localExecutor(w) ? 'local' : 'cloud',
      execution_profile: executionProfile(job.request),
      runtime_revision: localExecutor(w) ? w.runtime_revision : undefined,
      execution_id: executionId(job),
    });
    this.db.transaction(() => {
      const kind = image ? 'image' : 'video',
        relative = path.relative(this.paths.data, file).split(path.sep).join('/');
      this.db
        .prepare('INSERT OR IGNORE INTO assets VALUES (?,?,?,?,?,?)')
        .run(id, kind, 'Generated ' + kind, relative, JSON.stringify(metadata), job.created_at);
      const { note } = job.request;
      if (note) this.db.prepare('INSERT OR IGNORE INTO asset_notes VALUES (?,?,0)').run(id, note);
      job.outputs = [id];
      job.recovery_blocked = false;
      if (job.metrics) {
        job.metrics.saved_at = new Date().toISOString();
        job.metrics.elapsed_to_saved_seconds = (Date.now() - Date.parse(job.created_at)) / 1000;
      }
      this.settle(job, 'completed', null);
    })();
    try {
      this.loras.markVerified(assignment(job).loras, job.id, 'worker:' + w.worker_class);
    } catch {
      /* LoRA verification bookkeeping cannot invalidate a saved result. */
    }
  }
}
