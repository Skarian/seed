import { randomUUID } from 'node:crypto';
import { statSync } from 'node:fs';
import { localExecutor, type ExecutionWorker } from '../pool/executors.js';
import type { WorkerPool } from '../pool/pool.js';
import { prepareReference, type PreparedReference } from '../library/prepare.js';
import { executionProfile, loraRoute, supportsWorkflow } from '../../shared/workflows.js';
import { workerClassFor } from '../../shared/pool.js';
import { sourceReady } from '../loras/loras.js';
import { resolveDimensions } from '../../shared/resolution.js';
import type { GenerationRequest } from '../../shared/contracts/generation.js';
import { actionableTransfer } from '../worker/transfer.js';
import type Database from 'better-sqlite3';
import type { StudioPaths } from '../core/storage.js';
import { imageRequest, seeds } from '../requests/workflows.js';
import { JobRecovery, RETAINED } from './recovery.js';
import { assignment, executionId, move, terminal, unavailable, type Job } from './store.js';
export { jobTransitions, type Job } from './store.js';

/** The job queue: submissions, scheduling onto workers, cancellation and recovery. */
export class Jobs extends JobRecovery {
  private chain: Promise<unknown> = Promise.resolve();
  private timer?: ReturnType<typeof setInterval>;
  constructor(db: Database.Database, paths: StudioPaths, pool: WorkerPool) {
    super(db, paths, pool);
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
  async submit(raw: unknown, key: string) {
    return this.db.transaction((await this.prepareSubmission(raw, key)).commit)();
  }
  async prepareSubmission(raw: unknown, key: string, source?: Job['source']) {
    const request = imageRequest(raw);
    if (!/^[\w-]{16,128}$/.test(key)) throw new Error('A submission key is required.');
    const body = JSON.stringify(request);
    const previous = this.db
      .prepare<[string], { id: string; body_json: string }>(
        'SELECT id,body_json FROM submissions WHERE idempotency_key=?',
      )
      .get(key);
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
    const { prepared, inputs } = await this.prepareInputs(request);
    const submission_id = randomUUID(),
      now = new Date().toISOString();
    const jobs = seeds(request).map((seed, index): Job => ({
      source,
      input_snapshot: inputs,
      metrics: { inputs: inputMetrics(prepared) },
      id: randomUUID(),
      state: 'queued',
      submission_id,
      submission_index: index,
      request,
      output_dimensions: outputDimensions(request, prepared),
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
  /** Prepares each input file, and records what the user chose for the job's history. */
  private async prepareInputs(request: GenerationRequest) {
    const prepared: PreparedReference[] = [],
      inputs: NonNullable<Job['input_snapshot']> = [];
    const { aspect, duration_seconds, size } = request.output;
    for (const ref of request.references ?? []) {
      const asset = this.media.get(ref.asset_id);
      if (!asset || (request.mode === 'sfw' && asset.metadata.mode === 'nsfw'))
        throw Error('This input is unavailable. Choose another image.');
      prepared.push(await prepareReference(this.media, ref, aspect, duration_seconds, size));
      const note = this.db
        .prepare<[string], { note: string }>('SELECT note FROM asset_notes WHERE id=?')
        .get(ref.asset_id);
      // Preparing may probe the file, so its details are read again afterwards.
      const { name, kind, metadata } = this.media.get(ref.asset_id) ?? asset;
      inputs.push({ id: ref.asset_id, name, kind, note: note?.note ?? '', metadata });
    }
    return { prepared, inputs };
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
  cancel(id: string) {
    if (!this.get(id)) throw Error('Job not found.');
    this.stopJobs([id]);
    void this.tick();
    const job = this.get(id);
    if (!job) throw Error('Job not found.');
    return job;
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
      this.step(job);
      const task = this.inFlight.get(job.id)?.task;
      if (task && !background) await task;
    }
    if (!background)
      await Promise.allSettled([...this.inFlight.values()].map((entry) => entry.task));
  }
  /** Moves one job forward. Work that waits on its worker starts as a tracked task. */
  private step(job: Job) {
    const assigned = assignment(job);
    if (job.state === 'queued' && !this.assign(job)) return;
    const worker = assigned.id ? this.pool.executor(assigned.id) : null;
    if (!worker) {
      job.error =
        'The assigned worker record is missing. This request will not be submitted again automatically.';
      this.settle(job, 'needs_attention');
      return;
    }
    const unsent = !assigned.submitted && !job.submission_pending,
      local = this.pool.local;
    if (localExecutor(worker)) {
      if (local && this.cancelled(job.id) && unsent && !worker.interrupted) {
        void this.track(job.id, async () => {
          await local.cancelPreparation(job.id);
          this.settle(job, 'cancelled', null, true);
        });
        return;
      }
      if (worker.issue) {
        if (worker.issue.code === 'local_adapter_failed' && unsent)
          assigned.local_preparation_blocked = true;
        this.settle(job, 'needs_attention', worker.issue.message);
        return;
      }
      if (assigned.local_preparation_blocked && unsent) {
        delete assigned.local_preparation_blocked;
        this.settle(job, 'uploading', null);
      }
    }
    if (worker.state === 'released') {
      if (terminal.includes(job.state)) this.pool.complete(job.id);
      else {
        job.error =
          'The worker rental ended before this output was saved. Submit a new request to try again.';
        this.settle(job, 'failed', undefined, true);
      }
      return;
    }
    if (!unavailable(worker)) void this.track(job.id, () => this.execute(job, worker));
  }
  /** Claims a worker for a queued job, or records why it is still waiting. */
  private assign(job: Job) {
    const assigned = assignment(job),
      w =
        this.pool.assignedExecutor(job.id) ??
        this.pool.claimExecutor(job.id, job.request, assigned.loras, job.created_at);
    if (!w) {
      job.waiting_reason = this.waitingReason(job);
      this.save(job);
      return false;
    }
    assigned.id = w.id;
    assigned.executor = localExecutor(w) ? 'local' : 'cloud';
    assigned.profile = executionProfile(job.request);
    if (localExecutor(w)) {
      assigned.runtime_revision = w.runtime_revision;
      assigned.execution_id = w.attempt_id;
    }
    delete job.waiting_reason;
    this.settle(job, 'uploading');
    return true;
  }
  private waitingReason(job: Job) {
    const local = this.pool.local,
      localWorker = local?.get(),
      loras = assignment(job).loras.length,
      { target, workflow } = job.request;
    if (target !== 'cloud' && localWorker?.enabled && local?.supports(job.request)) {
      if (localWorker.issue) return 'This PC needs attention. Open Workers to review its status.';
      if (localWorker.paused) return 'Resume This PC in Workers to run this request.';
      return loras
        ? 'Waiting for This PC to finish its current output. Missing LoRAs download automatically when this request starts.'
        : 'Waiting for This PC to finish its current output.';
    }
    if (target === 'local')
      return localWorker?.enabled
        ? 'These settings are unavailable on This PC. Check the workflow, output settings, and selected LoRA sources in Admin.'
        : 'Enable and set up This PC in Workers to run this request locally.';
    if (loras)
      return 'Waiting for a ready worker with the selected LoRAs. Start a new worker to include recently added adapters.';
    return workflow === 'image-to-image'
      ? 'Waiting for an Image worker with image editing support. Start a new Image worker if your current worker uses an older image.'
      : `Waiting for a ready ${workerClassFor(workflow)} worker.`;
  }
  private async execute(job: Job, worker: ExecutionWorker) {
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
      this.executionFailed(job, worker, error);
    }
  }
  private executionFailed(job: Job, worker: ExecutionWorker, error: unknown) {
    this.pool.diagnostics?.error('job.execute', error, { worker_id: worker.id, job_id: job.id });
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
}

function inputMetrics(prepared: PreparedReference[]) {
  const count = (kind: string) => prepared.filter((r) => r.kind === kind).length;
  return {
    total: prepared.length,
    image: count('image'),
    video: count('video'),
    audio: count('audio'),
    video_soundtracks: prepared.filter((r) => r.audio_file).length,
    prepared_bytes: prepared.reduce(
      (n, r) => n + statSync(r.file).size + (r.audio_file ? statSync(r.audio_file).size : 0),
      0,
    ),
  };
}
/** Edits follow the prepared source's shape; other workflows use their preset. */
function outputDimensions(request: GenerationRequest, prepared: PreparedReference[]) {
  if (request.workflow !== 'image-to-image')
    return resolveDimensions(request.workflow, request.output.size, request.output.aspect);
  const [source] = prepared;
  if (!source?.width || !source.height) throw Error('A prepared source image is required.');
  return { width: source.width, height: source.height };
}
