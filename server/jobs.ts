import {localExecutor,type ExecutionWorker} from './executors.js';
import { Media, type PreparedReference, probe } from "./media.js";
import { loraRoute, executionProfile, executionRoute, isVideoWorkflow, usesKlein, KLEIN_CAPABILITY, QWEN_PROFILE, QWEN_SETTINGS, KLEIN_PROFILE, KLEIN_SETTINGS } from "../shared/workflows.js";
import { canRun, gpuNeed, workerClassFor } from "../shared/pool.js";
import { Loras, digest, sourceReady, type LoraSelection } from "./loras.js";
import { WorkerPool } from "./pool.js";
import type { WorkerReceipt } from "./pool-contracts.js";
import { graphFor, type GraphLora } from "./worker-graphs.js";
import { hardwareProfile } from "./hardware.js";
import { resolveDimensions, kleinCanvas } from "../shared/resolution.js";
import { nextProgress } from "../shared/generation-progress.js";
import { isJobState, isTerminal, jobCanMove, jobPhase, type JobRecord } from "../shared/jobs.js";
import {
  WorkerHttpError,
  TransferIntegrityError,
  actionableTransfer,
} from "./worker-transfer.js";
import sharp from "sharp";
import type Database from "better-sqlite3";
import { randomUUID } from "node:crypto";
import { existsSync, statSync, rmSync } from "node:fs";
import path from "node:path";
import type { StudioPaths } from "./storage.js";
import { imageRequest, seeds } from "./workflows.js";
type SubmissionMetadata = { route: string; loras: GraphLora[] };
export type Job = import("../shared/jobs.js").JobRecord & {
  worker?: {
    id?: string;
    execution_id?: string;
    local_retry_count?: number;
    local_preparation_blocked?: boolean;
    loras: LoraSelection[];
    graph?: Record<string, unknown>;
    submission?: SubmissionMetadata;
    interruption?: 'engine_interrupted';
    submitted?: boolean;
    receipt?: WorkerReceipt;
    acknowledged?: boolean;
    quit_now?: boolean;
  };
  prepared?: PreparedReference[];
  /** The stored state this release does not know. Set by readJob only; never written. */
  stored_state?: string;
};
const executionId=(job:Job)=>job.worker?.execution_id??job.id;
const ACK_TRIES = 5;
const media = (job: Job) => (isVideoWorkflow(job.request.workflow) ? 'clip' : 'image');
const notSaved = (job: Job) => `The ${media(job)} was made but did not reach this PC. Try saving again, or cancel it.`;
/** What leaves the server about a job: no ComfyUI graph, prepared paths, receipts or retired-provider records. */
function jobView({ worker, prepared: _p, fal: _f, input_snapshot: _i, stored_state: _s, ...job }: Job): JobRecord {
  return worker ? { ...job, worker: { id: worker.id, executor: worker.executor } } : job;
}
/**
 * A stored job, read once at the boundary. A state this release does not know (a newer or damaged record) reads as
 * needing attention and keeps the original in `stored_state`. Reconcile leaves it alone, and save() keeps the original
 * on disk, until the owner cancels the take or tries it again.
 */
