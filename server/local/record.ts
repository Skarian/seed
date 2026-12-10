import type Database from 'better-sqlite3';
import { randomUUID } from 'node:crypto';
import { Type, type Static } from 'typebox';
import { Value } from 'typebox/value';
import { optional } from '../../shared/contracts/common.js';
import { Lora, LoraSource } from '../../shared/contracts/loras.js';
import { LocalWorkerState, LocalWorkerView } from '../../shared/contracts/pool.js';
import { enginePhase, workerPhaseLabel } from '../../shared/generation-progress.js';
import { LOCAL_MODEL_IDLE_MINUTES } from '../../shared/local-worker.js';
import { engineSpec, hardwareProfile } from '../core/hardware.js';
import { transition, type Transitions } from '../core/states.js';
import type { WorkerStatus } from '../worker/connection.js';
import type { LocalInstallation } from '../../scripts/setup-local-worker.js';

type Db = Database.Database;
/** The pinned LoRA source a request selected; matches `LoraSourceManifest`. */
const SourceManifest = Type.Object({
  ...Type.Pick(Lora, ['id', 'name', 'revision', 'route']).properties,
  ...Type.Pick(LoraSource, ['url', 'sha256', 'size_bytes']).properties,
  path: Type.String(),
  source: LoraSource,
});
/** This PC's durable reservation: the public view plus the job attempt it holds. */
const LocalWorkerRecord = Type.Object({
  ...LocalWorkerView.properties,
  attempt_id: optional.string,
  interrupted: optional.boolean,
  profile: optional.string,
  adapter_sources: Type.Optional(Type.Array(SourceManifest)),
  adapters_ready: optional.boolean,
});
export type LocalWorkerRecord = Static<typeof LocalWorkerRecord>;

const localStates = LocalWorkerState.anyOf.flatMap((schema) => schema.enum);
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
export const move = (record: LocalWorkerRecord, next: LocalWorkerState) =>
  transition(localTransitions, record, next);
/** Where a worker without a running engine waits. */
export const resting = (record: LocalWorkerRecord): LocalWorkerState =>
  record.current_job_id ? 'recovering' : record.enabled && !record.paused ? 'sleeping' : 'disabled';
/** Records that the engine stopped: no session, no idle deadline, resting. */
export const rest = (record: LocalWorkerRecord) => {
  record.ready = false;
  delete record.session_id;
  delete record.idle_deadline;
  move(record, resting(record));
};
/** Stops a worker on a retryable issue. */
export const attention = (record: LocalWorkerRecord, code: string, message: string) => {
  record.ready = false;
  move(record, 'needs_attention');
  record.issue = { code, message, retryable: true };
};

