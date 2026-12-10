import type Database from 'better-sqlite3';
import { existsSync, readdirSync } from 'node:fs';
import path from 'node:path';
import { Type } from 'typebox';
import { Value } from 'typebox/value';
import type { StudioPaths } from '../core/storage.js';
import { Nullable } from '../../shared/contracts/common.js';
import { LocalRuntime, type StopOutcome } from './runtime.js';
import type { GenerationRequest } from '../requests/workflows.js';
import type { WorkerStatus } from '../worker/connection.js';
import { executionProfile, loraRoute } from '../../shared/workflows.js';
import { Loras } from '../loras/loras.js';
import type { LoraSourceManifest } from '../../shared/loras.js';
import { attention, enable, mirror, move, newLocalRecord, release, rest } from './record.js';
import { readLocalRecord, recordAttempt, restarted, resting, retryAttempt } from './record.js';
import { saveLocalRecord, type LocalWorkerRecord } from './record.js';

export { localTransitions, type LocalWorkerRecord } from './record.js';
/** Everything LocalWorker uses of the engine; tests substitute their own. */
type Runtime = Omit<LocalRuntime, 'root'>;
/** Only this reservation may consume an asynchronous result; jobs can finish meanwhile. */
type Assignment = {
  held: () => boolean;
  update: (change: (value: LocalWorkerRecord) => void) => void;
};
const Capabilities = Type.Object({
  engine_session_id: Type.Optional(Nullable(Type.String())),
  workspace_id: Type.Optional(Type.String()),
  ready: Type.Optional(Type.Boolean()),
  hardware: Type.Optional(Type.Object({ error: Type.Optional(Nullable(Type.String())) })),
});
const failure = (error: unknown, fallback: string) =>
  error instanceof Error ? error.message : fallback;
/** Whether job `id` has a recorded cancellation intent. */
export const cancelIntent = (db: Database.Database, id: string) =>
  Boolean(db.prepare('SELECT id FROM job_cancel_intents WHERE id=?').get(id));
const STOP_PENDING =
  'The local engine has not finished stopping. Retry in a moment, or restart Seed if it stays stuck.';

