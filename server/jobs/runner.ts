// Runs one job on its worker: upload, submit, follow the receipt and save the output.
import { existsSync, rmSync, statSync } from 'node:fs';
import path from 'node:path';
import sharp from 'sharp';
import {
  executionProfile,
  executionRoute,
  isVideoWorkflow,
  loraRoute,
  QWEN_PROFILE,
  QWEN_SETTINGS,
} from '../../shared/workflows.js';
import { nextProgress } from '../../shared/generation-progress.js';
import { hardwareProfile } from '../core/hardware.js';
import { fileDigest as digest } from '../core/runtime.js';
import { probe } from '../library/media.js';
import { localExecutor, type ExecutionWorker } from '../pool/executors.js';
import type { WorkerOutput, WorkerReceipt } from '../worker/contracts.js';
import { TransferIntegrityError, WorkerHttpError } from '../worker/transfer.js';
import { graphFor } from './graphs.js';
import { assignment, executionId, JobStore, move, terminal, type Job } from './store.js';

type Manifest = NonNullable<WorkerReceipt['manifest']>;
type Driver = ReturnType<JobStore['pool']['executionDriver']>;

export class JobRunner extends JobStore {
  protected stopped = false;
  protected inFlight = new Map<string, { task: Promise<void>; recovery: boolean }>();
  isInFlight(id: string) {
    return this.inFlight.has(id);
  }
  protected track(id: string, action: () => Promise<void>, recovery = false) {
    // Reserve before action's first await; an older task cannot delete its successor.
    const task = Promise.resolve()
      .then(action)
      .catch((error: unknown) => {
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
  protected submission(job: Job) {
    if (!job.worker?.graph || !job.worker.submission)
      throw Error('The original submission is unavailable.');
    return { prompt_id: executionId(job), prompt: job.worker.graph, ...job.worker.submission };
  }
  protected async dispatch(job: Job, w: ExecutionWorker) {
    const driver = this.pool.executionDriver(w),
      attempt = executionId(job);
    if (this.cancelled(job.id)) return this.settle(job, 'cancelled', undefined, true);
    for (const ref of job.prepared ?? []) {
      await driver.upload(attempt, ref.file, ref.filename);
      if (ref.audio_file && ref.audio_filename)
        await driver.upload(attempt, ref.audio_file, ref.audio_filename);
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
  /** Follows the job's receipt: waits while it runs, then saves or settles its result. */
  protected async advance(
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
    const { manifest, manifest_digest } = record;
    if (!manifest) return this.awaitManifest(job, w, driver, record, engineSession);
    if (this.engineStopped(job, w, manifest)) return;
    if (!manifest_digest) throw new TransferIntegrityError('Unexpected worker receipt.');
    delete assignment(job).interruption;
    assignment(job).receipt = record;
    // A cancelled job still acknowledges its receipt below, but never publishes an output.
    if (!this.finishCancellation(job)) await this.finish(job, w, manifest);
    if (this.get(job.id)?.worker?.quit_now) return;
    this.finishCancellation(job);
    await driver.acknowledge(attempt, manifest_digest);
    assignment(job).acknowledged = true;
    this.save(job);
    this.pool.complete(job.id);
  }
  /**
   * An unrequested local cancellation is an engine stop. The attempt stays
   * unacknowledged, so that it is preserved for explicit recovery.
   */
  private engineStopped(job: Job, w: ExecutionWorker, manifest: Manifest) {
    if (!localExecutor(w) || manifest.state !== 'cancelled' || this.cancelled(job.id)) return false;
    if (w.quit_mode === 'now') return false;
    assignment(job).interruption = 'engine_interrupted';
    job.error =
      'The local engine stopped without a cancellation request. The prior attempt and any output files are preserved. Retry on This PC after recovery.';
    this.settle(job, 'needs_attention');
    return true;
  }
  /** An accepted request without a result: still running, or lost with its engine. */
  private async awaitManifest(
    job: Job,
    w: ExecutionWorker,
    driver: Driver,
    record: WorkerReceipt,
    engineSession?: string | null,
  ) {
    // A recorded acceptance from a dead engine is not an executing request.
    // Never infer a crash merely from an idle observation of the same engine.
    const accepted = record.submission?.engine_session_id;
    const session =
      accepted && driver.probe && engineSession === undefined
        ? (await driver.probe()).session_id
        : engineSession;
    if (accepted && session === null && !assignment(job).interruption) {
      job.error =
        'The worker has a receipt, but its engine is not ready. View the worker while Seed continues checking for a result.';
      return this.settle(job, 'needs_attention');
    }
    if (assignment(job).interruption || (session && accepted && session !== accepted)) {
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
    this.save(job);
  }
  private async finish(job: Job, w: ExecutionWorker, manifest: Manifest) {
    if (manifest.state === 'completed') {
      if (!job.outputs.length) await this.retrieve(job, w, manifest.outputs);
      return;
    }
    const failed = manifest.state === 'failed';
    move(job, manifest.state);
    if (failed)
      this.pool.diagnostics?.event({
        category: 'worker',
        operation: 'generation.failed',
        worker_id: w.id,
        level: 'error',
        data: { job_id: job.id, error: manifest.error },
      });
    job.error = failed
      ? 'The worker could not generate this output. Review the request or reconnect the worker.'
      : null;
    this.save(job);
  }
  private outputFile(job: Job) {
    const extension = isVideoWorkflow(job.request.workflow) ? '.mp4' : '.png';
    return path.join(this.paths.data, 'media/outputs', job.id + '-0' + extension);
  }
  protected finishCancellation(job: Job) {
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
  private async retrieve(job: Job, w: ExecutionWorker, outputs: WorkerOutput[]) {
    const image = !isVideoWorkflow(job.request.workflow),
      [output] = outputs;
    if (
      !output ||
      outputs.length !== 1 ||
      output.id !== '0' ||
      output.mime_type !== (image ? 'image/png' : 'video/mp4')
    )
      throw new TransferIntegrityError('Unexpected worker output.');
    const file = this.outputFile(job);
    this.settle(job, 'copying');
    this.pool.saving(job.id);
    const intact = async () =>
      statSync(file).size === output.size && (await digest(file)) === output.sha256;
    if (!existsSync(file) || !(await intact()))
      await this.pool.executionDriver(w).download(executionId(job), output, file);
    if (this.finishCancellation(job)) return;
    if (!(await intact())) throw new TransferIntegrityError('Saved output checksum failed.');
    const media = image ? await verifyImage(file) : await verifyVideo(file);
    if (this.get(job.id)?.worker?.quit_now || this.finishCancellation(job)) return;
    this.publish(job, w, file, { ...media, ...outputMetadata(job, w, output) });
    try {
      this.loras.markVerified(assignment(job).loras, job.id, 'worker:' + w.worker_class);
    } catch {
      /* LoRA verification bookkeeping cannot invalidate a saved result. */
    }
  }
  /** Adds the saved output to the Library and completes the job, in one transaction. */
  private publish(job: Job, w: ExecutionWorker, file: string, metadata: object) {
    const id = job.id + '-0';
    this.db.transaction(() => {
      const kind = isVideoWorkflow(job.request.workflow) ? 'video' : 'image',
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
  }
}

async function verifyImage(file: string) {
  const m = await sharp(file).metadata();
  if (!m.width || !m.height || m.format !== 'png')
    throw new TransferIntegrityError('Invalid image output.');
  await sharp(file).stats();
  return { width: m.width, height: m.height };
}
async function verifyVideo(file: string) {
  const m = await probe(file);
  if (!m.has_video || !m.duration) throw new TransferIntegrityError('Invalid video output.');
  return m;
}
/** How an output was made, saved with it in the Library. */
function outputMetadata(job: Job, w: ExecutionWorker, output: WorkerOutput) {
  const edit =
    job.request.workflow === 'image-to-image'
      ? {
          runtime_profile: QWEN_PROFILE,
          runtime_settings: QWEN_SETTINGS,
          source_asset_id: job.request.references?.find((r) => r.role === 'source')?.asset_id,
          input_asset_ids: job.request.references?.map((r) => r.asset_id),
          resolved_width: job.prepared?.[0]?.width,
          resolved_height: job.prepared?.[0]?.height,
        }
      : {};
  return {
    ...edit,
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
  };
}