/** A newly enabled device: asleep, image-only until its capabilities are known. */
export const newLocalRecord = (
  installed: Pick<LocalInstallation, 'gpu_uuid' | 'gpu' | 'vram_bytes'>,
  now: number,
): LocalWorkerRecord => ({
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
  created_at: new Date(now).toISOString(),
  runtime_revision: engineSpec().revision,
});
const workflowsFor = (gpu: string) => [
  'text-to-image',
  'image-to-image',
  ...(hardwareProfile(gpu) ? ['text-to-video', 'reference-to-video'] : []),
];
/** Enables `record` on the installed runtime; a held job keeps its state and issue. */
export function enable(
  record: LocalWorkerRecord,
  installed: Pick<LocalInstallation, 'gpu_uuid' | 'gpu' | 'revision'>,
  alive: boolean,
) {
  if (record.id !== 'local-' + installed.gpu_uuid)
    throw Error('This profile belongs to a different GPU. Review the local installation.');
  record.enabled = true;
  record.paused = false;
  delete record.quit_mode;
  record.workflows = workflowsFor(installed.gpu);
  record.runtime_revision = installed.revision;
  if (!record.current_job_id) {
    move(record, alive ? 'ready' : 'sleeping');
    delete record.issue;
  }
}
/** After a coordinator restart no engine runs, so a held job can only be recovered. */
export function restarted(record: LocalWorkerRecord) {
  record.workflows = workflowsFor(record.gpu);
  record.ready = false;
  delete record.session_id;
  if (record.issue?.code !== 'local_adapter_failed') delete record.issue;
  if (record.current_job_id) record.interrupted = true;
  move(record, resting(record));
}
/** Mirrors an engine `status` onto the reservation, with the phase of its own attempt only. */
export function mirror(record: LocalWorkerRecord, status: WorkerStatus, now: number) {
  record.session_id = status.engine_session_id ?? undefined;
  record.ready = status.state !== 'preparing';
  const active = record.state === 'saving' ? 'saving' : 'generating';
  move(record, record.interrupted ? 'recovering' : record.ready ? active : 'preparing');
  const phase =
    status.active_prompt_id === record.attempt_id
      ? enginePhase(status.execution_activity)
      : undefined;
  record.current_activity = workerPhaseLabel(phase);
  if (phase) record.current_phase = phase;
  else delete record.current_phase;
  if (record.ready) record.ready_at ??= new Date(now).toISOString();
}
/** Ends the job's reservation; a warm engine stays loaded until the idle deadline. */
export function release(record: LocalWorkerRecord, alive: boolean, now: number) {
  delete record.current_job_id;
  delete record.attempt_id;
  delete record.interrupted;
  delete record.adapter_sources;
  delete record.adapters_ready;
  delete record.adapter_download;
  delete record.current_activity;
  delete record.current_phase;
  if (record.issue?.code === 'local_adapter_failed') delete record.issue;
  move(record, alive ? 'ready' : resting(record));
  record.idle_deadline = new Date(now + LOCAL_MODEL_IDLE_MINUTES * 60_000).toISOString();
}

const LOCAL_ROWS =
  "SELECT snapshot_json FROM pool_workers WHERE json_extract(snapshot_json,'$.executor')='local'";
const UPSERT =
  'INSERT INTO pool_workers(id,snapshot_json) VALUES (?,?) ON CONFLICT(id) DO UPDATE SET snapshot_json=excluded.snapshot_json';
/** The one local physical device recorded in `db`, if any. */
export function readLocalRecord(db: Db): LocalWorkerRecord | null {
  const rows = db.prepare(LOCAL_ROWS).pluck().all();
  if (rows.length > 1) throw Error('More than one local physical device is recorded.');
  if (!rows.length) return null;
  const record: unknown = typeof rows[0] === 'string' ? JSON.parse(rows[0]) : undefined;
  if (!Value.Check(LocalWorkerRecord, record)) throw Error('The local worker record is invalid.');
  return record;
}
export const saveLocalRecord = (db: Db, record: LocalWorkerRecord) =>
  db.prepare(UPSERT).run(record.id, JSON.stringify(record));
/** Records a new active attempt of `job` on `record`'s device and returns its id. */
export function recordAttempt(db: Db, job: string, record: LocalWorkerRecord, now: number) {
  const id = randomUUID();
  const { worker_class: role, profile, runtime_revision } = record;
  const attempt = { id, job_id: job, worker_id: record.id, executor: 'local', role, profile };
  const snapshot = { ...attempt, runtime_revision, created_at: new Date(now).toISOString() };
  const insert = db.prepare('INSERT INTO job_attempts VALUES (?,?,?,?,?)');
  insert.run(id, job, record.id, 'active', JSON.stringify(snapshot));
  return id;
}
/** Replaces the interrupted attempt of `job` with a fresh one, which the engine starts anew. */
export function retryAttempt(db: Db, job: string, record: LocalWorkerRecord, now: number) {
  db.prepare(
    "UPDATE job_attempts SET state='interrupted' WHERE worker_id=? AND state='active'",
  ).run(record.id);
  const attempt = recordAttempt(db, job, record, now);
  record.attempt_id = attempt;
  record.interrupted = false;
  record.ready = false;
  move(record, 'starting');
  delete record.session_id;
  return attempt;
}
