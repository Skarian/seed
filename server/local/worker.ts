import type { LocalSetupService } from './setup.js';
import type Database from 'better-sqlite3';
import { beginAttempt, reservation, cancelIntent } from '../core/db.js';
import { offline } from '../worker/transport.js';
import { WorkerGate } from '../worker/gate.js';
import type { StudioPaths } from '../core/storage.js';
import type { Diagnostics } from '../core/diagnostics.js';
import { errorMessage } from '../core/http.js';
import { LocalRuntime, type StopOutcome } from './runtime.js';
import type { GenerationRequest } from '../../shared/contracts/generation.js';
import { Capabilities } from '../worker/contracts.js';
import { workerClassFor } from '../../shared/pool.js';
import { executionProfile, loraRoute } from '../../shared/workflows.js';
import { Loras } from '../loras/loras.js';
import * as local from './record.js';

type Db = Database.Database;
type Reservation = local.LocalWorkerRecord;
/** Everything LocalWorker uses of the engine; tests substitute their own. */
type Runtime = Omit<LocalRuntime, 'root'>;
/** Only this reservation may consume an asynchronous result; jobs can finish meanwhile. */
type Assignment = { held: () => boolean; update: (change: (value: Reservation) => void) => void };
const STOP_PENDING =
  'The local engine has not finished stopping. Retry in a moment, or restart Seed if it stays stuck.';

