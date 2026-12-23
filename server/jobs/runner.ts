// Runs one job on its worker: upload, submit, follow the receipt and save the output.
import { saveAgentFile } from './agent-files.js';
import { existsSync, rmSync, statSync } from 'node:fs';
import path from 'node:path';
import sharp from 'sharp';
import type { Static } from 'typebox';
import {
  executionProfile,
  isVideoWorkflow,
  loraRoute,
  H3_EDIT_PROFILE,
  H3_EDIT_SETTINGS,
} from '../../shared/workflows.js';
import { hardwareProfile } from '../../shared/hardware.js';
import { fileDigest as digest } from '../core/runtime.js';
import { probe, type Media } from '../library/media.js';
import { localExecutor, type ExecutionWorker } from '../pool/executors.js';
import { OutputManifest, type WorkerReceipt } from '../worker/contracts.js';
import { actionableTransfer, TransferIntegrityError, WorkerHttpError } from '../worker/transfer.js';
import { matches } from '../core/storage.js';
import type { Loras } from '../loras/loras.js';
import type { WorkerPool } from '../pool/pool.js';
import { graphFor } from './graphs.js';
import {
  assignment,
  executionId,
  JobStore,
  move,
  terminal,
  type Job,
  type Receipt,
} from './store.js';

type Manifest = NonNullable<Receipt['manifest']>;
const WorkerOutput = OutputManifest.properties.outputs.items;
type Driver = ReturnType<WorkerPool['executionDriver']>;

