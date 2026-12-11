// The acquisition record of each rented worker and the history report built from them.
import { Type, type Static } from 'typebox';
import { optional } from '../../shared/contracts/common.js';
import { matches, parseJson } from './storage.js';
import type { RentalRecord } from '../worker/contracts.js';

/** The snapshot fields Seed reads back. Snapshots keep every other field they were saved with. */
const Snapshot = Type.Object({
  created_at: Type.String(),
  provider: optional.string,
  worker_class: optional.string,
  coverage: optional.string,
  allocated_at: optional.string,
  ready_at: optional.string,
  released_at: optional.string,
  observed_since: optional.string,
  host_id: optional.string,
  provider_id: optional.string,
  create_sent: optional.boolean,
  create_rejected: optional.boolean,
  ready_without_recovery: optional.boolean,
  manual_intervention: optional.boolean,
  campaign: optional.string,
  note: optional.string,
  hourly: optional.number,
  recovery_actions: optional.number,
  errors: Type.Optional(Type.Array(Type.Record(Type.String(), Type.Unknown()))),
});
export type Snapshot = Static<typeof Snapshot>;

/** Only `Diagnostics` writes snapshots, so one that does not match is damaged. */
export const isSnapshot = (value: unknown) => matches(Snapshot, value);
export const parseSnapshot = (json: string) =>
  parseJson(json, Snapshot, 'Acquisition history is damaged.');

/** The next snapshot of `w`. Earlier errors, annotations and coverage carry over. */
export function nextSnapshot(
  w: RentalRecord,
  previous: Snapshot = { created_at: w.created_at },
  issue: Record<string, unknown> | undefined,
  now: string,
) {
  const errors = previous.errors ?? [];
  if (issue && !errors.some((e) => e.code === issue.code && e.message === issue.message))
    errors.push({ ...issue, first_at: now });
  const recovered = (previous.recovery_actions ?? 0) > 0;
  return {
    ...previous,
    worker_id: w.id,
    launch_id: w.launch_id,
    provider: w.provider,
    worker_class: w.worker_class,
    gpu: w.gpu,
    region: w.region,
    image: w.offer.image,
    host_id: w.resource?.host_id ?? previous.host_id,
    provider_id: w.provider_id ?? previous.provider_id,
    created_at: w.created_at,
    allocated_at: w.allocated_at,
    ready_at: w.ready_at,
    released_at: w.released_at,
    state: w.state,
    phase: w.preparation?.stage ?? w.preparation?.phase,
    create_sent: w.create_sent,
    create_rejected: w.create_rejected,
    hourly: w.hourly,
    compute_hourly: w.compute_hourly,
    storage_hourly: w.storage_hourly,
    disk_gb: w.offer.disk_gb,
    transfer_per_gb: w.offer.transfer_per_gb,
    issue,
    errors: errors.slice(0, 100),
    observed_since: previous.observed_since ?? now,
    coverage: previous.coverage ?? 'full',
    ready_without_recovery:
      previous.ready_without_recovery ?? (w.ready_at ? !recovered : undefined),
    updated_at: now,
  };
}

function outcome(w: Snapshot) {
  if (w.create_rejected) return 'rejected';
  if (w.ready_at) return 'ready';
  if (!w.released_at) return 'unresolved';
  return w.coverage === 'not_captured' ? 'not_captured' : 'released_before_ready';
}
function item(w: Snapshot, now: string) {
  const start = Date.parse(w.allocated_at ?? w.created_at),
    hours = (Date.parse(w.released_at ?? now) - start) / 3600000;
  return {
    ...w,
    acquisition_seconds: w.ready_at
      ? Math.max(0, (Date.parse(w.ready_at) - Date.parse(w.created_at)) / 1000)
      : null,
    estimated_spend: w.create_sent && !w.create_rejected ? Math.max(0, hours * (w.hourly ?? 0)) : 0,
    outcome: outcome(w),
  };
}
function summarize(list: ReturnType<typeof item>[]) {
  const durations = list.flatMap((w) => (w.ready_at ? [w.acquisition_seconds ?? 0] : []));
  durations.sort((a, b) => a - b);
  const count = (test: (w: ReturnType<typeof item>) => unknown) => list.filter(test).length,
    outcomes = (name: string) => count((w) => w.outcome === name),
    at = (index: number) => durations[Math.floor(index)] ?? 0;
  return {
    attempts: list.length,
    ready: count((w) => w.ready_at),
    rejected: count((w) => w.create_rejected),
    released_before_ready: outcomes('released_before_ready'),
    unresolved: outcomes('unresolved'),
    ready_without_recovery: count(
      (w) =>
        w.coverage === 'full' && w.ready_at && w.ready_without_recovery && !w.manual_intervention,
    ),
    manually_assisted: count((w) => w.manual_intervention),
    not_captured: count((w) => w.coverage !== 'full'),
    not_captured_unknown: outcomes('not_captured'),
    median_ready_seconds: durations.length
      ? (at((durations.length - 1) / 2) + at(durations.length / 2)) / 2
      : null,
    estimated_spend: list.reduce((n, w) => n + w.estimated_spend, 0),
  };
}

/** Outcomes and estimated spend per rental, with totals per provider and worker class. */
export function acquisitionReport(snapshots: Snapshot[], now: string) {
  const items = snapshots.map((w) => item(w, now));
  return {
    summary: summarize(items),
    groups: ['vast', 'runpod'].flatMap((provider) =>
      ['image', 'video'].map((worker_class) => ({
        provider,
        worker_class,
        ...summarize(
          items.filter((w) => w.provider === provider && w.worker_class === worker_class),
        ),
      })),
    ),
    items,
  };
}
