import type Database from 'better-sqlite3';
import { randomUUID } from 'node:crypto';
import { statSync } from 'node:fs';
import type { GenerationRequest } from '../../shared/contracts/generation.js';
import { workerClassFor } from '../../shared/pool.js';
import { resolveDimensions } from '../../shared/resolution.js';
import { executionProfile, loraRoute, supportsWorkflow } from '../../shared/workflows.js';
import type { StudioPaths } from '../core/storage.js';
import { Media } from '../library/media.js';
import { prepareReference, type PreparedReference } from '../library/prepare.js';
import { Loras, sourceReady } from '../loras/loras.js';
import { localExecutor } from '../pool/executors.js';
import type { WorkerPool } from '../pool/pool.js';
import { imageRequest, seeds } from '../requests/workflows.js';
import type { Attempt } from '../core/db.js';
import { JobRunner } from './runner.js';
import { busyAssets } from '../library/cache.js';
import { assignment, JobStore, move, terminal, type Job } from './store.js';

const storageWait = "Seed's disk is full or storage is unavailable. Waiting to save output.";
/**
 * The job queue: submissions, scheduling onto workers and cancellation. Saved jobs live in
 * `JobStore`, a running attempt in `JobRunner`.
 */
export class Jobs {
  readonly media: Media;
  readonly loras: Loras;
  readonly pool: WorkerPool;
  private readonly db: Database.Database;
  private readonly store: JobStore;
  private readonly runner: JobRunner;