/** Owns the process and device. Open attempts supply the reservation. */
export class LocalWorker {
  readonly runtime: Runtime;
  private changing?: Promise<void>;
  private timer?: ReturnType<typeof setInterval>;
  private closing = false;
  private now: () => number;
  private preparingSince?: number;
  readonly gate: WorkerGate;
  private loras: Loras;
  private db: Db;
  private diagnostics?: Diagnostics;
  private reportedDamage = false;
  private localSetup?: Pick<LocalSetupService, 'start'>;
  constructor(
    db: Db,
    paths: StudioPaths,
    options: {
      localSetup?: Pick<LocalSetupService, 'start'>;
      runtime?: Runtime;
      now?: () => number;
      diagnostics?: Diagnostics;
    } = {},
  ) {
    this.db = db;
    this.localSetup = options.localSetup;
    this.now = options.now ?? Date.now;
    this.diagnostics = options.diagnostics;
    this.gate = new WorkerGate(db, this.now);
    this.loras = new Loras(paths);
    this.runtime = options.runtime ?? new LocalRuntime(paths);
    // Containment ended any engine from a previous coordinator.
    this.update(local.restarted);
  }
  /** The saved reservation. A damaged one reads as none, so it cannot stop startup or the pool. */
  get(): Reservation | null {
    const row = local.read(this.db);
    if (row && !row.record) this.reportDamage(row.id);
    return row?.record ?? null;
  }
  /** Records once, with metadata only, that the saved local worker record is damaged. */
  private reportDamage(id: string) {
    if (this.reportedDamage) return;
    this.reportedDamage = true;
    this.diagnostics?.event({
      category: 'worker',
      operation: 'local.damaged',
      worker_id: id,
      level: 'error',
      data: { message: 'The saved local worker record is damaged and was skipped.' },
    });
  }
  private update(change: (record: Reservation) => void) {
    const record = this.get();
    if (!record) return;
    change(record);
    local.save(this.db, record);
  }
  private requireStopped(outcome: StopOutcome) {
    if (outcome.outcome === 'stop_pending') {
      this.update((record) => local.attention(record, 'local_stop_pending', STOP_PENDING));
      throw Error(STOP_PENDING);
    }
  }
  private stopped() {
    this.update((record) => {
      const code = record.issue?.code ?? '';
      if (['local_stop_pending', 'local_runtime_failed'].includes(code)) delete record.issue;

      local.rest(record);
    });
  }
  /** The pinned source of each LoRA `request` selects; undefined where none matches. */
  private selectedSources(request: GenerationRequest) {
    if (!request.loras?.length) return [];
    const route = loraRoute(request),
      available = this.loras.manifestSources(workerClassFor(request.workflow));
    return request.loras.map((s) =>
      available.find((a) => a.route === route && a.id === s.id && a.revision === s.revision),
    );
  }
  supports(request: GenerationRequest) {
    if (this.selectedSources(request).some((source) => !source)) return false;
    return Boolean(this.get()?.workflows.includes(request.workflow));
  }
  async enable(enabled: boolean) {
    if (this.changing) throw Error('Wait for the local worker operation to finish.');
    let record = this.get();
    // Never replace a damaged record: it may name a job and attempt the GPU still holds.
    if (enabled && !record && local.read(this.db))
      throw Error(
        'The saved local worker record is damaged. Seed keeps it for review, so This PC cannot be enabled until it is repaired.',
      );
    if (enabled) {
      if (record?.issue?.code === 'local_stop_pending')
        throw Error('Wait for local shutdown to finish before enabling it.');
      const installed = await this.runtime.installation();
      if (!installed) throw Error('Finish local worker setup before enabling it.');
      record ??= local.create(installed, this.now());
      local.enable(record, installed, this.runtime.alive);
      this.gate.online(record.id);
      local.save(this.db, record);
    } else if (record) {
      record.enabled = false;
      record.paused = true;
      local.save(this.db, record);
      if (!record.current_job_id) await this.sleep();
    }
    return this.get();
  }
  claim(job: string, request: GenerationRequest): Reservation | null {
    if (this.closing || this.changing || !this.supports(request)) return null;
    return this.db.transaction(() => {
      const record = this.get();
      if (
        !record?.enabled ||
        record.paused ||
        !this.gate.healthy(record.id) ||
        record.current_job_id
      )
        return null;
      if (!['sleeping', 'ready'].includes(record.state)) return null;
      const sources = this.selectedSources(request);
      if (sources.some((source) => !source))
        throw Error('A selected LoRA source changed. Review the request before retrying.');
      record.adapter_sources = sources.filter((source) => source !== undefined);
      record.adapters_ready = !record.adapter_sources.length;
      delete record.adapter_download;
      record.worker_class = workerClassFor(request.workflow);
      record.profile = executionProfile(request);
      record.attempt_id = beginAttempt(this.db, job, record.id);
      record.current_job_id = job;
      if (!this.runtime.alive) delete record.session_id;
      record.ready = this.runtime.alive && !this.runtime.recovering && record.adapters_ready;
      const next = !record.adapters_ready ? 'preparing' : record.ready ? 'generating' : 'starting';
      local.move(record, next);
      delete record.idle_deadline;
      local.save(this.db, record);
      return record;
    })();
  }
  start() {
    this.timer = setInterval(() => void this.tick(), 1000);
    void this.tick();
  }
  async cancelPreparation(job: string) {
    if (this.get()?.current_job_id !== job) return;
    await this.runtime.cancelPreparation();
    await this.changing;
  }
  async tick() {
    if (this.closing || this.changing) return;
    const record = this.get();
    if (!record) return;
    this.runtime.keepAwake(Boolean(record.current_job_id));
    if (record.issue?.code === 'local_stop_pending' && !this.runtime.alive) this.stopped();
    if (this.get()?.issue || !this.gate.available(record.id)) return;
    if (!record.current_job_id && !this.gate.healthy(record.id)) this.gate.online(record.id);
    const sameAssignment = (value: Reservation) =>
      value.current_job_id === record.current_job_id && value.attempt_id === record.attempt_id;
    // Check `closing` before reading: a reply that settles after close must not touch the database.
    const assignment: Assignment = {
      held: () => {
        if (this.closing) return false;
        const current = this.get();
        return current !== null && sameAssignment(current);
      },
      update: (change) => {
        if (!this.closing) this.update((value) => sameAssignment(value) && change(value));
      },
    };
    const job = record.current_job_id;
    const task = this.gate
      .run(record.id, () => (job ? this.serve(record, job, assignment) : this.idle(record)))
      .catch((error: unknown) => {
        if (this.runtime.alive && offline(error) && assignment.held())
          return this.gate.defer(record.id, true);
        assignment.update((value) => {
          const kept = value.issue?.code === 'local_stop_pending' ? value.issue : undefined;
          const message = kept?.message ?? errorMessage(error);
          if (!kept && job && !record.ready && !this.runtime.alive) {
            this.gate.startFailed(record.id);
            if (!this.gate.down(record.id)) return;
          }
          local.attention(value, kept?.code ?? 'local_runtime_failed', message);
        });
      })
      .finally(() => {
        if (this.changing === task) this.changing = undefined;
      });
    this.changing = task;
    await task;
  }
  /** An engine nobody wants any more sleeps; so does a ready worker whose engine died. */
  private async idle(record: Reservation) {
    const idle = record.idle_deadline && Date.parse(record.idle_deadline) <= this.now();
    const unwanted = !record.enabled || record.paused || idle;
    if (this.runtime.alive ? unwanted : record.state === 'ready') await this.sleep();
  }
  /** Prepares adapters and the engine for the assigned job, then mirrors the engine's status. */
  private async serve(record: Reservation, job: string, assignment: Assignment) {
    const a = reservation(this.db, record.id);
    if (!a) return;
    const recovering = a.state !== 'starting' && (!this.runtime.alive || this.runtime.recovering);
    if (
      !recovering &&
      !record.adapters_ready &&
      record.adapter_sources?.length &&
      !(await this.prepareAdapters(record, job, assignment))
    )
      return;
    if (!this.runtime.alive || this.runtime.recovering !== recovering) {
      const installed = await this.runtime.installation();
      if (!installed || 'local-' + installed.gpu_uuid !== record.id) {
        assignment.update((value) => local.attention(value, 'local_gone', 'This PC needs setup.'));
        return;
      }
      try {
        await this.runtime.start(recovering);
      } catch (error) {
        if (!recovering) throw error;
        if (assignment.held()) this.gate.defer(record.id, true);
        return;
      }
      if (!assignment.held()) return;
      this.preparingSince = this.now();
    }
    if (recovering) return;
    await this.observe(record, assignment, a.state === 'starting');
  }
  private async observe(record: Reservation, assignment: Assignment, starting: boolean) {
    const status = await this.runtime.connection().status({ fresh: true });
    if (!assignment.held()) return;
    if (!status) {
      this.gate.defer(record.id, true);
      return starting ? this.stopEngine('worker_unreachable') : undefined;
    }
    if (status.protocol_version !== 3) {
      await this.stopEngine('worker_down');
      await this.localSetup?.start();

      assignment.update((value) =>
        local.attention(value, 'local_setup_required', 'Update required. Run setup again.'),
      );
      return;
    }
    if (status.terminal_error) return this.stopEngine();
    const loading = status.state === 'preparing';
    this.preparingSince = loading ? (this.preparingSince ?? this.now()) : undefined;
    if (this.preparingSince !== undefined && this.now() - this.preparingSince >= 180000) {
      await this.stopEngine('seed_stopped');
      if (starting) {
        this.gate.startFailed(record.id);
        const message = 'The engine failed to start three times.';
        if (this.gate.down(record.id))
          assignment.update((value) => local.attention(value, 'local_runtime_failed', message));
      }
      return;
    }
    if (!loading) {
      const capability = await this.runtime.connection().read('/comfy/capabilities', Capabilities);
      if (!assignment.held()) return;
      if (
        capability.engine_session_id !== status.engine_session_id ||
        capability.workspace_id !== status.workspace_id ||
        !capability.ready
      )
        throw Error('Local models or native kernels are not ready. Run setup again.');
      this.gate.online(record.id, status.engine_session_id ?? undefined);
    }
    assignment.update((value) => local.mirror(value, status, this.now()));
  }
  async stopEngine(reason?: string) {
    const id = this.get()?.attempt_id;
    if (id && reason)
      this.db.prepare('UPDATE job_attempts SET reason=? WHERE id=?').run(reason, id);
    this.requireStopped(await this.runtime.stop());
    this.stopped();
  }
  /** Downloads the selected LoRAs; false when the download failed or the assignment ended. */
  private async prepareAdapters(record: Reservation, job: string, assignment: Assignment) {
    const sources = record.adapter_sources ?? [];
    const abandoned = () =>
      this.closing || cancelIntent(this.db, job) || this.get()?.quit_mode === 'now';
    assignment.update((value) => {
      value.ready = false;
      local.move(value, 'preparing');
      value.current_activity = 'Preparing selected LoRAs';
    });
    try {
      const inventory = await this.runtime.prepareAdapters(sources, (progress) =>
        assignment.update((value) => {
          value.adapter_download = progress;
          value.current_activity = progress.phase;
        }),
      );
      const installed = sources.map(({ id, revision, route, name, sha256 }) => {
        const file = inventory.find((i) => i.sha256 === sha256 && i.routes.includes(route));
        if (!file) throw Error('The downloader did not verify every selected LoRA.');
        return { id, revision, route, name, filename: file.filename, sha256 };
      });
      assignment.update((value) => {
        const kept = value.installed_loras.filter((i) => !installed.some((n) => n.id === i.id));
        value.installed_loras = [...kept, ...installed];
        value.adapters_ready = true;
        delete value.adapter_download;
        delete value.current_activity;
      });
    } catch (error) {
      if (abandoned()) return false;
      const message = errorMessage(error);
      assignment.update((value) => local.attention(value, 'local_adapter_failed', message));
      return false;
    }
    return !abandoned() && assignment.held();
  }
  idleAfterAttempt(id: string) {
    this.update((record) => {
      if (record.id === id && !record.current_job_id) {
        const issue = record.issue;
        local.release(record, this.runtime.alive && !this.runtime.recovering, this.now());
        if (issue) local.attention(record, issue.code, issue.message);
      }
    });
  }
  async pause() {
    this.update((record) => {
      record.paused = true;
      record.quit_mode = 'finish';
    });
    if (!this.get()?.current_job_id) await this.sleep();
    return this.get();
  }
  async recover() {
    if (this.changing) throw Error('Wait for the local worker operation to finish.');
    const record = this.get();
    if (!record) return null;
    if (!record.issue) throw Error('This local worker does not need recovery.');
    // A failed LoRA download only needs preparing again; anything else restarts the engine.
    const adapters = record.issue?.code === 'local_adapter_failed';
    if (!adapters) this.requireStopped(await this.runtime.stop());
    this.update((value) => {
      delete value.issue;
      value.ready = false;
      this.gate.online(value.id);
      local.move(value, adapters && value.current_job_id ? 'preparing' : local.resting(value));
    });
    await this.tick();
    return this.get();
  }
  async cancelNow(cancel: (id: string) => void) {
    const record = this.get();
    if (!record) return null;
    this.update((value) => {
      value.paused = true;
      value.quit_mode = 'now';
      local.move(value, 'releasing');
    });
    cancel(record.id);
    await this.runtime.cancelPreparation();
    this.requireStopped(await this.runtime.stop());
    await this.changing;
    this.requireStopped(await this.runtime.stop());

    this.update((value) => {
      value.ready = false;
      local.move(value, 'disabled');
      delete value.session_id;
      delete value.issue;
    });
    return this.get();
  }
  async unload() {
    if (this.changing) throw Error('Wait for the local worker operation to finish.');
    await this.sleep();
    return this.get();
  }
  async sleep() {
    if (this.get()?.current_job_id) throw Error('The GPU is reserved while an attempt is running.');
    this.update((record) => {
      record.ready = false;
      local.move(record, 'releasing');
    });
    this.requireStopped(await this.runtime.stop());
    this.update(local.rest);
  }
  async close() {
    this.closing = true;
    clearInterval(this.timer);
    await this.runtime.close();
    this.stopped();
  }
}