/** Runs one attempt of a job on its worker, and settles the job from what the worker reports. */
export class JobRunner {
  private readonly store: JobStore;
  private readonly pool: WorkerPool;
  private readonly loras: Loras;
  private readonly media: Media;
  constructor(store: JobStore, media: Media, loras: Loras) {
    this.store = store;
    this.pool = store.pool;
    this.media = media;
    this.loras = loras;
  }
  async execute(job: Job, worker: ExecutionWorker) {
    try {
      if (localExecutor(worker) && worker.interrupted) {
        const record = await this.pool.executionDriver(worker).receipt(executionId(job));
        if (record?.manifest) return await this.advance(job, worker, record);
        if (this.store.cancelled(job.id) || worker.quit_mode === 'now')
          return this.store.settle(job, 'cancelled', null, true);
        job.error =
          'The local engine was interrupted. Saved output recovery was checked. Retry on This PC when you are ready; generation will not restart automatically.';
        return this.store.settle(job, 'needs_attention');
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
    if (this.store.stopped) return;
    if (job.worker?.receipt?.manifest && this.finishCancellation(job)) return;
    if (this.retained(job, error)) return this.store.save(job);
    if (localExecutor(worker) && worker.interrupted) {
      move(job, 'needs_attention');
      job.error =
        'Local recovery needs attention. Check the worker card for This PC and retry recovery.';
    } else if (job.submission_pending) {
      move(job, 'needs_attention');
      job.error =
        'The worker has not confirmed this submission. Seed will check its receipt without generating it twice.';
    } else {
      job.error = localExecutor(worker)
        ? 'Cannot reach This PC. Check its worker card for recovery options.'
        : 'Cannot reach the assigned worker. Reconnect it or quit the rental; no replacement worker will be rented automatically.';
    }
    this.store.save(job);
  }
  /** A completed output that could not be saved stays on the worker for a later retry. */
  retained(job: Job, error: unknown) {
    if (job.worker?.receipt?.manifest?.state !== 'completed') return false;
    job.recovery_blocked = actionableTransfer(error);
    job.error =
      'The output is retained on the worker. Retry saving after checking local storage or reconnecting.';
    return true;
  }
  submission(job: Job) {
    if (!job.worker?.graph || !job.worker.submission)
      throw Error('The original submission is unavailable.');
    return { prompt_id: executionId(job), prompt: job.worker.graph, ...job.worker.submission };
  }
  private async dispatch(job: Job, w: ExecutionWorker) {
    const driver = this.pool.executionDriver(w),
      attempt = executionId(job);
    if (this.store.cancelled(job.id)) return this.store.settle(job, 'cancelled', undefined, true);
    this.store.refreshProgress(job);
    for (const ref of job.prepared ?? []) {
      await driver.upload(attempt, ref.file, ref.filename);
      if (ref.audio_file && ref.audio_filename)
        await driver.upload(attempt, ref.audio_file, ref.audio_filename);
    }
    if (this.store.stopped || this.store.get(job.id)?.worker?.quit_now) return;
    if (this.store.cancelled(job.id)) return this.store.settle(job, 'cancelled', undefined, true);
    const loras = assignment(job).loras.map((l) => {
      const installed = w.installed_loras.find(
        (i) => i.id === l.id && i.revision === l.revision && i.route === loraRoute(job.request),
      );
      if (!installed) throw Error('The assigned worker is missing a selected adapter.');
      return { filename: installed.filename, sha256: installed.sha256, strength_model: l.scale };
    });
    const hardware = hardwareProfile(w.gpu);
    assignment(job).graph = graphFor(job.request, attempt, job.seed, loras, job.prepared, hardware);
    assignment(job).submission = { route: loraRoute(job.request), loras };
    job.submission_pending = true;
    if (job.metrics) job.metrics.submitted_at = new Date().toISOString();
    this.store.settle(job, 'submitting');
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
        return this.store.settle(job, 'failed', undefined, true);
      }
      throw error;
    }
    assignment(job).submitted = true;
    job.submission_pending = false;
    this.store.settle(job, 'running');
    await this.advance(job, w);
  }
  /** Follows the job's receipt: waits while it runs, then saves or settles its result. */
  async advance(
    job: Job,
    w: ExecutionWorker,
    found?: WorkerReceipt,
    engineSession?: string | null,
  ) {
    const driver = this.pool.executionDriver(w),
      attempt = executionId(job);
    if (job.worker?.quit_now || this.store.get(job.id)?.worker?.quit_now) return;
    if (this.store.cancelled(job.id) && !terminal.includes(job.state)) await driver.cancel(attempt);
    const record = found ?? assignment(job).receipt ?? (await driver.receipt(attempt));
    if (!record) {
      job.error =
        'The worker has no receipt for this request. Retry checks the worker and safely resubmits the original request if needed.';
      return this.store.settle(job, 'needs_attention');
    }
    assignment(job).submitted = true;
    job.submission_pending = false;
    const { manifest, manifest_digest } = record;
    if (!manifest) return this.awaitManifest(job, w, driver, record, engineSession);
    if (this.engineStopped(job, w, manifest)) return;
    delete assignment(job).interruption;
    assignment(job).receipt = {
      ...record,
      manifest: { state: manifest.state, outputs: manifest.outputs },
    };
    // Saved with the receipt, so that a completed output stays retained for Retry save.
    if (!manifest_digest) throw new TransferIntegrityError('Unexpected worker receipt.');
    // A cancelled job still acknowledges its receipt below, but never publishes an output.
    if (!this.finishCancellation(job)) await this.finish(job, w, manifest);
    if (this.store.get(job.id)?.worker?.quit_now) return;
    this.finishCancellation(job);
    await driver.acknowledge(attempt, manifest_digest);
    assignment(job).acknowledged = true;
    this.store.save(job);
    this.pool.complete(job.id);
  }
  /**
   * An unrequested local cancellation is an engine stop. The attempt stays
   * unacknowledged, so that it is preserved for explicit recovery.
   */
  private engineStopped(job: Job, w: ExecutionWorker, manifest: Manifest) {
    if (!localExecutor(w) || manifest.state !== 'cancelled' || this.store.cancelled(job.id))
      return false;
    if (w.quit_mode === 'now') return false;
    assignment(job).interruption = 'engine_interrupted';
    job.error =
      'The local engine stopped without a cancellation request. The prior attempt and any output files are preserved. Retry on This PC after recovery.';
    this.store.settle(job, 'needs_attention');
    return true;
  }
  /** An accepted request without a result: still running, or lost with its engine. */
  private async awaitManifest(
    job: Job,
    w: ExecutionWorker,
    driver: Driver,
    record: Receipt,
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
      return this.store.settle(job, 'needs_attention');
    }
    if (assignment(job).interruption || (session && accepted && session !== accepted)) {
      assignment(job).interruption = 'engine_interrupted';
      job.error =
        'The worker restarted after accepting this request, before saving a result. Automatic replay is unsafe; view the worker to reconnect or quit.';
      return this.store.settle(job, 'needs_attention');
    }
    move(job, this.store.cancelled(job.id) ? 'cancel_requested' : 'running');
    job.error = null;
    this.store.save(job);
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
        data: {
          job_id: job.id,
          error:
            matches(OutputManifest.properties.error, manifest.error) &&
            manifest.error &&
            typeof manifest.error !== 'string'
              ? manifest.error.code
              : 'unknown',
        },
      });
    job.error = failed
      ? 'The worker could not generate this output. Review the request or reconnect the worker.'
      : null;
    this.store.save(job);
  }
  private outputFile(job: Job) {
    const extension = isVideoWorkflow(job.request.workflow) ? '.mp4' : '.png';
    return path.join(this.media.paths.data, 'media/outputs', job.id + '-0' + extension);
  }
  private finishCancellation(job: Job) {
    if (!this.store.cancelled(job.id) || job.outputs.length) return false;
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
    this.store.save(job);
    return true;
  }
  private async retrieve(job: Job, w: ExecutionWorker, outputs: unknown[]) {
    const image = !isVideoWorkflow(job.request.workflow),
      [output] = outputs;
    if (
      !matches(WorkerOutput, output) ||
      outputs.length !== 1 ||
      output.id !== '0' ||
      output.mime_type !== (image ? 'image/png' : 'video/mp4')
    )
      throw new TransferIntegrityError('Unexpected worker output.');
    const file = this.outputFile(job);
    this.store.settle(job, 'copying');
    this.pool.saving(job.id);
    const intact = async () =>
      statSync(file).size === output.size && (await digest(file)) === output.sha256;
    if (!existsSync(file) || !(await intact()))
      await this.pool.executionDriver(w).download(executionId(job), output, file);
    if (this.finishCancellation(job)) return;
    if (!(await intact())) throw new TransferIntegrityError('Saved output checksum failed.');
    const media = image ? await verifyImage(file) : await verifyVideo(file);
    if (this.store.get(job.id)?.worker?.quit_now || this.finishCancellation(job)) return;
    const relative = path.relative(this.media.paths.data, file).split(path.sep).join('/');
    // A missing or unwritable save_to must not lose the result; status reports the failed copy.
    if (job.agent && !job.agent.file)
      job.agent.file = await saveAgentFile(this.media.paths, job.agent.directory, {
        file,
        id: job.id,
      }).catch((error: unknown) => {
        this.pool.diagnostics?.error('job.agent_save', error, { job_id: job.id });
        return undefined;
      });
    this.publish(job, w, relative, { ...media, ...outputMetadata(job, w, output) });
    try {
      this.loras.markVerified(assignment(job).loras, job.id, 'worker:' + w.worker_class);
    } catch {
      /* LoRA verification bookkeeping cannot invalidate a saved result. */
    }
  }
  /** Adds the saved output to the Library and completes the job, in one transaction. */
  private publish(job: Job, w: ExecutionWorker, relative: string, metadata: object) {
    const id = job.id + '-0';
    const kind = isVideoWorkflow(job.request.workflow) ? 'video' : 'image';
    this.store.db.transaction(() => {
      this.store.db
        .prepare('INSERT OR IGNORE INTO assets VALUES (?,?,?,?,?,?)')
        .run(id, kind, 'Generated ' + kind, relative, JSON.stringify(metadata), job.created_at);
      const { note } = job.request;
      if (note)
        this.store.db.prepare('INSERT OR IGNORE INTO asset_notes VALUES (?,?,0)').run(id, note);
      job.outputs = [id];
      job.recovery_blocked = false;
      if (job.metrics) {
        job.metrics.saved_at = new Date().toISOString();
        job.metrics.elapsed_to_saved_seconds = (Date.now() - Date.parse(job.created_at)) / 1000;
      }
      this.store.settle(job, 'completed', null);
    })();
    // Cache work must not delay acknowledgement of the saved output.
    void this.media.previews.warm(id, relative, kind);
  }
}

