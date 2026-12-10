import type Database from 'better-sqlite3';
import { randomUUID } from 'node:crypto';
import type { StudioPaths } from '../core/storage.js';
import type { LocalWorkerState, LocalWorkerView } from '../../shared/contracts/pool.js';
import { transition, type Transitions } from '../core/states.js';
import { LOCAL_MODEL_IDLE_MINUTES } from '../../shared/local-worker.js';
import { enginePhase, workerPhaseLabel } from '../../shared/generation-progress.js';
import { LocalRuntime, type StopOutcome } from './runtime.js';
import { engineSpec, hardwareProfile } from '../core/hardware.js';
import type { GenerationRequest } from '../requests/workflows.js';
import { executionProfile, loraRoute } from '../../shared/workflows.js';
import { existsSync, readdirSync } from 'node:fs';
import path from 'node:path';
import { Loras } from '../loras/loras.js';
import type { LoraSourceManifest } from '../../shared/loras.js';

export type LocalWorkerRecord = LocalWorkerView & {
  attempt_id?: string;
  interrupted?: boolean;
  profile?: string;
  adapter_sources?: LoraSourceManifest[];
  adapters_ready?: boolean;
};
/** Everything LocalWorker uses of the engine; tests substitute their own. */
type Runtime = Omit<LocalRuntime, 'root'>;
const workflowsFor = (gpu: string) => [
  'text-to-image',
  'image-to-image',
  ...(hardwareProfile(gpu) ? ['text-to-video', 'reference-to-video'] : []),
];
const localStates = [
  'sleeping',
  'disabled',
  'ready',
  'starting',
  'preparing',
  'generating',
  'saving',
  'recovering',
  'releasing',
  'needs_attention',
] as const;
/** Sleeping and ready workers hold no job, so they cannot be saving or recovering one. */
const unassigned = localStates.filter((state) => state !== 'saving' && state !== 'recovering');
/**
 * Stops, failures and engine observations can move a local worker between most states.
 * A disabled worker may still hold an unacknowledged output, so it can resume any of them.
 */
export const localTransitions = {
  sleeping: unassigned,
  ready: unassigned,
  disabled: localStates,
  starting: localStates,
  preparing: localStates,
  generating: localStates,
  saving: localStates,
  recovering: localStates,
  releasing: localStates,
  needs_attention: localStates,
} as const satisfies Transitions<LocalWorkerState>;
const move = (record: LocalWorkerRecord, next: LocalWorkerState) =>
  transition(localTransitions, record, next);
/** Where a worker without a running engine waits. */
const resting = (record: LocalWorkerRecord): LocalWorkerState =>
  record.current_job_id ? 'recovering' : record.enabled && !record.paused ? 'sleeping' : 'disabled';
/** Records that the engine stopped: no session, no idle deadline, resting. */
const rest = (record: LocalWorkerRecord) => {
  record.ready = false;
  delete record.session_id;
  delete record.idle_deadline;
  move(record, resting(record));
};
/** Stops a worker on a retryable issue. */
const attention = (record: LocalWorkerRecord, code: string, message: string) => {
  record.ready = false;
  move(record, 'needs_attention');
  record.issue = { code, message, retryable: true };
};
/** Whether job `id` has a recorded cancellation intent. */
export const cancelIntent = (db: Database.Database, id: string) =>
  Boolean(db.prepare('SELECT id FROM job_cancel_intents WHERE id=?').get(id));
const LOCAL_ROWS =
  "SELECT snapshot_json FROM pool_workers WHERE json_extract(snapshot_json,'$.executor')='local'";
