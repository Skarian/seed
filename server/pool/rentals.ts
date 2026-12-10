import type Database from 'better-sqlite3';
import { Value } from 'typebox/value';
import { transition, type Transitions } from '../core/states.js';
import type { Diagnostics } from '../core/diagnostics.js';
import { PoolWorker, type PoolAction, type WorkerState } from '../../shared/contracts/pool.js';
import { isRejectedLaunch } from '../../shared/worker-outcome.js';
import { RentalRecord, parseJson, type WorkerHealth } from '../worker/contracts.js';
import type { StartupLogs } from './startup-logs.js';

export const stopped = (w: RentalRecord) => w.state === 'released';
const rentalStates = [
  'starting',
  'preparing',
  'ready',
  'generating',
  'saving',
  'reconnecting',
  'finishing',
  'releasing',
  'needs_attention',
  'released',
] as const;
/** Only an assigned worker can be saving; ready and preparing workers hold no job. */
const idle = rentalStates.filter((state) => state !== 'saving');
/**
 * Each tick re-derives a live rental's state from provider and health observations,
 * so live states reach one another freely. Released is final.
 */
export const rentalTransitions = {
  starting: rentalStates,
  preparing: idle,
  ready: idle,
  generating: rentalStates,
  saving: rentalStates,
  reconnecting: rentalStates,
  finishing: rentalStates,
  releasing: rentalStates,
  needs_attention: rentalStates,
  released: [],
} as const satisfies Transitions<WorkerState>;
export const move = (worker: RentalRecord, next: WorkerState) =>
  transition(rentalTransitions, worker, next);
type Preparation = RentalRecord['preparation'];
type PreparationFile = NonNullable<Preparation>['files'][number];
/** A required base model failed to download and is not yet on the worker. */
export const failedBaseModel = (w: RentalRecord) =>
  w.preparation?.files.some(
    (f) => !f.optional && !f.ready && !f.omitted && (f.error || w.preparation?.error),
  );
export const failedFile = (f: PreparationFile) => Boolean(f.error && !f.omitted);
export const preparationFailed = (p: Preparation) => Boolean(p?.error || p?.files.some(failedFile));
/** Adapter preparation freezes once a worker has been ready. */
export const frozen = (w: RentalRecord) => w.adapters_frozen ?? w.ready;
/** A worker that is neither released nor being quit immediately. */
export const live = (w: RentalRecord) => !stopped(w) && w.quit_mode !== 'now';
/** Asks a worker to finish its queued work, unless it is already quitting now. */
export function finish(w: RentalRecord, cutoff: string) {
  if (w.quit_mode === 'now') return;
  w.quit_mode = 'finish';
  w.finish_before ??= cutoff;
  move(w, 'finishing');
}
export const fallbackActivity = 'Downloading base models through this PC';
/** Copies the worker's preparation and current-job activity from a health check. */
export function observeHealth(w: RentalRecord, health: WorkerHealth) {
  w.preparation = health.preparation;
  if (w.current_job_id && health.active_job_id === w.current_job_id) {
    w.current_activity = health.activity;
    if (health.phase) w.current_phase = health.phase;
    else delete w.current_phase;
  } else {
    delete w.current_phase;
    if (w.current_activity !== fallbackActivity) delete w.current_activity;
  }
  w.preparation_revision = health.revision ?? w.preparation_revision;
}
/** The recovery actions a rental offers now. */
function actions(w: RentalRecord, fallback: boolean): PoolAction[] {
  if (stopped(w))
    return isRejectedLaunch(w) && !w.resource && !w.launch_failure_dismissed_at
      ? ['dismiss_launch_failure']
      : [];
  if (w.quit_mode) return ['quit'];
  const recovery: PoolAction[] = [];
  if (preparationFailed(w.preparation) && !frozen(w)) {
    if (fallback && failedBaseModel(w)) recovery.push('local_fallback');
    recovery.push('retry_preparation');
    if (w.preparation?.files.some((f) => f.optional && failedFile(f))) recovery.push('omit_loras');
  }
  const attention = w.state === 'needs_attention' && w.issue?.code !== 'preparation_failed';
  if (attention || w.state === 'reconnecting') recovery.push('reconnect');
  const stop: PoolAction[] = w.state === 'releasing' ? ['quit'] : ['finish', 'quit'];
  return [...recovery, ...stop];
}
/**
 * The public view of a rental at `now`. `assigned` is the state of its current job;
 * `fallback` says whether this PC can relay its base models.
 */
export function publicWorker(
  rental: RentalRecord,
  now: string,
  assigned: { unknown: boolean; recovering: boolean } | null,
  fallback: boolean,
): PoolWorker {
  let w = rental;
  if (
    (assigned?.unknown || assigned?.recovering) &&
    !w.quit_mode &&
    !w.issue &&
    ['generating', 'saving'].includes(w.state)
  )
    w = {
      ...w,
      state: 'needs_attention',
      current_activity: assigned.recovering ? 'Checking request…' : 'Request status unknown',
    };
  const end = Date.parse(w.released_at ?? now),
    start = Date.parse(w.allocated_at ?? w.created_at),
    elapsed = w.create_sent ? Math.max(0, (end - start) / 1000) : 0;
  const view = Value.Clean(PoolWorker, {
    ...w,
    startup_stage: w.resource?.startup_stage,
    estimated_spend: (elapsed * w.hourly) / 3600,
    elapsed_seconds: elapsed,
    actions: actions(w, fallback),
  });
  if (!Value.Check(PoolWorker, view)) throw Error('Cannot show this worker.');
  return view;
}

/** Rental snapshots. The local worker shares the table but is not a rental. */
export class RentalStore {
  private db: Database.Database;
  readonly startupLogs: StartupLogs;
  private diagnostics?: Diagnostics;
  constructor(db: Database.Database, startupLogs: StartupLogs, diagnostics?: Diagnostics) {
    this.db = db;
    this.startupLogs = startupLogs;
    this.diagnostics = diagnostics;
  }
  private rentals(where: string, ...args: string[]) {
    return this.db
      .prepare<string[], { snapshot_json: string }>(
        `SELECT snapshot_json FROM pool_workers WHERE json_extract(snapshot_json,'$.executor') IS NOT 'local' ${where}`,
      )
      .all(...args)
      .map((row) => parseJson(RentalRecord, row.snapshot_json, 'A saved worker is invalid.'));
  }
  all() {
    return this.rentals('ORDER BY rowid');
  }
  get(id: string): RentalRecord | null {
    return this.rentals('AND id=?', id)[0] ?? null;
  }
  /** A rental that must exist; records are never deleted. */
  require(id: string) {
    const w = this.get(id);
    if (!w) throw Error('Worker not found.');
    return w;
  }
  save(w: RentalRecord) {
    const previous = this.get(w.id);
    this.db
      .prepare(
        'INSERT INTO pool_workers(id,snapshot_json) VALUES (?,?) ON CONFLICT(id) DO UPDATE SET snapshot_json=excluded.snapshot_json',
      )
      .run(w.id, JSON.stringify(w));
    this.diagnostics?.acquisition(w, previous);
    this.startupLogs.observe(w, previous);
  }
  update(id: string, fn: (w: RentalRecord) => void) {
    const w = this.get(id);
    if (!w) return null;
    fn(w);
    this.save(w);
    return w;
  }
}