async function verifyImage(file: string) {
  const m = await sharp(file).metadata();
  if (!m.width || !m.height || m.format !== 'png')
    throw new TransferIntegrityError('Invalid image output.');
  const {
    dominant: { r, g, b },
  } = await sharp(file).stats();
  return { width: m.width, height: m.height, dominant_color: `rgb(${r},${g},${b})` };
}
async function verifyVideo(file: string) {
  const m = await probe(file);
  if (!m.has_video || !m.duration) throw new TransferIntegrityError('Invalid video output.');
  return m;
}
/** How an output was made, saved with it in the Library. */
function outputMetadata(job: Job, w: ExecutionWorker, output: Static<typeof WorkerOutput>) {
  const edit =
    job.request.workflow === 'image-to-image'
      ? {
          runtime_profile: H3_EDIT_PROFILE,
          runtime_settings: H3_EDIT_SETTINGS,
          source_asset_id: job.request.references?.find((r) => r.role === 'source')?.asset_id,
          input_asset_ids: job.request.references?.map((r) => r.asset_id),
          resolved_width: job.prepared?.[0]?.width,
          resolved_height: job.prepared?.[0]?.height,
        }
      : {};
  return {
    ...edit,
    agent: job.agent ? 'output' : undefined,
    prompt: job.request.prompt,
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