function readJob(json: string): Job {
  const job = JSON.parse(json) as Job;
  if (isJobState(job.state)) return job;
  return { ...job, state: "needs_attention", stored_state: String(job.state), error: `Seed can't read this take's saved state (${String(job.state)}). Check its GPU before trying again.` };
}
const NO_RETRY = "This take can't be tried again from here. Make the draft again.";
/** A GPU without one of the take's styles; the owner sees its own sentence, naming the style. */
class MissingStyle extends Error {}
export class Jobs {
  private chain: Promise<unknown> = Promise.resolve();
  private timer?: ReturnType<typeof setInterval>;
  private stopped = false;
  private inFlight = new Map<string, { task: Promise<void>; recovery: boolean }>();
  /** Failed acknowledgements per job since start; at ACK_TRIES Seed stops asking until it restarts. */
  private ackFailures = new Map<string, number>();
  public media: Media;
  public loras: Loras;
  /** Called after every committed save; the chat service pushes it to whoever watches the job's project. */
  onSaved: (job: Job) => void = () => {};
  constructor(
    private db: Database.Database,
    private paths: StudioPaths,
    readonly pool: WorkerPool,
  ) {
    this.media = new Media(db, paths);
    this.loras = new Loras(paths);
    pool.bindJobs({
      pending: (w) =>
        this.open().some(
          (j) =>
            j.state === "queued" && j.request.target !== 'local' && !!j.worker &&
            canRun(w, gpuNeed(j.request, j.worker.loras, j.created_at), 'wait'),
        ),
      cancel: (id) => this.quitJobs(id),
      assigned: (id) => ({ unknown: this.get(id)?.state === 'needs_attention', recovering: this.inFlight.get(id)?.recovery ?? false }),
    });
    for (const job of this.all()) {
      // Historical fal receipts remain readable; never submit them to a new executor.
      if (!job.worker && !isTerminal(job.state)) {
        job.state = "needs_attention";
        job.error =
          "This take was sent to an online service Seed no longer uses. Its history is kept; make the draft again to use a GPU.";
      }
      // An older release marked a failed acknowledgement as a failed save: the take is here, so clear that and let
      // reconcile send the acknowledgement again.
      else if (job.recovery_blocked && job.state === "completed" && job.outputs.length) {
        job.recovery_blocked = false;
        job.error = null;
      } else continue;
      this.save(job);
    }
  }
  serialize<T>(fn: () => Promise<T>): Promise<T> {
    const next = this.chain.then(fn);
    this.chain = next.catch(() => {});
    return next;
  }
  isInFlight(id: string) { return this.inFlight.has(id); }
  publicJob(job: Job): JobRecord {
    return jobView(this.withRecovery(job));
  }
  private withRecovery(job: Job): Job {
    const pending = this.inFlight.get(job.id)?.recovery ?? false;
    if (!job.worker || (job.state !== 'needs_attention' && !pending)) return job;
    const worker = job.worker.id ? this.pool.executor(job.worker.id) : null;
    if(worker&&localExecutor(worker)&&(worker.issue||worker.interrupted)){
      const reason=worker.issue?.code==='local_adapter_failed'?'local_preparation_failed':
        worker.issue?.code==='local_stop_pending'?'local_stop_pending':
        worker.interrupted||job.worker.interruption?'engine_interrupted':'worker_unavailable';
      return {...job,recovery:{pending,reason,worker_id:worker.id,
        ...(!pending&&reason==='engine_interrupted'&&this.localRetryWorker(job.id)?{action:'retry_local' as const}:{})}};
    }
    let reason: NonNullable<Job['recovery']>['reason'] = 'submission_unknown';
    if (this.cancelled(job.id) || job.worker.quit_now) reason = 'cancelled';
    else if (!worker || ['released', 'releasing', 'reconnecting', 'starting', 'preparing'].includes(worker.state) || worker.quit_mode === 'now' || worker.current_job_id !== job.id || !this.pool.executionDriver(worker).probe) reason = 'worker_unavailable';
    else if (job.worker.interruption) reason = 'engine_interrupted';
    else {
      try { this.submission(job, worker); }
      catch { reason = 'submission_unavailable'; }
    }
    return { ...job, recovery: { pending, reason, worker_id: job.worker.id,
      ...(reason === 'submission_unknown' && !pending ? { action: 'retry' as const } : {}) } };
  }
  recover(id: string): JobRecord {
    const job = this.get(id);
    if (!job) throw Error('Job not found.');
    const previous = this.inFlight.get(id);
    if (previous?.recovery || isTerminal(job.state) || ['running', 'copying'].includes(job.state)) return this.publicJob(job);
    const action=this.publicJob(job).recovery?.action;
    if (this.stopped || !action)
      throw Error('Seed cannot safely try this take again. Open its GPU on the GPUs page for recovery options.');
    this.track(id, async () => {
      await previous?.task;
      try { if(action==='retry_local')await this.retryLocal(id);else await this.recoverOriginal(id); }
      catch (error) {
        this.recoveryEvent(id, 'failed', error);
        const current = action==='retry_local'?this.localRetryWorker(id):this.recoveryWorker(id);
        if (current) {
          if (current.job.worker?.receipt?.manifest?.state === 'completed') {
            current.job.recovery_blocked = actionableTransfer(error);
            current.job.error = notSaved(current.job);
          } else {
            current.job.state = 'needs_attention';
            current.job.error = action==='retry_local'?"Seed PC couldn't try this take again. Anything it made is kept; check Seed PC on the GPUs page before trying again.":"The GPU couldn't confirm what happened to this take. The take stays on that GPU; check it on the GPUs page before trying again.";
          }
          this.save(current.job);
        }
      } finally {
        // A fast check can finish between polls; timestamp also retires client pending state.
        const current = this.get(id);
        if (current) this.save(current);
      }
    }, true);
    return this.publicJob(job);
  }
  private localRetryWorker(id:string){
    const job=this.get(id),local=this.pool.local,worker=local?.get();
    if(this.stopped||!job?.worker||job.state!=='needs_attention'||!worker||worker.current_job_id!==id||
      worker.attempt_id!==job.worker.execution_id||!worker.interrupted||worker.issue||worker.paused||!worker.enabled||
      !local?.runtime.recovering||this.cancelled(id)||job.worker.quit_now)return null;
    return {job,worker};
  }
  private async retryLocal(id:string){
    let current=this.localRetryWorker(id);if(!current)return;
    const attempt=executionId(current.job);
    const receipt=await this.pool.executionDriver(current.worker).receipt(attempt);
    current=this.localRetryWorker(id);
    if(!current||executionId(current.job)!==attempt)return;
    if(receipt?.manifest&&receipt.manifest.state!=='cancelled'){await this.advance(current.job,current.worker,receipt);return;}
    const {job,worker}=current;
    this.pool.local!.replay(id,next=>{
      job.worker={id:worker.id,loras:job.worker!.loras,executor:'local',profile:worker.profile,runtime_revision:worker.runtime_revision,
        execution_id:next,local_retry_count:(job.worker!.local_retry_count??0)+1};
      job.state='uploading';job.submission_pending=false;job.error=null;this.save(job);
    });
    this.recoveryEvent(id,'local_retry_requested');
  }
  private recoveryWorker(id: string) {
    const job = this.get(id), worker = job?.worker?.id ? this.pool.executor(job.worker.id) : null;
    if (this.stopped || !job?.worker || !worker || isTerminal(job.state) ||
      this.cancelled(id) || job.worker.quit_now || worker.quit_mode === 'now' ||
      localExecutor(worker)&&(Boolean(worker.issue)||worker.interrupted) ||
      ['released', 'releasing', 'reconnecting', 'starting', 'preparing'].includes(worker.state) || worker.current_job_id !== id) return null;
    return { job, worker };
  }
  private recoveryEvent(id: string, outcome: string, error?: unknown) {
    this.pool.diagnostics?.event({ category: 'job', operation: 'recovery', worker_id: this.get(id)?.worker?.id,
      level: error ? 'warn' : 'info', data: { job_id: id, outcome,
        ...(error ? { failure: error instanceof WorkerHttpError ? 'http' : error instanceof TransferIntegrityError ? 'integrity' : 'transport',
          ...(error instanceof WorkerHttpError ? { status: error.status } : {}) } : {}) } });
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
      await this.advance(current.job, current.worker, receipt, probe.session_id);
      return;
    }
    if (probe.state !== 'ready' || probe.active_job_id || !probe.session_id) {
      current.job.error = "The GPU is busy or not ready. The take stays on that GPU; check it on the GPUs page before trying again.";
      this.save(current.job);
      this.recoveryEvent(id, 'worker_not_ready');
      return;
    }
    const body = this.submission(current.job, current.worker);
    // Persist only the previously missing envelope, never rebuild graph, inputs, or seeds.
    current.job.worker!.submission ??= { route: body.route, loras: body.loras };
    current.job.submission_pending = true;
    this.save(current.job);
    current = this.recoveryWorker(id);
    if (!current) return;
    this.recoveryEvent(id, 'replaying_original');
    const workerId = current.worker.id;
    await this.pool.executionDriver({ ...current.worker, session_id: probe.session_id }).submit(body, { beforePost: () => {
      if (this.recoveryWorker(id)?.worker.id !== workerId)
        throw Error('This take was stopped before Seed sent it again.');
    } });
    current = this.recoveryWorker(id);
    if (!current) return;
    current.job.worker!.submitted = true;
    current.job.submission_pending = false;
    current.job.error = null;
    this.save(current.job);
    await this.advance(current.job, current.worker);
  }
  private submission(job: Job, worker: ExecutionWorker) {
    if (!job.worker?.graph) throw Error(NO_RETRY);
    let metadata = job.worker.submission;
    if (!metadata) {
      // Compatibility for known saved graphs from before envelope persistence. No catalog lookups.
      const route = executionRoute(job.request), graph = job.worker.graph as Record<string, { class_type?: string; inputs?: Record<string, unknown> }>;
      const video = isVideoWorkflow(job.request.workflow), output = graph[video ? '14' : '9'];
      const model = route === 'image' ? 'krea2_turbo_int8_convrot.safetensors' : route === 'image-edit' ? 'qwen_image_2.1_int8_convrot.safetensors' : route === 'image-klein' ? 'flux3-image-klein-int8-convrot.safetensors' : `minimax_h3_${route}2va_pruned_int8_convrot.safetensors`;
      if (graph['1']?.class_type !== 'UNETLoader' || graph['1']?.inputs?.unet_name !== model ||
        output?.class_type !== (video ? 'SeedVideoSave' : 'SaveImage') || output.inputs?.filename_prefix !== `seed/${executionId(job)}/${video ? 'video' : 'image'}`)
        throw Error(NO_RETRY);
      const loras = this.selections(job, worker);
      if (Object.values(graph).filter(node => node.class_type === 'LoraLoaderModelOnly').length !== loras.length ||
        loras.some((lora, i) => graph[String(30 + i)]?.class_type !== 'LoraLoaderModelOnly' ||
          graph[String(30 + i)]?.inputs?.lora_name !== lora.filename || graph[String(30 + i)]?.inputs?.strength_model !== lora.strength_model))
        throw Error(NO_RETRY);
      metadata = { route, loras };
    }
    return { prompt_id: executionId(job), prompt: job.worker.graph, ...metadata };
  }
  usesAsset(id: string) {
    return this.all().some(job => (!isTerminal(job.state) || this.isInFlight(job.id)) &&
      [...(job.request.references ?? []), ...(job.prepared ?? [])].some(ref => ref.asset_id === id));
  }
  start() {
    this.timer = setInterval(() => void this.tick(), 1500);
    void this.tick();
  }
  async close() {
    this.stopped = true;
    clearInterval(this.timer);
    await this.chain;
    await Promise.allSettled([...this.inFlight.values()].map(entry => entry.task));
  }
  interrupt(id: string) {
    this.stopJobs([id]);
  }
  retrySave(id: string) {
    const job = this.get(id);
    if (!job?.recovery_blocked || !job.worker?.receipt)
      throw Error("This take does not need saving again.");
    job.recovery_blocked = false;
    job.error = null;
    this.save(job);
    return job;
  }
  continueRequest(id: string) {
    const job = this.get(id);
    if (!job || job.state !== "blocked")
      throw Error("This take is not waiting for you.");
    for (const item of this.all().filter(
      (j) => j.submission_id === job.submission_id && j.state === "blocked",
    )) {
      item.state = "queued";
      item.error = null;
      this.save(item);
    }
    return {
      jobs: this.all().filter((j) => j.submission_id === job.submission_id),
    };
  }
  list(limit = 50, cursor = ""): Job[] {
    return (
      this.db
        .prepare(
          "SELECT snapshot_json FROM jobs WHERE (? = '' OR (created_at,id) < (SELECT created_at,id FROM jobs WHERE id=?)) ORDER BY created_at DESC,id DESC LIMIT ?",
        )
        .all(cursor, cursor, limit) as { snapshot_json: string }[]
    ).map((r) => readJob(r.snapshot_json));
  }
  /** Jobs reconcile still has work for: not finished, or finished with a receipt the GPU has not had confirmed. */
  private open(): Job[] {
    return (
      this.db
        .prepare(
          "SELECT snapshot_json FROM jobs WHERE state NOT IN ('completed','failed','cancelled') OR (json_extract(snapshot_json,'$.worker.receipt') IS NOT NULL AND json_extract(snapshot_json,'$.worker.acknowledged') IS NOT 1) ORDER BY created_at, submission_index",
        )
        .all() as { snapshot_json: string }[]
    ).map((r) => readJob(r.snapshot_json));
  }
  all(): Job[] {
    return (
      this.db
        .prepare(
          "SELECT snapshot_json FROM jobs ORDER BY created_at, submission_index",
        )
        .all() as { snapshot_json: string }[]
    ).map((r) => readJob(r.snapshot_json));
  }
  /** Several jobs in one read, in the order asked; ids with no job are left out. */
  many(ids: string[]): Job[] {
    const rows = this.db
      .prepare("SELECT id, snapshot_json FROM jobs WHERE id IN (SELECT value FROM json_each(?))")
      .all(JSON.stringify(ids)) as { id: string; snapshot_json: string }[];
    const byId = new Map(rows.map((r) => [r.id, r.snapshot_json]));
    return ids.flatMap((id) => (byId.has(id) ? [readJob(byId.get(id)!)] : []));
  }
  get(id: string): Job | null {
    const row = this.db
      .prepare("SELECT snapshot_json FROM jobs WHERE id = ?")
      .get(id) as { snapshot_json: string } | undefined;
    return row ? readJob(row.snapshot_json) : null;
  }
  save(job: Job) {
    const latest = this.get(job.id);
    // A stale copy saved late cannot undo a quit or a cancellation: those intents are applied first.
    if (latest?.worker?.quit_now) {
      job.state = "cancelled";
      if (job.worker) job.worker.quit_now = true;
    }
    if (this.cancelled(job.id)) {
      if (["queued", "blocked"].includes(job.state)) {
        job.state = "cancelled";
      } else if (["uploading", "submitting", "running", "needs_attention"].includes(job.state))
        job.state = "cancel_requested";
    }
    if (latest && !jobCanMove(latest.state, job.state)) {
      this.pool.diagnostics?.event({ category: 'job', operation: 'move_refused', level: 'warn', data: { job_id: job.id, from: latest.state, to: job.state } });
      throw Error("This take has already moved on, so Seed can't change it that way. Reload to see where it stands.");
    }
    if (
      job.metrics &&
      isTerminal(job.state) &&
      !job.metrics.terminal_at
    ) {
      job.metrics.terminal_at = new Date().toISOString();
      job.metrics.elapsed_to_terminal_seconds =
        (Date.parse(job.metrics.terminal_at) - Date.parse(job.created_at)) /
        1000;
    }
    delete job.recovery; // Recovery activity belongs to the current process, never restart intent.
    delete job.activity; // Replaced by progress; older records may still carry it.
    const shown = jobPhase(job);
    if (shown === 'starting') {
      const assigned = job.worker?.id ? this.pool.executor(job.worker.id) : null;
      const loras = Boolean(assigned && localExecutor(assigned) && assigned.state === 'preparing' && assigned.adapter_download);
      const next = nextProgress(job.progress?.preparing_loras === loras ? job.progress : undefined, 'starting', undefined, new Date());
      job.progress = loras ? { ...next, preparing_loras: true } : next;
    }
    else if (shown === 'saving') job.progress = nextProgress(job.progress, 'finishing', undefined, new Date());
    else if (shown !== 'running') delete job.progress;
    job.updated_at = new Date(Math.max(Date.now(), Date.parse(latest?.updated_at ?? '') + 1 || 0)).toISOString();
    if(latest?.state!==job.state||latest?.error!==job.error) this.pool.diagnostics?.event({
      category:'job',operation:'state_changed',worker_id:job.worker?.id,level:job.error?'warn':'info',
      data:{job_id:job.id,workflow:job.request.workflow,state:job.state,error:job.error,metrics:job.metrics,outputs:job.outputs}
    });
    // A take in a state this release does not know keeps that state on disk until it moves on.
    if (job.state !== 'needs_attention') delete job.stored_state;
    const { stored_state, ...record } = job, state = stored_state ?? job.state;
    this.db
      .prepare(
        "UPDATE jobs SET state=?, snapshot_json=?, updated_at=? WHERE id=?",
      )
      .run(state, JSON.stringify({ ...record, state }), job.updated_at, job.id);
    this.onSaved(job);
  }
  async submit(raw: unknown, key: string) {
    const prepared = await this.prepareSubmission(raw, key);
    const result = this.db.transaction(prepared.commit)();
    return result;
  }
  async prepareSubmission(raw: unknown, key: string, source?: Job["source"]) {
    const request = imageRequest(raw);
    if (!/^[\w-]{16,128}$/.test(key))
      throw new Error("A submission key is required.");
    const body = JSON.stringify(request);
    const previous = this.db
      .prepare("SELECT id,body_json FROM submissions WHERE idempotency_key=?")
      .get(key) as { id: string; body_json: string } | undefined;
    if (previous) {
      if (previous.body_json !== body)
        throw new Error("This submission key belongs to different settings.");
      return {
        commit: () => ({
          submission_id: previous.id,
          jobs: this.all().filter((j) => j.submission_id === previous.id),
        }),
      };
    }
    const selected = request.workflow==='image-to-image' ? [] : this.loras.resolve(
      request.loras,
      loraRoute(request),
      request.mode,
    );
    if (selected.some((l) => !sourceReady(l.source)))
      throw Error(
        "Add this style again in Settings → Styles so new GPUs can download it.",
      );
    const prepared: PreparedReference[] = [];
    for (const ref of request.references ?? []) {
      const asset=this.media.get(ref.asset_id);
      if(!asset || (request.mode==='sfw' && asset.metadata.mode==='nsfw')) throw Error('This input is unavailable. Choose another image.');
      prepared.push(
        // Edit inputs are always prepared as images; a Klein draft's own shape only sets its canvas.
        await this.media.prepare(
          ref,
          request.workflow === 'image-to-image' ? 'source' : request.output.aspect,
          request.output.duration_seconds!,
          request.output.size,
        ),
      );
    }
    const dimensions = request.workflow==='image-to-image'
      ? request.output.aspect==='source'
        ? {width:prepared[0]!.width!,height:prepared[0]!.height!}
        : kleinCanvas(resolveDimensions('text-to-image',request.output.size,request.output.aspect))
      : resolveDimensions(request.workflow,request.output.size,request.output.aspect);
    const submission_id = randomUUID(),
      now = new Date().toISOString();
    const jobs = seeds(request).map((seed, index): Job => {
      const id = randomUUID();
      return {
        source,
        input_snapshot: (request.references ?? []).map((ref) => {
          const asset = this.media.get(ref.asset_id)!;
          const note = this.db
            .prepare("SELECT note FROM asset_notes WHERE id=?")
            .get(ref.asset_id) as { note: string } | undefined;
          return {
            id: ref.asset_id,
            name: asset.name,
            kind: asset.kind,
            note: note?.note ?? "",
            metadata: asset.metadata,
          };
        }),
        metrics: {
          inputs: {
            total: prepared.length,
            image: prepared.filter((r) => r.kind === "image").length,
            video: prepared.filter((r) => r.kind === "video").length,
            audio: prepared.filter((r) => r.kind === "audio").length,
            video_soundtracks: prepared.filter((r) => r.audio_file).length,
            prepared_bytes: prepared.reduce(
              (n, r) =>
                n +
                statSync(r.file).size +
                (r.audio_file ? statSync(r.audio_file).size : 0),
              0,
            ),
          },
        },
        id,
        state: "queued",
        submission_id,
        submission_index: index,
        request,
        output_dimensions: dimensions,
        seed,
        worker: {
          loras: selected.map(({ id, revision, scale }) => ({
            id,
            revision,
            scale,
          })),
        },
        ...(prepared.length ? { prepared } : {}),
        outputs: [],
        error: null,
        created_at: now,
        updated_at: now,
      };
    });
    return {
      commit: () => {
        this.db
          .prepare("INSERT INTO submissions VALUES (?,?,?)")
          .run(submission_id, key, body);
        const insert = this.db.prepare(
          "INSERT INTO jobs(id,workflow,state,snapshot_json,created_at,updated_at,submission_id,submission_index) VALUES (?,?,?,?,?,?,?,?)",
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
  private cancelled(id: string) {
    return Boolean(
      this.db.prepare("SELECT id FROM job_cancel_intents WHERE id=?").get(id),
    );
  }
  stopJobs(ids: string[]) {
    this.db.transaction(() => {
      for (const id of ids) {
        const job = this.get(id);
        if (!job || isTerminal(job.state)) continue;
        this.db
          .prepare("INSERT OR IGNORE INTO job_cancel_intents VALUES (?)")
          .run(id);
        job.state = ["queued", "blocked"].includes(job.state)
          ? "cancelled"
          : "cancel_requested";
        job.recovery_blocked = false;
        this.save(job);
      }
    })();
  }
  async cancel(id: string) {
    if (!this.get(id)) throw Error("Job not found.");
    this.stopJobs([id]);
    void this.tick();
    return this.get(id)!;
  }
  private quitJobs(workerId?: string) {
    for (const job of this.open().filter(
      (j) =>
        !isTerminal(j.state) && (workerId ? j.worker?.id===workerId :
          j.request.target!=='local'&&(!j.worker?.id||this.pool.local?.get()?.id!==j.worker.id)),
    )) {
      if (job.worker) job.worker.quit_now = true;
      job.state = "cancelled";
      job.error =
        "Cancelled when its GPU was released. Anything not yet saved here is lost.";
      this.save(job);
      this.pool.complete(job.id);
    }
  }
  acknowledge(id: string) {
    const job = this.get(id);
    if (!job || job.state !== "needs_attention")
      throw Error("Only a take that needs attention can be acknowledged.");
    job.uncertainty_acknowledged = true;
    this.save(job);
    return job;
  }
  async tick() {
    if (this.stopped) return;
    await this.reconcile(true);
  }
  async reconcile(background = false) {
    for (const job of this.open()) {
      if (
        !job.worker ||
        job.stored_state || // Quarantined until the owner cancels it or tries it again.
        this.inFlight.has(job.id) ||
        job.recovery_blocked ||
        job.worker.quit_now
      )
        continue;
      if (
        isTerminal(job.state) &&
        (!job.worker.receipt || job.worker.acknowledged || (this.ackFailures.get(job.id) ?? 0) >= ACK_TRIES)
      )
        continue;
      if (job.state === "queued") {
        const w =
          this.pool.assignedExecutor(job.id) ??
          this.pool.claimExecutor(job.id,job.request,job.worker.loras,job.created_at);
        if (!w) {
          const reason = this.waitingReason(job);
          if (reason !== job.waiting_reason) {
            job.waiting_reason = reason;
            this.save(job);
          }
          continue;
        }
        job.worker.id = w.id;
        job.worker.executor=localExecutor(w)?'local':'cloud';
        job.worker.profile=executionProfile(job.request);
        if(localExecutor(w))job.worker.runtime_revision=w.runtime_revision;
        if(localExecutor(w))job.worker.execution_id=w.attempt_id;
        job.state = "uploading";
        delete job.waiting_reason;
        this.save(job);
      }
      const worker = job.worker.id ? this.pool.executor(job.worker.id) : null;
      if (!worker) {
        job.state = "needs_attention";
        job.error =
          "Seed lost track of the GPU this take was on, and won't start it again on its own.";
        this.save(job);
        continue;
      }
      if(localExecutor(worker)&&this.cancelled(job.id)&&!job.worker.submitted&&!job.submission_pending&&!worker.interrupted){
        const task=this.track(job.id,async()=>{
          await this.pool.local!.cancelPreparation(job.id);
          job.state='cancelled';job.error=null;this.save(job);this.pool.complete(job.id);
        });
        if(!background)await task;
        continue;
      }
      if(localExecutor(worker)&&worker.issue){
        // A style that cannot be downloaded fails only this job; Seed PC is freed for everything else.
        if(worker.issue.code==='local_adapter_failed'&&!job.worker.submitted&&!job.submission_pending){
          const style=worker.issue.style;
          job.state='failed';
          job.error=`Seed PC couldn't download ${style?'the '+style+' style':"this draft's style"}. Make it without the style, or check your Civitai key in Settings.`;
          this.save(job);this.pool.complete(job.id);continue;
        }
        job.state='needs_attention';job.error=worker.issue.message;this.save(job);continue;
      }
      if(localExecutor(worker)&&job.worker.local_preparation_blocked&&!job.worker.submitted&&!job.submission_pending){
        job.state='uploading';job.error=null;delete job.worker.local_preparation_blocked;this.save(job);
      }
      if (worker.state === "released") {
        if (isTerminal(job.state)) {
          this.pool.complete(job.id);
          continue;
        }
        job.state = "failed";
        job.error =
          "The GPU was released before this take was saved. Make it again to try again.";
        this.save(job);
        this.pool.complete(job.id);
        continue;
      }
      if (
        ["releasing", "reconnecting", "starting", "preparing"].includes(
          worker.state,
        )
      )
        continue;
      const task = this.track(job.id, async () => {
        try {
          if(localExecutor(worker)&&worker.interrupted){
            const record=await this.pool.executionDriver(worker).receipt(executionId(job));
            if(record?.manifest){await this.advance(job,worker,record);return;}
            if(this.cancelled(job.id)||worker.quit_mode==='now'){
              job.state='cancelled';job.error=null;this.save(job);this.pool.complete(job.id);return;
            }
            job.state='needs_attention';job.error="Seed PC stopped while making this take, and nothing was saved. Try again on Seed PC when you're ready; it won't restart on its own.";this.save(job);
            return;
          }
          if (
            job.state === "uploading" &&
            !job.worker!.submitted &&
            !job.submission_pending
          )
            await this.dispatch(job, worker);
          else await this.advance(job, worker);
        } catch (error) {
          this.pool.diagnostics?.error('job.execute',error,{worker_id:worker.id,job_id:job.id});
          if (this.stopped) return;
          if (job.worker?.receipt?.manifest && this.finishCancellation(job)) return;
          // Finished here; only the GPU's acknowledgement failed. The result stands, and the next pass asks again.
          if (isTerminal(job.state) && job.worker?.receipt?.manifest) return;
          if (job.worker?.receipt?.manifest?.state === "completed") {
            job.recovery_blocked = actionableTransfer(error);
            job.error = notSaved(job);
          } else if(localExecutor(worker)&&worker.interrupted){
            job.state='needs_attention';job.error=error instanceof Error?error.message:'Seed PC needs attention.';
          } else if (job.submission_pending) {
            job.state = "needs_attention";
            job.error =
              "The GPU hasn't confirmed it started this take. Seed will check again without making it twice.";
          } else {
            job.error = error instanceof MissingStyle ? error.message :
              localExecutor(worker)?"Can't reach Seed PC. Open the GPUs page for recovery options.":"Can't reach this take's GPU. Reconnect or release it on the GPUs page; Seed won't start another GPU on its own.";
          }
          this.save(job);
        }
      });
      if (!background) await task;
    }
    if (!background) await Promise.allSettled([...this.inFlight.values()].map(entry => entry.task));
  }
  /** What the owner must do before a queued take can start, in the words the GPUs page uses; nothing for ordinary queueing. */
  private waitingReason({ request, worker }: Job) {
    const local = this.pool.local, seedPc = local?.get(), cls = workerClassFor(request.workflow);
    if (request.target !== 'cloud' && seedPc?.enabled && local!.supports(request)) {
      if (seedPc.issue) return 'Seed PC needs attention. Open GPUs to see why.';
      if (seedPc.paused) return 'Resume Seed PC on the GPUs page to make this.';
      return; // Ordinary queueing: Seed PC takes it when it is free.
    }
    if (request.target === 'local')
      return seedPc?.enabled ? 'Seed PC cannot make these settings. Check the size, shape and styles of this draft.'
        : 'Turn on Seed PC on the GPUs page to make this here.';
    if (worker!.loras.length)
      return `Waiting for ${cls === 'image' ? 'an image' : 'a video'} GPU with this draft's styles. Start a new GPU if you added them after the running one started.`;
    if (usesKlein(request))
      return this.pool.cloudWorkflows().includes(KLEIN_CAPABILITY) ? 'Waiting for a ready image GPU that has FLUX 3 Image Klein. Start an image GPU to make this.'
        : local?.supports(request) ? "Cloud GPUs here can't run FLUX 3 Image Klein. Cancel and make it again with Runs on: Seed PC."
        : 'No GPU here can run FLUX 3 Image Klein: cloud GPUs do not have it, and Seed PC needs it installed (GPUs → Seed PC → Add Klein).';
    if (request.workflow === 'image-to-image')
      return 'Waiting for an image GPU that can edit images. Start a new image GPU if the running one is on an older release.';
    // Ordinary queueing: a ready GPU takes it.
  }
  private track(id: string, action: () => Promise<void>, recovery = false) {
    // Reserve before action's first await; an older task cannot delete its successor.
    const task = Promise.resolve().then(action)
      .catch((error) => {this.pool.diagnostics?.error('job.background',error,{worker_id:this.get(id)?.worker?.id});})
      .finally(() => { if (this.inFlight.get(id)?.task === task) this.inFlight.delete(id); });
    this.inFlight.set(id, { task, recovery });
    return task;
  }
  private selections(job: Job, w: ExecutionWorker): GraphLora[] {
    return job.worker!.loras.map((l) => {
      const installed = w.installed_loras.find(
        (i) =>
          i.id === l.id &&
          i.revision === l.revision &&
          i.route === loraRoute(job.request),
      );
      if (!installed) {
        const name = this.loras.all().find((entry) => entry.id === l.id)?.name;
        throw new MissingStyle(`This take's GPU doesn't have ${name ? `the ${name} style` : "one of its styles"}. Start a new GPU so it downloads the style, then make the draft again.`);
      }
      return {
        filename: installed.filename,
        sha256: installed.sha256,
        strength_model: l.scale,
      };
    });
  }
  private async dispatch(job: Job, w: ExecutionWorker) {
    const driver = this.pool.executionDriver(w);
    if (this.cancelled(job.id)) {
      job.state = "cancelled";
      this.save(job);
      this.pool.complete(job.id);
      return;
    }
    for (const ref of job.prepared ?? []) {
      await driver.upload(executionId(job), ref.file, ref.filename);
      if (ref.audio_file)
        await driver.upload(executionId(job), ref.audio_file, ref.audio_filename!);
    }
    if (this.stopped || this.get(job.id)?.worker?.quit_now) return;
    if (this.cancelled(job.id)) {
      job.state = "cancelled";
      this.save(job);
      this.pool.complete(job.id);
      return;
    }
    const loras = this.selections(job, w);
    job.worker!.graph = graphFor(
      job.request,
      executionId(job),
      job.seed,
      loras,
      job.prepared ?? [],
      hardwareProfile(w.gpu),
    );
    job.worker!.submission = { route: executionRoute(job.request), loras };
    job.state = "submitting";
    job.submission_pending = true;
    job.metrics!.submitted_at = new Date().toISOString();
    this.save(job);
    try {
      await driver.submit({
        prompt_id: executionId(job),
        prompt: job.worker!.graph,
        ...job.worker!.submission,
      });
    } catch (error) {
      if (
        error instanceof WorkerHttpError &&
        [400, 401, 403, 409, 422].includes(error.status)
      ) {
        // A rejection is safe only after the durable receipt lookup confirms absence.
        const receipt = await driver.receipt(executionId(job));
        if (!receipt) {
          job.submission_pending = false;
          job.state = "failed";
          // The worker's own reason is a settings check, never prompt text: show it so the fix is clear.
          const said = (() => {
            const d = error.detail as { error?: unknown; detail?: unknown; message?: unknown } | string | undefined;
            const text = typeof d === 'string' ? d : typeof d?.error === 'string' ? d.error : typeof d?.detail === 'string' ? d.detail : typeof d?.message === 'string' ? d.message : '';
            return text && text.length <= 200 ? text.replace(/\s+/g, ' ').trim() : '';
          })();
          job.error = said
            ? `Generation did not start: the GPU rejected a setting (${said}). Change the size or shape and make it again.`
            : "Generation did not start: the GPU rejected a setting. Change the size or shape and make it again.";
          this.save(job);
          this.pool.complete(job.id);
          return;
        }
      }
      throw error;
    }
    job.worker!.submitted = true;
    job.submission_pending = false;
    job.state = "running";
    this.save(job);
    await this.advance(job, w);
  }
  private async advance(job: Job, w: ExecutionWorker, found?: WorkerReceipt, engineSession?: string | null) {
    const driver = this.pool.executionDriver(w);
    if (job.worker?.quit_now || this.get(job.id)?.worker?.quit_now) return;
    if (this.cancelled(job.id) && !isTerminal(job.state))
      await driver.cancel(executionId(job));
    const record = found ?? job.worker!.receipt ?? (await driver.receipt(executionId(job)));
    if (!record) {
      job.state = "needs_attention";
      job.error =
        "The GPU has no record of this take. Check again asks it, and starts the take again only if it never ran.";
      this.save(job);
      return;
    }
    job.worker!.submitted = true;
    job.submission_pending = false;
    if (!record.manifest) {
      // A recorded acceptance from a dead engine is not an executing request.
      // Never infer a crash merely from an idle observation of the same engine.
      if (record.submission?.engine_session_id && driver.probe && engineSession === undefined)
        engineSession = (await driver.probe()).session_id;
      if (record.submission?.engine_session_id && engineSession === null && !job.worker!.interruption) {
        job.state = 'needs_attention';
        job.error = "The GPU started this take but isn't ready now. Seed keeps checking for the result; open the GPUs page to see why.";
        this.save(job);
        return;
      }
      if (job.worker!.interruption || (engineSession && record.submission?.engine_session_id && engineSession !== record.submission.engine_session_id)) {
        job.worker!.interruption = 'engine_interrupted';
        job.state = 'needs_attention';
        job.error = "The GPU restarted after starting this take, before it was saved. Seed won't start it again on its own; reconnect or release the GPU on the GPUs page.";
        this.save(job);
        return;
      }
      job.state = this.cancelled(job.id) ? "cancel_requested" : "running";
      if(job.state==='running'){const phase=w.current_phase;job.progress=nextProgress(job.progress,phase?.phase??'loading',phase?.percent,new Date());}
      job.error = null;
      this.save(job);
      return;
    }
    if(localExecutor(w)&&record.manifest.state==='cancelled'&&!this.cancelled(job.id)&&w.quit_mode!=='now'){
      job.worker!.interruption='engine_interrupted';
      job.state='needs_attention';
      job.error="Seed PC stopped this take without being asked to. Anything it made is kept; try again on Seed PC once it has recovered.";
      this.save(job);return; // No acknowledgement: preserve the old attempt for explicit recovery.
    }
    delete job.worker!.interruption;
    job.worker!.receipt = record;
    if (this.finishCancellation(job)) {
      // The remote terminal receipt still needs acknowledgement below. Do not
      // publish an output after the app has accepted cancellation.
    } else if (record.manifest.state === "completed") {
      if (!job.outputs.length) await this.retrieve(job, w, record);
    } else {
      job.state = record.manifest.state;
      if(record.manifest.state==='failed') {
        this.pool.diagnostics?.event({category:'worker',operation:'generation.failed',worker_id:w.id,level:'error',data:{job_id:job.id,error:record.manifest.error}});
      }
      job.error =
        record.manifest.state === "failed"
          ? `The GPU couldn't make this ${media(job)}. Check the draft's settings, or reconnect the GPU on the GPUs page.`
          : null;
      this.save(job);
    }
    if (this.get(job.id)?.worker?.quit_now) return;
    this.finishCancellation(job);
    try {
      await driver.acknowledge(executionId(job), record.manifest_digest!);
    } catch (error) {
      // Asked again on the next pass. A GPU that refuses for good, or keeps failing, is freed and flagged instead, so
      // a rental never bills on for a take Seed already has.
      const tries = error instanceof WorkerHttpError && error.permanent ? ACK_TRIES : (this.ackFailures.get(job.id) ?? 0) + 1;
      this.ackFailures.set(job.id, tries);
      if (tries < ACK_TRIES) throw error;
      this.pool.diagnostics?.error('job.acknowledge', error, { worker_id: w.id, job_id: job.id });
      this.pool.unconfirmed(job.id);
      return;
    }
    job.worker!.acknowledged = true;
    this.save(job);
    this.pool.complete(job.id);
  }
  private finishCancellation(job: Job) {
    if (!this.cancelled(job.id) || job.outputs.length) return false;
    job.state = "cancelled";
    job.error = null;
    job.recovery_blocked = false;
    const file = path.join(this.paths.data, "media/outputs", job.id + "-0" +
      (isVideoWorkflow(job.request.workflow) ? ".mp4" : ".png"));
    for (const target of [file, file + ".part"]) {
      try { rmSync(target, { force: true }); }
      catch (error) { this.pool.diagnostics?.error('job.cancel_cleanup', error, { job_id: job.id, worker_id: job.worker?.id }); }
    }
    this.save(job);
    return true;
  }
  private async retrieve(job: Job, w: ExecutionWorker, record: WorkerReceipt) {
    const image = !isVideoWorkflow(job.request.workflow),
      outputs = record.manifest!.outputs;
    if (
      outputs.length !== 1 ||
      outputs[0]!.id !== "0" ||
      outputs[0]!.mime_type !== (image ? "image/png" : "video/mp4") ||
      !record.manifest_digest
    )
      throw new TransferIntegrityError("Unexpected worker output.");
    const output = outputs[0]!,
      id = job.id + "-0",
      file = path.join(
        this.paths.data,
        "media/outputs",
        id + (image ? ".png" : ".mp4"),
      );
    job.state = "copying";
    this.save(job);
    this.pool.saving(job.id);
    if (
      !existsSync(file) ||
      statSync(file).size !== output.size ||
      (await digest(file)) !== output.sha256
    )
      await this.pool.executionDriver(w).download(executionId(job), output, file);
    if (this.finishCancellation(job)) return;
    if (
      statSync(file).size !== output.size ||
      (await digest(file)) !== output.sha256
    )
      throw new TransferIntegrityError("Saved output checksum failed.");
    let metadata: Record<string, unknown>;
    if (image) {
      const m = await sharp(file).metadata();
      if (!m.width || !m.height || m.format !== "png")
        throw new TransferIntegrityError("Invalid image output.");
      await sharp(file).stats();
      metadata = { width: m.width, height: m.height };
    } else {
      const m = await probe(file);
      if (!m.has_video || !m.duration)
        throw new TransferIntegrityError("Invalid video output.");
      metadata = m;
    }
    if (this.get(job.id)?.worker?.quit_now) return;
    if (this.finishCancellation(job)) return;
    Object.assign(metadata, {
      ...(job.request.workflow==='image-to-image'?{runtime_profile:usesKlein(job.request)?KLEIN_PROFILE:QWEN_PROFILE,runtime_settings:usesKlein(job.request)?KLEIN_SETTINGS:QWEN_SETTINGS,source_asset_id:job.request.references?.find(r=>r.role==='source')?.asset_id,input_asset_ids:job.request.references?.map(r=>r.asset_id),...(job.request.output.aspect==='source'?{resolved_width:job.prepared?.[0]?.width,resolved_height:job.prepared?.[0]?.height}:{resolved_width:kleinCanvas(resolveDimensions('text-to-image',job.request.output.size,job.request.output.aspect)).width,resolved_height:kleinCanvas(resolveDimensions('text-to-image',job.request.output.size,job.request.output.aspect)).height})}:{}),
      job_id: job.id,
      mode: job.request.mode,
      mime_type: output.mime_type,
      size: output.size,
      sha256: output.sha256,
      worker_id: w.id,
      executor:localExecutor(w)?'local':'cloud',
      execution_profile:executionProfile(job.request),
      runtime_revision:localExecutor(w)?w.runtime_revision:undefined,
      execution_id:executionId(job),
    });
    this.db.transaction(() => {
      this.db
        .prepare("INSERT OR IGNORE INTO assets VALUES (?,?,?,?,?,?)")
        .run(
          id,
          image ? "image" : "video",
          image ? "Generated image" : "Generated video",
          path.relative(this.paths.data, file).split(path.sep).join("/"),
          JSON.stringify(metadata),
          job.created_at,
        );
      if (job.request.note)
        this.db
          .prepare("INSERT OR IGNORE INTO asset_notes VALUES (?,?,0)")
          .run(id, job.request.note);
      job.outputs = [id];
      job.state = "completed";
      job.error = null;
      job.recovery_blocked = false;
      job.metrics!.saved_at = new Date().toISOString();
      job.metrics!.elapsed_to_saved_seconds =
        (Date.now() - Date.parse(job.created_at)) / 1000;
      this.save(job);
    })();
    try {
      this.loras.markVerified(
        job.worker!.loras,
        job.id,
        "worker:" + w.worker_class,
      );
    } catch {
      /* Compatibility bookkeeping cannot invalidate a saved result. */
    }
  }
}
