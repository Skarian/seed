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
import { fileDigest } from '../core/runtime.js';
import { probe as probeMedia, type Media } from '../library/media.js';
import { localExecutor, type ExecutionWorker } from '../pool/executors.js';
import { OutputManifest } from '../worker/contracts.js';
import { TransferIntegrityError } from '../worker/transfer.js';
import { matches } from '../core/storage.js';
import type { Loras } from '../loras/loras.js';
import type { WorkerPool } from '../pool/pool.js';
import { graphFor } from './graphs.js';
import { assignment, executionId, JobStore, type Job, type Receipt } from './store.js';
import { classify } from '../worker/transport.js';
import type { Attempt } from '../core/db.js';
import type { WorkerGate } from '../worker/gate.js';

class BeforePostCancelled extends Error {}
const WorkerOutput = OutputManifest.properties.outputs.items;
type Driver = ReturnType<WorkerPool['executionDriver']>;

/** Runs one attempt of a job on its worker, and settles the job from what the worker reports. */
export class JobRunner {
  private readonly store: JobStore;
  private readonly pool: WorkerPool;
  private readonly loras: Loras;
  private readonly media: Media;
  private startup: Set<string>;
  constructor(store: JobStore, media: Media, loras: Loras) {
    this.store = store;
    this.startup = new Set(
      store
        .openAttempts()
        .filter((a) => a.worker_id.startsWith('local-'))
        .map((a) => a.id),
    );
    this.pool = store.pool;
    this.media = media;
    this.loras = loras;
  }
  async execute(job: Job, a: Attempt) {
    const w = this.pool.executor(a.worker_id);
    if (!w || w.state === 'released' || w.issue?.code === 'local_gone')
      return this.store.change(job, a, 'lost', 'worker_gone');
    const local = localExecutor(w) ? this.pool.local : undefined;
    const gate = local?.gate ?? this.pool.gate;
    const cancelled = this.cancelled(job, a);
    if (cancelled && a.state === 'starting') {
      await local?.cancelPreparation(job.id);
      return this.store.change(job, a, 'cancelled');
    }
    if (gate.expired(w.id) && a.state !== 'saving')
      return this.store.change(job, a, cancelled ? 'cancelled' : 'lost', 'worker_unreachable');
    if (gate.down(w.id) && a.state !== 'saving')
      return this.store.change(job, a, 'lost', 'worker_gone');
    if (!cancelled && Number(a.retry_at) > gate.now()) return;
    await gate.run(w.id, async () => {
      try {
        if (local && !local.runtime.alive && !w.issue && a.state !== 'saving')
          return this.store.refreshProgress(job);
        if (a.state === 'starting') await this.dispatch(job, a, w, this.pool.executionDriver(w));
        else {
          if (local && !local.runtime.alive) await local.runtime.start(true);
          await this.advance(job, a, w, gate);
        }
        if ((gate.status(w.id)?.due ?? 0) <= gate.now()) gate.online(w.id, w.session_id);
      } catch (error) {
        await this.failed(job, a, w, gate, error);
      }
    });
  }
  private cancelled(job: Job, a: Attempt) {
    return (
      job.current_attempt_id !== a.id || this.store.cancelled(job.id) || !this.store.current(job)
    );
  }
  private async failed(job: Job, a: Attempt, w: ExecutionWorker, gate: WorkerGate, error: unknown) {
    if (this.store.stopped) return;
    if (error instanceof BeforePostCancelled) return this.store.change(job, a, 'cancelled');
    const outcome = classify(error, a.state === 'submitted');
    this.pool.diagnostics?.error('job.execute', error, { worker_id: w.id, job_id: job.id });
    if (a.state === 'saving') {
      if (this.finishCancellation(job, a)) return;
      if (outcome === 'worker_unreachable') gate.defer(w.id, true);
      this.store.db
        .prepare('UPDATE job_attempts SET reason=?,failures=failures+1,retry_at=? WHERE id=?')
        .run(outcome === 'storage' ? 'storage' : null, gate.retryAt(a.failures), a.id);
      return;
    }
    if (outcome === 'engine_crashed') return this.crash(job, a, w, gate);
    if (outcome === 'bug' || outcome === 'rejected') {
      if (a.state === 'submitted') {
        const record = await this.pool
          .executionDriver(w)
          .receipt(a.id)
          .catch(() => undefined);
        if (record === undefined) return gate.defer(w.id, true);
        if (record) return this.finish(job, a, w, record);
      }
      return this.store.change(
        job,
        a,
        'failed',
        outcome === 'rejected' ? 'rejected' : 'unknown',
        outcome !== 'rejected'
          ? 'The worker returned an unexpected result.'
          : 'The worker rejected these settings before generation.',
      );
    }

    gate.defer(w.id, outcome !== 'transient' || this.cancelled(job, a));
    if (localExecutor(w) && outcome === 'worker_unreachable') await this.pool.local?.stopEngine();
  }
  private async crash(job: Job, a: Attempt, w: ExecutionWorker, gate: WorkerGate) {
    const late = await this.pool
      .executionDriver(w)
      .receipt(a.id)
      .catch(() => undefined);
    if (late === undefined) return gate.defer(w.id, true);
    if (late?.manifest) return this.finish(job, a, w, late);
    if (localExecutor(w)) await this.pool.local?.stopEngine();
    else gate.restart(w.id, a.engine_session_id ?? w.session_id ?? '');
    this.store.change(job, a, 'lost', 'engine_crashed');
  }

