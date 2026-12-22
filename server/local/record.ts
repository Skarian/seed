import type Database from 'better-sqlite3';
import { reservation } from '../core/db.js';
import { Type, type Static } from 'typebox';
import { Value } from 'typebox/value';
import { optional } from '../../shared/contracts/common.js';
import { LoraSourceManifest } from '../../shared/loras.js';
import { LocalWorkerState, LocalWorkerView } from '../../shared/contracts/pool.js';
import { enginePhase, workerPhaseLabel } from '../../shared/generation-progress.js';
import { LOCAL_MODEL_IDLE_MINUTES } from '../../shared/local-worker.js';
import { engineSpec, hardwareProfile } from '../../shared/hardware.js';
import { parseJson } from '../core/storage.js';
import { transition, type Transitions } from '../core/states.js';
import type { WorkerStatus } from '../worker/connection.js';
import type { LocalInstallation } from './installation.js';

type Db = Database.Database;
/** This PC's durable reservation: the public view plus the job attempt it holds. */
const LocalWorkerRecord = Type.Object({
  ...LocalWorkerView.properties,
  attempt_id: optional.string,

  profile: optional.string,
  adapter_sources: Type.Optional(Type.Array(LoraSourceManifest)),
  adapters_ready: optional.boolean,
});
export type LocalWorkerRecord = Static<typeof LocalWorkerRecord>;

const localStates = LocalWorkerState.anyOf.flatMap((schema) => schema.enum);
/** Sleeping and ready workers hold no job, so they cannot be saving one. */
const unassigned = localStates.filter((state) => state !== 'saving');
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

  releasing: localStates,
  needs_attention: localStates,
} as const satisfies Transitions<LocalWorkerState>;
export const move = (record: LocalWorkerRecord, next: LocalWorkerState) =>
  transition(localTransitions, record, next);
/** Where a worker without a running engine waits. */
export const resting = (record: LocalWorkerRecord): LocalWorkerState =>
  record.current_job_id ? 'starting' : record.enabled && !record.paused ? 'sleeping' : 'disabled';
export const rest = (record: LocalWorkerRecord) => {
  record.ready = false;
  delete record.session_id;
  delete record.idle_deadline;
  move(record, resting(record));
};
export const attention = (record: LocalWorkerRecord, code: string, message: string) => {
  record.ready = false;
  move(record, 'needs_attention');
  record.issue = { code, message, retryable: true };
};

const workflowsFor = (gpu: string) => [
  'text-to-image',
  ...(hardwareProfile(gpu) ? ['image-to-image', 'text-to-video', 'reference-to-video'] : []),
];
/** A newly enabled device: asleep, image-only until its capabilities are known. */
export const create = (installed: LocalInstallation, now: number): LocalWorkerRecord => ({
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
/** Enables `record` on the installed runtime; a held job keeps its state and issue. */
export function enable(record: LocalWorkerRecord, installed: LocalInstallation, alive: boolean) {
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

  move(record, resting(record));
}
/** Mirrors an engine `status` onto the reservation, with the phase of its own attempt only. */
export function mirror(record: LocalWorkerRecord, status: WorkerStatus, now: number) {
  record.session_id = status.engine_session_id ?? undefined;
  record.ready = status.state !== 'preparing';

  move(record, record.ready ? 'generating' : 'preparing');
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

  delete record.adapter_sources;
  delete record.adapters_ready;
  delete record.adapter_download;
  delete record.current_activity;
  delete record.current_phase;

  record.ready = alive;
  move(record, alive ? 'ready' : resting(record));
  record.idle_deadline = new Date(now + LOCAL_MODEL_IDLE_MINUTES * 60_000).toISOString();
}

const LOCAL_ROWS =
  "SELECT id, snapshot_json FROM pool_workers WHERE CASE WHEN json_valid(snapshot_json) THEN json_extract(snapshot_json,'$.executor') END='local'";
const UPSERT =
  'INSERT INTO pool_workers(id,snapshot_json) VALUES (?,?) ON CONFLICT(id) DO UPDATE SET snapshot_json=excluded.snapshot_json';
/** The saved local device row; `record` is null when its snapshot is damaged. */
type LocalRow = { id: string; record: LocalWorkerRecord | null };
/** The one local physical device recorded in `db`, or undefined when none is recorded. */
export function read(db: Db): LocalRow | undefined {
  const rows = db.prepare<[], { id: string; snapshot_json: string }>(LOCAL_ROWS).all();
  if (rows.length > 1) throw Error('More than one local physical device is recorded.');
  const [row] = rows;
  if (!row) return undefined;
  const record = parseJson(row.snapshot_json);
  if (!Value.Check(LocalWorkerRecord, record)) return { id: row.id, record: null };
  const a = reservation(db, row.id);
  record.current_job_id = a?.job_id;
  record.attempt_id = a?.id;
  return { id: row.id, record };
}
export const save = (db: Db, record: LocalWorkerRecord) =>
  db
    .prepare(UPSERT)
    .run(
      record.id,
      JSON.stringify({ ...record, current_job_id: undefined, attempt_id: undefined }),
    );