const UPSERT =
  'INSERT INTO pool_workers(id,snapshot_json) VALUES (?,?) ON CONFLICT(id) DO UPDATE SET snapshot_json=excluded.snapshot_json';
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
      record.workflows = workflowsFor(record.gpu);
      record.ready = false;
      delete record.session_id;
      if (record.issue?.code !== 'local_adapter_failed') delete record.issue;
      if (record.current_job_id) record.interrupted = true;
      move(record, resting(record));
      this.save(record);
    }
  }
  get(): LocalWorkerRecord | null {
    const rows = this.db.prepare(LOCAL_ROWS).all() as { snapshot_json: string }[];
    if (rows.length > 1) throw Error('More than one local physical device is recorded.');
    return rows[0] ? (JSON.parse(rows[0].snapshot_json) as LocalWorkerRecord) : null;
  }
  private save(record: LocalWorkerRecord) {
    this.db.prepare(UPSERT).run(record.id, JSON.stringify(record));
  }
  private update(change: (record: LocalWorkerRecord) => void) {
    const record = this.get();
    if (!record) return;
    change(record);
    this.save(record);
    return record;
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
      record ??= {
        executor: 'local',
        id: 'local-' + installed.gpu_uuid,
        enabled: true,
        paused: false,
        state: 'sleeping',
        gpu: installed.gpu,
        vram_gb: installed.vram_bytes / 1024 ** 3,
        worker_class: 'image',
        workflows: [],
        installed_loras: [],
        ready: false,
        created_at: new Date(this.now()).toISOString(),
        runtime_revision: engineSpec().revision,
      };
      if (record.id !== 'local-' + installed.gpu_uuid)
        throw Error('This profile belongs to a different GPU. Review the local installation.');
      record.enabled = true;
      record.paused = false;
      delete record.quit_mode;
      record.workflows = workflowsFor(installed.gpu);
      record.runtime_revision = installed.revision;
      if (!record.current_job_id) {
        move(record, this.runtime.alive ? 'ready' : 'sleeping');
        delete record.issue;
      }
      this.save(record);
    } else if (record) {
      record.enabled = false;
      record.paused = true;
      this.save(record);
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
      record.attempt_id = this.attempt(job, record);
      record.current_job_id = job;
      if (!this.runtime.alive) delete record.session_id;
      record.ready = this.runtime.alive && !this.runtime.recovering && record.adapters_ready;
      move(record, !record.adapters_ready ? 'preparing' : record.ready ? 'generating' : 'starting');
      delete record.idle_deadline;
      this.save(record);
      return record;
    })();
  }
  /** Records a new active attempt of `job` on this worker and returns its id. */
  private attempt(job: string, record: LocalWorkerRecord) {
    const id = randomUUID();
    const { worker_class: role, profile, runtime_revision } = record;
    const created_at = new Date(this.now()).toISOString();
    this.db.prepare('INSERT INTO job_attempts VALUES (?,?,?,?,?)').run(
      id,
      job,
      record.id,
      'active',
      JSON.stringify({
        id,
        job_id: job,
        worker_id: record.id,
        executor: 'local',
        role,
        profile,
        runtime_revision,
        created_at,
      }),
    );
    return id;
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
    // Jobs can finish saving while a status/capability/download request is in
    // flight. Only the same reservation may consume that asynchronous result.
    const sameAssignment = (value: LocalWorkerRecord) =>
      value.current_job_id === record.current_job_id && value.attempt_id === record.attempt_id;
    const stillAssigned = () => {
      const current = this.closing ? null : this.get();
      return Boolean(current && sameAssignment(current));
    };
    const updateAssignment = (change: (value: LocalWorkerRecord) => void) => {
      if (!this.closing) this.update((value) => sameAssignment(value) && change(value));
    };
    const task = (async () => {
      const job = record.current_job_id;
      if (job) {
        const abandoned = () =>
          cancelIntent(this.db, job) || this.closing || this.get()?.quit_mode === 'now';
        const sources = record.adapter_sources ?? [],
          preparing = !record.adapters_ready && sources.length;
        if (preparing && cancelIntent(this.db, job)) return;
        if (preparing && !record.interrupted) {
          updateAssignment((value) => {
            value.ready = false;
            move(value, 'preparing');
            value.current_activity = 'Preparing selected LoRAs';
          });
          try {
            const inventory = await this.runtime.prepareAdapters(sources, (progress) =>
              updateAssignment((value) => {
                value.adapter_download = progress;
                value.current_activity = progress.phase;
              }),
            );
            updateAssignment((value) => {
              const installed = sources.map(({ id, revision, route, name, sha256 }) => {
                const file = inventory.find((i) => i.sha256 === sha256 && i.routes.includes(route));
                return { id, revision, route, name, filename: file!.filename, sha256 };
              });
              const kept = value.installed_loras.filter(
                (i) => !installed.some((n) => n.id === i.id),
              );
              value.installed_loras = [...kept, ...installed];
              value.adapters_ready = true;
              delete value.adapter_download;
              delete value.current_activity;
            });
          } catch (error) {
            if (abandoned()) return;
            const message =
              error instanceof Error
                ? error.message
                : 'LoRA preparation failed. Retry the download.';
            updateAssignment((value) => attention(value, 'local_adapter_failed', message));
            return;
          }
          if (abandoned() || !stillAssigned()) return;
        }
        if (!this.runtime.alive || this.runtime.recovering !== Boolean(record.interrupted)) {
          // The engine served this assignment and then disappeared: its output
          // can only be recovered, never regenerated without being asked.
          if (record.session_id && !record.interrupted && !this.runtime.alive)
            updateAssignment((value) => {
              value.interrupted = true;
              move(value, 'recovering');
            });
          await this.runtime.start(Boolean(this.get()?.interrupted));
          if (!stillAssigned()) return;
          this.preparingSince = this.now();
        }
        const status = await this.runtime.connection().status({ fresh: true });
        if (!stillAssigned()) return;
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
        this.preparingSince = loading ? (this.preparingSince ?? this.now()) : undefined;
        if (loading && !this.get()?.interrupted && this.now() - this.preparingSince! > 180000) {
          this.requireStopped(await this.runtime.stop());
          throw Error(
            'The local engine did not become ready within three minutes. Inspect its engine log, then retry recovery.',
          );
        }
        if (!loading && !this.get()?.interrupted) {
          const capability = await this.runtime.connection().json('/comfy/capabilities');
          if (!stillAssigned()) return;
          if (
            capability.engine_session_id !== status.engine_session_id ||
            capability.workspace_id !== status.workspace_id ||
            !capability.ready
          )
            throw Error(
              capability.hardware?.error ??
                'Local models or native kernels are not ready. Run setup again.',
            );
        }
        updateAssignment((value) => {
          value.session_id = status.engine_session_id ?? undefined;
          value.ready = !loading;
          const active = value.state === 'saving' ? 'saving' : 'generating';
          move(value, value.interrupted ? 'recovering' : value.ready ? active : 'preparing');
          const phase =
            status.active_prompt_id === value.attempt_id
              ? enginePhase(status.execution_activity)
              : undefined;
          value.current_activity = workerPhaseLabel(phase);
          if (phase) value.current_phase = phase;
          else delete value.current_phase;
          if (value.ready) value.ready_at ??= new Date(this.now()).toISOString();
        });
      } else {
        // An engine nobody wants any more sleeps; so does a ready worker whose engine died.
        const idle = record.idle_deadline && Date.parse(record.idle_deadline) <= this.now();
        const unwanted = !record.enabled || record.paused || idle;
        if (this.runtime.alive ? unwanted : record.state === 'ready') await this.sleep();
      }
    })()
      .catch((error) => {
        const message = error instanceof Error ? error.message : 'Local worker failed.';
        updateAssignment((value) => {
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
  saving(job: string) {
    this.update((record) => record.current_job_id === job && move(record, 'saving'));
  }
  replay(job: string, persist: (attempt: string) => void) {
    const record = this.get();
    if (
      !record ||
      record.current_job_id !== job ||
      !record.interrupted ||
      !record.attempt_id ||
      !this.runtime.recovering
    )
      throw Error('The prior local executor has not stopped.');
    const spool = path.join(this.runtime.workspace, '.seed/spool/outputs/seed', record.attempt_id);
    const files = existsSync(spool) ? readdirSync(spool) : [];
    if (files.some((file) => !file.endsWith('.part') && !file.endsWith('.tmp')))
      throw Error('An output file exists without its terminal receipt. Review it before retrying.');
    this.db.transaction(() => {
      this.db
        .prepare("UPDATE job_attempts SET state='interrupted' WHERE worker_id=? AND state='active'")
        .run(record.id);
      record.attempt_id = this.attempt(job, record);
      record.interrupted = false;
      record.ready = false;
      move(record, 'starting');
      delete record.session_id;
      this.save(record);
      persist(record.attempt_id);
    })();
  }
  complete(job: string) {
    const record = this.get();
    if (record?.current_job_id !== job) return;
    this.db.transaction(() => {
      this.db
        .prepare("UPDATE job_attempts SET state='finished' WHERE job_id=? AND state='active'")
        .run(job);
      delete record.current_job_id;
      delete record.attempt_id;
      delete record.interrupted;
      delete record.adapter_sources;
      delete record.adapters_ready;
      delete record.adapter_download;
      delete record.current_activity;
      delete record.current_phase;
      if (record.issue?.code === 'local_adapter_failed') delete record.issue;
      move(record, this.runtime.alive ? 'ready' : resting(record));
      record.idle_deadline = new Date(this.now() + LOCAL_MODEL_IDLE_MINUTES * 60_000).toISOString();
      this.save(record);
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
    if (!record) return;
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
    if (!record) return;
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