  private async dispatch(job: Job, a: Attempt, w: ExecutionWorker, driver: Driver) {
    if (w.issue?.code === 'local_adapter_failed')
      return this.store.change(job, a, 'failed', 'rejected', w.issue.message);
    if (localExecutor(w) && w.issue) return this.store.change(job, a, 'lost', 'worker_gone');
    if (!w.ready) return this.store.refreshProgress(job);
    const attempt = a.id;
    const controller = new AbortController();
    this.store.uploads.set(job.id, controller);
    try {
      for (const ref of job.prepared ?? []) {
        await driver.upload(attempt, ref.file, ref.filename, controller.signal);
        if (ref.audio_file && ref.audio_filename)
          await driver.upload(attempt, ref.audio_file, ref.audio_filename, controller.signal);
      }
    } catch (error) {
      if (controller.signal.aborted) throw new BeforePostCancelled();
      throw error;
    } finally {
      this.store.uploads.delete(job.id);
    }
    if (this.store.stopped) return;
    if (this.cancelled(job, a)) return this.store.change(job, a, 'cancelled');
    const loras = [];
    for (const l of assignment(job).loras) {
      const installed = w.installed_loras.find(
        (i) => i.id === l.id && i.revision === l.revision && i.route === loraRoute(job.request),
      );
      if (!installed)
        return this.store.change(
          job,
          a,
          'failed',
          'rejected',
          'The requested adapters are unavailable.',
        );
      loras.push({
        filename: installed.filename,
        sha256: installed.sha256,
        strength_model: l.scale,
      });
    }
    const hardware = hardwareProfile(w.gpu);
    assignment(job).graph = graphFor(job.request, attempt, job.seed, loras, job.prepared, hardware);
    assignment(job).submission = { route: loraRoute(job.request), loras };
    if (job.metrics) job.metrics.submitted_at = new Date().toISOString();
    a.engine_session_id = w.session_id ?? null;
    this.store.change(job, a, 'submitted');
    await this.submit(job, a, w, driver);
  }
  private async submit(job: Job, a: Attempt, w: ExecutionWorker, driver: Driver) {
    const { graph, submission } = assignment(job);
    if (!graph || !submission)
      throw new TransferIntegrityError('The original submission is unavailable.');
    await driver.submit(
      { prompt_id: a.id, prompt: graph, ...submission },
      {
        beforePost: () => {
          if (this.store.stopped || this.cancelled(job, a)) throw new BeforePostCancelled();
        },
      },
    );
    if (this.store.stopped) return;
    this.store.change(job, a, 'running');
    const record = await driver.receipt(a.id);
    if (record?.manifest) return this.finish(job, a, w, record);
    if (this.cancelled(job, a)) return this.cancelEngine(job, a, driver);
  }
  private async advance(job: Job, a: Attempt, w: ExecutionWorker, gate: WorkerGate) {
    const driver = this.pool.executionDriver(w);

    const record = job.worker?.receipt?.manifest ? job.worker.receipt : await driver.receipt(a.id);
    if (record?.manifest) return this.finish(job, a, w, record);
    if (a.state === 'saving') throw new TransferIntegrityError('Waiting for the saved manifest.');
    const local = localExecutor(w) ? this.pool.local : undefined;
    if (local?.runtime.recovering)
      return this.store.change(
        job,
        a,
        this.cancelled(job, a) ? 'cancelled' : 'lost',
        this.startup.has(a.id) ? 'seed_restart' : 'engine_crashed',
      );
    await this.observeSession(job, a, w, driver, record, gate);
  }
  private async cancelEngine(job: Job, a: Attempt, driver: Driver) {
    if ((await driver.cancel(a.id)) === 'cancelling') return;
    this.store.change(job, a, 'cancelled');
    const late = await driver.receipt(a.id).catch(() => null);
    if (late?.manifest_digest) this.ack(driver, a.id, late.manifest_digest);
  }
  private async observeSession(
    job: Job,
    a: Attempt,
    w: ExecutionWorker,
    driver: Driver,
    record: Receipt | null,
    gate: WorkerGate,
  ) {
    const probe = await driver.probe();
    const accepted = record?.submission?.engine_session_id ?? a.engine_session_id;
    if (probe.terminal_error) return this.crash(job, a, w, gate);
    if (probe.session_id === null) {
      if (a.null_since !== null && gate.now() - a.null_since >= 180000)
        return this.crash(job, a, w, gate);
      this.store.db
        .prepare('UPDATE job_attempts SET null_since=coalesce(null_since,?) WHERE id=?')
        .run(gate.now(), a.id);
      return;
    }
    this.store.db
      .prepare('UPDATE job_attempts SET null_since=NULL WHERE id=? AND null_since IS NOT NULL')
      .run(a.id);
    if (this.cancelled(job, a)) return this.cancelEngine(job, a, driver);
    if ((record || a.state === 'running') && accepted && probe.session_id !== accepted) {
      const late = await driver.receipt(a.id);
      if (late?.manifest) return this.finish(job, a, w, late);
      return this.store.change(
        job,
        a,
        'lost',
        this.startup.has(a.id) ? 'seed_restart' : 'engine_crashed',
      );
    }
    this.startup.delete(a.id);
    if (!record && a.state === 'submitted') {
      if (probe.state !== 'ready') {
        gate.defer(w.id, false);
        return;
      }
      w.session_id = probe.session_id;
      a.engine_session_id = probe.session_id;
      return this.submit(job, a, w, driver);
    }
    a.engine_session_id = accepted;
    if (a.state === 'submitted') this.store.change(job, a, 'running');
    else this.store.refreshProgress(job);
  }
  private async finish(job: Job, a: Attempt, w: ExecutionWorker, record: Receipt) {
    const { manifest, manifest_digest } = record;
    if (!manifest) return this.store.change(job, a, 'running');
    const error = manifest.error;
    if (this.cancelled(job, a)) this.store.change(job, a, 'cancelled');
    else if (job.state === 'completed' || job.state === 'failed')
      this.store.change(job, a, job.state === 'completed' ? 'succeeded' : 'failed');
    else if (manifest.state === 'completed') {
      if (manifest_digest) assignment(job).receipt = record;
      if (a.state !== 'saving') this.store.change(job, a, 'saving');
      if (!manifest_digest) throw new TransferIntegrityError('Missing manifest digest.');
      await this.retrieve(job, a, w, manifest.outputs);
    } else if (
      manifest.state === 'cancelled' ||
      (error && typeof error === 'object' && error.code === 'interrupted')
    )
      this.store.change(job, a, 'lost', 'engine_stopped');
    else {
      const reason = typeof error === 'object' ? error : null;
      this.store.change(
        job,
        a,
        'failed',
        reason?.code ?? 'unknown',
        reason?.message ?? 'The worker could not generate this output.',
      );
    }
    if (manifest_digest) this.ack(this.pool.executionDriver(w), a.id, manifest_digest);
  }
  private ack(driver: Driver, id: string, digest: string) {
    void driver.acknowledge(id, digest).catch(() => {});
  }
  private outputFile(job: Job) {
    const extension = isVideoWorkflow(job.request.workflow) ? '.mp4' : '.png';
    return path.join(this.media.paths.data, 'media/outputs', executionId(job) + '-0' + extension);
  }
  private finishCancellation(job: Job, a: Attempt) {
    if (!this.cancelled(job, a)) return false;
    this.store.change(job, a, 'cancelled');
    const file = this.outputFile(job);
    for (const target of [file, file + '.part']) {
      try {
        rmSync(target, { force: true });
      } catch (error) {
        const context = { job_id: job.id, worker_id: job.worker?.id };
        this.pool.diagnostics?.error('job.cancel_cleanup', error, context);
      }
    }
    return true;
  }
  private async retrieve(job: Job, a: Attempt, w: ExecutionWorker, outputs: unknown[]) {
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
    const intact = async () =>
      statSync(file).size === output.size && (await fileDigest(file)) === output.sha256;
    if (!existsSync(file) || !(await intact()))
      await this.pool.executionDriver(w).download(executionId(job), output, file);
    if (this.finishCancellation(job, a)) return;
    if (!(await intact())) throw new TransferIntegrityError('Saved output checksum failed.');
    const media = await (image ? verifyImage(file) : verifyVideo(file)).catch((cause: unknown) => {
      throw new TransferIntegrityError('Output verification failed.', { cause });
    });
    if (this.finishCancellation(job, a)) return;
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
    if (this.finishCancellation(job, a)) return;
    const id = job.id + '-0';
    const kind = image ? 'image' : 'video';
    this.store.publish(job, a, id, kind, relative, { ...media, ...outputMetadata(job, w, output) });
    void this.media.previews.warm(id, relative, kind);
    try {
      this.loras.markVerified(assignment(job).loras, job.id, 'worker:' + w.worker_class);
    } catch {
      /* LoRA verification bookkeeping cannot invalidate a saved result. */
    }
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
  const m = await probeMedia(file);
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