  private chain: Promise<unknown> = Promise.resolve();
  private timer?: ReturnType<typeof setInterval>;
  constructor(db: Database.Database, paths: StudioPaths, pool: WorkerPool) {
    this.db = db;
    this.pool = pool;
    this.media = new Media(db, paths, pool.diagnostics);
    this.loras = new Loras(paths);
    this.store = new JobStore(db, pool);
    this.runner = new JobRunner(this.store, this.media, this.loras);

    pool.bindJobs({
      pending: (w) =>
        this.store
          .queued()
          .some(
            (j) =>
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
    });
  }
  get = (id: string) => this.store.get(id);
  all = (ids?: string[]) => this.store.all(ids);
  agentJobs = (ids?: string[]) => this.store.agentJobs(ids);
  open = (id: string) => this.store.open(id);
  page = (limit: number, cursor?: string, mode?: GenerationRequest['mode']) =>
    this.store.page(limit, cursor, mode);
  save = (job: Job) => this.store.save(job);
  isInFlight = (id: string) => this.store.isInFlight(id);
  publicJob(record: Job) {
    const { attempts, losses, storage } = this.store.counts(record);
    const { agent: _agent, retry_after: _after, queued_at: _queued, ...job } = record;
    const {
      graph: _graph,
      receipt: _receipt,
      submission: _submission,
      ...worker
    } = job.worker ?? {};
    if (storage && job.state === 'running') job.waiting_reason = storageWait;
    return { ...job, worker, attempts, retries_left: Math.max(0, 3 - losses) };
  }
  serialize<T>(fn: () => T | Promise<T>): Promise<T> {
    const next = this.chain.then(fn);
    this.chain = next.catch(() => {});
    return next;
  }
  usesAsset(id: string) {
    return busyAssets(this, this.all()).has(id);
  }
  start() {
    this.timer = setInterval(() => void this.tick(), 1500);
    void this.tick();
  }
  async close() {
    this.store.stopped = true;
    clearInterval(this.timer);
    await this.chain;
    await this.store.tasks();
    await this.media.previews.drain();
  }
  retry(id: string) {
    return this.db.transaction(() => {
      const job = this.open(id);
      if (!job || !['failed', 'cancelled'].includes(job.state))
        throw Error('Only failed or cancelled jobs can be retried.');
      this.db.prepare('DELETE FROM job_cancel_intents WHERE id=?').run(id);
      job.retry_after = this.store.counts(job).last;
      this.store.requeue(job);
      return this.publicJob(job);
    })();
  }
  async submit(raw: unknown, key: string) {
    return this.db.transaction((await this.prepareSubmission(raw, key)).commit)();
  }
  async prepareSubmission(raw: unknown, key: string, source?: Job['source'], agent?: Job['agent']) {
    const request = imageRequest(raw);
    if (!agent && !/^[\w-]{16,128}$/.test(key)) throw new Error('A submission key is required.');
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
    const selected = this.loras.resolve(request.loras, loraRoute(request), request.mode);
    if (selected.some((l) => !sourceReady(l.source)))
      throw Error('Reimport this LoRA in Admin so new workers can download its pinned source.');
    const { prepared, inputs } = await this.prepareInputs(request);
    const submission_id = randomUUID(),
      now = new Date().toISOString();
    const jobs = seeds(request).map((seed, index): Job => ({
      source,
      agent,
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
      if (!asset || (asset.metadata.mode ?? 'sfw') !== request.mode)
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
        move(job, 'cancelled');
        this.store.uploads.get(job.id)?.abort();
        this.save(job);
      }
    })();
  }
  cancel(id: string) {
    if (!this.open(id)) throw Error('Job not found.');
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
    this.db.transaction(() => {
      this.stopJobs(
        this.store
          .queued()
          .filter(quits)
          .map((j) => j.id),
      );
      for (const a of this.store.openAttempts()) {
        const job = this.get(a.job_id);
        if (!job || !(workerId ? a.worker_id === workerId : a.worker_id !== local)) continue;
        this.stopJobs([job.id]);
        this.store.change(job, a, 'cancelled');
      }
    })();
  }
  async tick() {
    if (!this.store.stopped) await this.reconcile(true);
  }
  async reconcile(background = false) {
    const active = this.store.openAttempts();
    for (const a of active) this.step(a);
    const saving = active.some((a) => a.state === 'saving' && a.reason === 'storage');
    const held = new Set(active.map((a) => a.job_id));
    for (const job of this.store.queued()) {
      if (!job.worker || held.has(job.id) || this.isInFlight(job.id)) continue;
      const attempt = saving ? null : this.db.transaction(() => this.assign(job))();
      if (attempt) this.step(attempt);
      else {
        const reason = saving ? storageWait : this.waitingReason(job);
        if (reason !== job.waiting_reason) {
          job.waiting_reason = reason;
          this.save(job);
        }
      }
    }
    if (!background) await this.store.tasks();
  }
  private step(a: Attempt) {
    if (this.isInFlight(a.job_id)) return;
    const job = this.get(a.job_id);
    if (job) void this.store.track(job.id, () => this.runner.execute(job, a));
  }
  private assign(job: Job) {
    const assigned = assignment(job);
    const w = this.pool.claimExecutor(job.id, job.request, assigned.loras, job.created_at);
    if (!w) return null;
    const a = this.db
      .prepare<[string], Attempt>('SELECT * FROM job_attempts WHERE job_id=? AND ended_at IS NULL')
      .get(job.id);
    if (!a) throw Error('Missing attempt.');
    assigned.id = w.id;
    assigned.executor = localExecutor(w) ? 'local' : 'cloud';
    assigned.profile = executionProfile(job.request);
    if (localExecutor(w)) assigned.runtime_revision = w.runtime_revision;
    job.current_attempt_id = a.id;
    delete job.waiting_reason;
    move(job, 'running');
    this.save(job);
    return a;
  }
  private waitingReason(job: Job) {
    const local = this.pool.local,
      localWorker = local?.get(),
      loras = assignment(job).loras.length,
      { target, workflow } = job.request;
    if (target !== 'cloud' && localWorker?.enabled && local?.supports(job.request)) {
      if (!local?.gate.healthy(localWorker.id))
        return 'This PC is offline. Waiting for it to reconnect.';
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
    if (
      this.pool
        .all()
        .some(
          (w) =>
            w.state !== 'released' &&
            w.worker_class === workerClassFor(workflow) &&
            !this.pool.gate.healthy(w.id),
        )
    )
      return 'The compatible worker is offline. Waiting for it to reconnect.';
    if (loras)
      return 'Waiting for a ready worker with the selected LoRAs. Start a new worker to include recently added adapters.';
    return workflow === 'image-to-image'
      ? 'Waiting for an Image worker that can edit. Editing needs an RTX 5090 or RTX PRO 6000.'
      : `Waiting for a ready ${workerClassFor(workflow)} worker.`;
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