/** One durable GPU reservation, held through output acknowledgement. */
export class LocalWorker {
  readonly runtime: Runtime;
  private changing?: Promise<void>;
  private timer?: ReturnType<typeof setInterval>;
  private closing = false;
  private now: () => number;
  private preparingSince?: number;
  private unreachableSince?: number;
  private loras: Loras;
  private db: Database.Database;
  constructor(
    db: Database.Database,
    paths: StudioPaths,
    options: { runtime?: Runtime; now?: () => number } = {},
  ) {
    this.db = db;
    this.now = options.now ?? Date.now;
    this.loras = new Loras(paths);
    this.runtime = options.runtime ?? new LocalRuntime(paths);
    const record = this.get();
    if (record) {
      // Containment ended any engine from a previous coordinator.
      restarted(record);
      saveLocalRecord(this.db, record);
    }
  }
  get(): LocalWorkerRecord | null {
    return readLocalRecord(this.db);
  }
  private update(change: (record: LocalWorkerRecord) => void) {
    const record = this.get();
    if (!record) return;
    change(record);
    saveLocalRecord(this.db, record);
  }
  private requireStopped(outcome: StopOutcome) {
    if (outcome.outcome === 'stop_pending') {
      this.update((record) => attention(record, 'local_stop_pending', STOP_PENDING));
      throw Error(STOP_PENDING);
    }
  }
  private stopped() {
    this.update((record) => {
      const code = record.issue?.code ?? '';
      if (['local_stop_pending', 'local_runtime_failed'].includes(code)) delete record.issue;
      record.interrupted = Boolean(record.current_job_id);
      rest(record);
    });
  }
  /** The pinned source of each LoRA `request` selects; undefined where none matches. */
  private selectedSources(request: GenerationRequest) {
    if (!request.loras?.length) return [];
    const route = loraRoute(request),
      available = this.loras.manifestSources(route === 'image' ? 'image' : 'video');
    return request.loras.map((s) =>
      available.find((a) => a.route === route && a.id === s.id && a.revision === s.revision),
    );
  }
  supports(request: GenerationRequest) {
    if (request.loras?.length && request.workflow === 'image-to-image') return false;
    if (this.selectedSources(request).some((source) => !source)) return false;
    return Boolean(this.get()?.workflows.includes(request.workflow));
  }
  async enable(enabled: boolean) {
    if (this.changing) throw Error('Wait for the local worker operation to finish.');
    let record = this.get();
    if (enabled) {
      if (record?.issue?.code === 'local_stop_pending')
        throw Error('Wait for local shutdown to finish before enabling it.');
      const installed = await this.runtime.installation();
      if (!installed) throw Error('Finish local worker setup before enabling it.');
      record ??= newLocalRecord(installed, this.now());
      enable(record, installed, this.runtime.alive);
      saveLocalRecord(this.db, record);
    } else if (record) {
      record.enabled = false;
      record.paused = true;
      saveLocalRecord(this.db, record);
      if (!record.current_job_id) await this.sleep();
    }
    return this.get();
  }
  claim(job: string, request: GenerationRequest): LocalWorkerRecord | null {
    if (this.closing || this.changing || !this.supports(request)) return null;
    return this.db.transaction(() => {
      const record = this.get();
      if (!record?.enabled || record.paused || record.current_job_id) return null;
      if (!['sleeping', 'ready'].includes(record.state)) return null;
      const sources = this.selectedSources(request);
      if (sources.some((source) => !source))
        throw Error('A selected LoRA source changed. Review the request before retrying.');
      record.adapter_sources = sources.filter((source) => source !== undefined);
      record.adapters_ready = !record.adapter_sources.length;
      delete record.adapter_download;
      record.worker_class = request.workflow.endsWith('image') ? 'image' : 'video';
      record.profile = executionProfile(request);
      record.attempt_id = recordAttempt(this.db, job, record, this.now());
      record.current_job_id = job;
      if (!this.runtime.alive) delete record.session_id;
      record.ready = this.runtime.alive && !this.runtime.recovering && record.adapters_ready;
      move(record, !record.adapters_ready ? 'preparing' : record.ready ? 'generating' : 'starting');
      delete record.idle_deadline;
      saveLocalRecord(this.db, record);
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
    if (this.get()?.issue) return;
    const same = (value: LocalWorkerRecord) =>
      value.current_job_id === record.current_job_id && value.attempt_id === record.attempt_id;
    const assignment: Assignment = {
      held: () => {
        const current = this.closing ? null : this.get();
        return Boolean(current && same(current));
      },
      update: (change) => {
        if (!this.closing) this.update((value) => same(value) && change(value));
      },
    };
    const job = record.current_job_id;
    const task = (job ? this.serve(record, job, assignment) : this.idle(record))
      .catch((error: unknown) => {
        const message = failure(error, 'Local worker failed.');
        assignment.update((value) => {
          const kept = value.issue?.code === 'local_stop_pending' ? value.issue : undefined;
          attention(value, kept?.code ?? 'local_runtime_failed', kept?.message ?? message);
        });
      })
      .finally(() => {
        if (this.changing === task) this.changing = undefined;
      });
    this.changing = task;
    await task;
  }
  /** An engine nobody wants any more sleeps; so does a ready worker whose engine died. */
  private async idle(record: LocalWorkerRecord) {
    const idle = record.idle_deadline && Date.parse(record.idle_deadline) <= this.now();
    const unwanted = !record.enabled || record.paused || idle;
    if (this.runtime.alive ? unwanted : record.state === 'ready') await this.sleep();
  }
  /** Prepares adapters and the engine for the assigned job, then mirrors the engine's status. */
  private async serve(record: LocalWorkerRecord, job: string, assignment: Assignment) {
    const sources = record.adapter_sources ?? [];
    if (!record.adapters_ready && sources.length) {
      if (cancelIntent(this.db, job)) return;
      if (!record.interrupted && !(await this.prepareAdapters(job, sources, assignment))) return;
    }
    if (!this.runtime.alive || this.runtime.recovering !== Boolean(record.interrupted)) {
      // The engine served this assignment and then disappeared: its output
      // can only be recovered, never regenerated without being asked.
      if (record.session_id && !record.interrupted && !this.runtime.alive)
        assignment.update((value) => {
          value.interrupted = true;
          move(value, 'recovering');
        });
      await this.runtime.start(Boolean(this.get()?.interrupted));
      if (!assignment.held()) return;
      this.preparingSince = this.now();
    }
    await this.observe(assignment);
  }
  /** Mirrors the engine's status onto the reservation, failing it when the engine is stuck. */
  private async observe(assignment: Assignment) {
    const status = await this.runtime.connection().status({ fresh: true });
    if (!assignment.held()) return;
    if (!status) {
      this.unreachableSince ??= this.now();
      if (this.now() - this.unreachableSince < 30000) return;
      throw Error(
        'The local gateway could not be reached for 30 seconds. Its assignment is preserved; retry recovery.',
      );
    }
    this.unreachableSince = undefined;
    if (status.terminal_error) throw Error(status.terminal_error.message);
    const loading = status.state === 'preparing';
    const since = loading ? (this.preparingSince ?? this.now()) : undefined;
    this.preparingSince = since;
    if (since !== undefined && !this.get()?.interrupted && this.now() - since > 180000) {
      this.requireStopped(await this.runtime.stop());
      throw Error(
        'The local engine did not become ready within three minutes. Inspect its engine log, then retry recovery.',
      );
    }
    if (!loading && !this.get()?.interrupted && !(await this.engineReady(status, assignment)))
      return;
    assignment.update((value) => mirror(value, status, this.now()));
  }
  /** Downloads the selected LoRAs; false when the download failed or the assignment ended. */
  private async prepareAdapters(
    job: string,
    sources: LoraSourceManifest[],
    assignment: Assignment,
  ) {
    const abandoned = () =>
      cancelIntent(this.db, job) || this.closing || this.get()?.quit_mode === 'now';
    assignment.update((value) => {
      value.ready = false;
      move(value, 'preparing');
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
      const message = failure(error, 'LoRA preparation failed. Retry the download.');
      assignment.update((value) => attention(value, 'local_adapter_failed', message));
      return false;
    }
    return !abandoned() && assignment.held();
  }
  /** Whether the engine that reported `status` has its models and kernels ready. */
  private async engineReady(status: WorkerStatus, assignment: Assignment) {
    const capability: unknown = await this.runtime.connection().json('/comfy/capabilities');
    if (!assignment.held()) return false;
    const valid = Value.Check(Capabilities, capability);
    if (
      !valid ||
      capability.engine_session_id !== status.engine_session_id ||
      capability.workspace_id !== status.workspace_id ||
      !capability.ready
    )
      throw Error(
        (valid && capability.hardware?.error) ||
          'Local models or native kernels are not ready. Run setup again.',
      );
    return true;
  }
  saving(job: string) {
    this.update((record) => record.current_job_id === job && move(record, 'saving'));
  }
  replay(job: string, persist: (attempt: string) => void) {
    const record = this.get();
    const held = record?.current_job_id === job && record.interrupted && record.attempt_id;
    if (!record || !held || !this.runtime.recovering)
      throw Error('The prior local executor has not stopped.');
    const spool = path.join(this.runtime.workspace, '.seed/spool/outputs/seed', held);
    const files = existsSync(spool) ? readdirSync(spool) : [];
    if (files.some((file) => !file.endsWith('.part') && !file.endsWith('.tmp')))
      throw Error('An output file exists without its terminal receipt. Review it before retrying.');
    this.db.transaction(() => {
      const attempt = retryAttempt(this.db, job, record, this.now());
      saveLocalRecord(this.db, record);
      persist(attempt);
    })();
  }
  complete(job: string) {
    const record = this.get();
    if (record?.current_job_id !== job) return;
    this.db.transaction(() => {
      this.db
        .prepare("UPDATE job_attempts SET state='finished' WHERE job_id=? AND state='active'")
        .run(job);
      release(record, this.runtime.alive, this.now());
      saveLocalRecord(this.db, record);
    })();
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
    if (!record.issue && !record.interrupted)
      throw Error('This local worker does not need recovery.');
    // A failed LoRA download only needs preparing again; anything else restarts the engine.
    const adapters = record.issue?.code === 'local_adapter_failed';
    if (!adapters) this.requireStopped(await this.runtime.stop());
    this.update((value) => {
      delete value.issue;
      value.ready = false;
      if (!adapters) value.interrupted = Boolean(value.current_job_id);
      move(value, adapters ? 'preparing' : resting(value));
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
      move(value, 'releasing');
    });
    await this.runtime.cancelPreparation();
    this.requireStopped(await this.runtime.stop());
    await this.changing;
    this.requireStopped(await this.runtime.stop());
    cancel(record.id);
    this.update((value) => {
      value.ready = false;
      move(value, 'disabled');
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
    if (this.get()?.current_job_id)
      throw Error('The GPU is reserved until its output is saved and acknowledged.');
    this.update((record) => {
      record.ready = false;
      move(record, 'releasing');
    });
    this.requireStopped(await this.runtime.stop());
    this.update(rest);
  }
  async close() {
    this.closing = true;
    clearInterval(this.timer);
    await this.runtime.close();
    this.stopped();
  }
}
