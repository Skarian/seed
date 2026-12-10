import { Type, type Static } from 'typebox';
import { Closed, Nullable, optional } from './common.js';

export const WorkerClass = Type.Enum(['image', 'video']);
export type WorkerClass = Static<typeof WorkerClass>;
export const Provider = Type.Enum(['vast', 'runpod']);
export type Provider = Static<typeof Provider>;
const Working = Type.Enum(['generating', 'saving', 'releasing']);
export const WorkerState = Type.Union([
  Type.Enum(['starting', 'preparing', 'ready', 'needs_attention']),
  Working,
  Type.Enum(['reconnecting', 'finishing', 'released']),
]);
export type WorkerState = Static<typeof WorkerState>;
export const PoolAction = Type.Union([
  Type.Enum(['reconnect', 'retry_preparation', 'omit_loras', 'local_fallback']),
  Type.Enum(['finish', 'quit', 'dismiss_launch_failure']),
]);
export type PoolAction = Static<typeof PoolAction>;
export const PoolIssue = Type.Object({
  code: Type.String(),
  message: Type.String(),
  retryable: Type.Boolean(),
  action: optional.string,
  provider: Type.Optional(Provider),
  worker_id: optional.string,
});
export type PoolIssue = Static<typeof PoolIssue>;
const Stock = Type.Enum(['HIGH', 'MEDIUM', 'LOW']);
export const WorkerOffer = Type.Object({
  id: Type.String(),
  provider: Provider,
  worker_class: WorkerClass,
  gpu: Type.String(),
  hardware_profile: optional.string,
  vram_gb: Type.Number(),
  region: Type.String(),
  hourly: Type.Number(),
  compute_hourly: Type.Number(),
  storage_hourly: Type.Number(),
  disk_gb: Type.Number(),
  max_quantity: Type.Number(),
  quoted_at: Type.String(),
  expires_at: Type.String(),
  cpu_cores: optional.number,
  ram_gb: optional.number,
  power_watts: optional.number,
  transfer_per_gb: optional.number,
  download_mbps: optional.number,
  download_per_gb: optional.number,
  upload_per_gb: optional.number,
  model_download_bytes: optional.number,
  reliability: optional.number,
  verified: optional.boolean,
  cloud: Type.Optional(Type.Enum(['secure', 'community'])),
  stock: Type.Optional(Stock),
  locations: Type.Optional(
    Type.Array(Type.Object({ id: Type.String(), name: Type.String(), stock: Stock })),
  ),
  min_ram_gb: optional.number,
  machine_id: optional.string,
  image: Type.String(),
  available: Type.Boolean(),
});
export type WorkerOffer = Static<typeof WorkerOffer>;
export const OffersQuery = Closed({ worker_class: WorkerClass });
export type OffersQuery = Static<typeof OffersQuery>;
export const OffersResponse = Type.Object({
  items: Type.Array(WorkerOffer),
  issues: Type.Array(PoolIssue),
  searched_at: Type.String(),
});
export type OffersResponse = Static<typeof OffersResponse>;
export const LaunchRequest = Closed({
  max_hourly: Type.Number({ minimum: 0 }),
  selections: Type.Array(
    Closed({ offer_id: Type.String(), quantity: Type.Integer({ minimum: 1, maximum: 16 }) }),
    { minItems: 1, maxItems: 16 },
  ),
});
export type LaunchRequest = Static<typeof LaunchRequest>;

export const InstalledLora = Type.Object({
  id: Type.String(),
  revision: Type.String(),
  route: Type.Enum(['image', 'fl', 'ref']),
  name: Type.String(),
  filename: Type.String(),
  sha256: Type.String(),
});
export type InstalledLora = Static<typeof InstalledLora>;
/** An engine phase of the current output: phase and percent only. */
export const EnginePhase = Type.Object({
  phase: Type.Enum(['loading', 'generating', 'finishing']),
  percent: optional.number,
});
export type EnginePhase = Static<typeof EnginePhase>;
const PreparationFile = Type.Object({
  path: Type.String(),
  name: Type.String(),
  ready: Type.Boolean(),
  optional: Type.Boolean(),
  omitted: optional.boolean,
  bytes: optional.number,
  total: optional.number,
  error: optional.string,
  state: optional.string,
});
const QuitMode = Type.Optional(Type.Enum(['finish', 'now']));
/** Fields that rented workers and This PC share. */
const workerFields = {
  id: Type.String(),
  gpu: Type.String(),
  vram_gb: Type.Number(),
  worker_class: WorkerClass,
  current_job_id: optional.string,
  current_activity: optional.string,
  current_phase: Type.Optional(EnginePhase),
  quit_mode: QuitMode,
  installed_loras: Type.Array(InstalledLora),
  created_at: Type.String(),
  ready_at: optional.string,
};
export const PoolWorker = Type.Object({
  ...workerFields,
  workflows: Type.Optional(Type.Array(Type.String())),
  launch_id: Type.String(),
  provider: Provider,
  region: Type.String(),
  state: WorkerState,
  hourly: Type.Number(),
  compute_hourly: Type.Number(),
  storage_hourly: Type.Number(),
  estimated_spend: Type.Number(),
  elapsed_seconds: Type.Number(),
  allocated_at: optional.string,
  released_at: optional.string,
  create_rejected: optional.boolean,
  launch_failure_dismissed_at: optional.string,
  startup_stage: Type.Optional(
    Type.Union([
      Type.Enum(['downloading_container', 'verifying_container']),
      Type.Enum(['retrying_container', 'waiting_for_ssh']),
    ]),
  ),
  provider_id: optional.string,
  issue: Type.Optional(PoolIssue),
  preparation: Type.Optional(
    Type.Object({
      error: optional.string,
      phase: Type.String(),
      stage: Type.Optional(Type.Enum(['pending', 'downloading', 'verifying', 'starting_engine'])),
      bytes_per_second: optional.number,
      eta_seconds: Type.Optional(Nullable(Type.Number())),
      stalled: optional.boolean,
      last_transfer_update_at: optional.string,
      bytes_done: Type.Number(),
      bytes_total: Type.Number(),
      files: Type.Array(PreparationFile),
    }),
  ),
  actions: Type.Array(PoolAction),
  console_url: Type.String(),
});
export type PoolWorker = Static<typeof PoolWorker>;

/** A rented worker state, less the cloud-only ones, plus This PC's own. */
export const LocalWorkerState = Type.Union([
  Type.Enum(['starting', 'preparing', 'ready', 'needs_attention']),
  Working,
  Type.Enum(['sleeping', 'disabled', 'recovering']),
]);
export type LocalWorkerState = Static<typeof LocalWorkerState>;
export const LocalWorkerView = Type.Object({
  ...workerFields,
  executor: Type.Literal('local'),
  enabled: Type.Boolean(),
  paused: Type.Boolean(),
  state: LocalWorkerState,
  workflows: Type.Array(Type.String()),
  session_id: optional.string,
  adapter_download: Type.Optional(
    Type.Object({ phase: Type.String(), bytes_done: Type.Number(), bytes_total: Type.Number() }),
  ),
  ready: Type.Boolean(),
  issue: Type.Optional(
    Type.Object({ code: Type.String(), message: Type.String(), retryable: Type.Boolean() }),
  ),
  idle_deadline: optional.string,
  runtime_revision: Type.String(),
});
export type LocalWorkerView = Static<typeof LocalWorkerView>;
const count = Type.Number();
export const PoolSummary = Type.Object({
  active: count,
  ready: count,
  busy: count,
  preparing: count,
  needs_attention: count,
  hourly: count,
  estimated_spend: count,
  image: count,
  video: count,
});
export const PoolSnapshot = Type.Object({
  local: Type.Optional(Nullable(LocalWorkerView)),
  server_time: Type.String(),
  workers: Type.Array(PoolWorker),
  summary: PoolSummary,
});
export type PoolSnapshot = Static<typeof PoolSnapshot>;

/** GET `/pool/local`: This PC's installation and its worker, if enabled. */
export const LocalSetupStatus = Type.Object({
  supported: Type.Boolean(),
  installed: Type.Boolean(),
  state: Type.Enum(['idle', 'running', 'failed', 'complete']),
  phase: Type.String(),
  error: optional.string,
  disk_free_bytes: optional.number,
  required_additional_bytes: Type.Number(),
  bytes_done: Type.Number(),
  bytes_total: Type.Number(),
  files_done: Type.Number(),
  files_total: Type.Number(),
});
export type LocalSetupStatus = Static<typeof LocalSetupStatus>;
export const LocalPoolStatus = Type.Object({
  setup: LocalSetupStatus,
  worker: Nullable(LocalWorkerView),
});
export type LocalPoolStatus = Static<typeof LocalPoolStatus>;
export const LocalCleanupBody = Closed({ kind: Type.Enum(['models', 'runtime', 'all']) });
export type LocalCleanupBody = Static<typeof LocalCleanupBody>;
export const LocalActionBody = Closed({
  action: Type.Enum(['enable', 'disable', 'pause', 'cancel', 'recover', 'unload']),
});
export type LocalActionBody = Static<typeof LocalActionBody>;
export const WorkerActionBody = Closed({
  action: PoolAction,
  paths: Type.Optional(Type.Array(Type.String(), { maxItems: 256 })),
});
export type WorkerActionBody = Static<typeof WorkerActionBody>;
export const PoolActionBody = Closed({ action: Type.Enum(['finish', 'quit']) });
export type PoolActionBody = Static<typeof PoolActionBody>;

/** Rental history for diagnostics. Records are open: they keep each worker's snapshot. */
export const HistoryQuery = Closed({
  from: Type.Optional(Type.String({ format: 'date-time' })),
  to: Type.Optional(Type.String({ format: 'date-time' })),
  provider: Type.Optional(Provider),
  worker_class: Type.Optional(WorkerClass),
});
export type HistoryQuery = Static<typeof HistoryQuery>;
export const WorkerHistoryQuery = Closed({ after: Type.Optional(Type.Integer({ minimum: 0 })) });
export type WorkerHistoryQuery = Static<typeof WorkerHistoryQuery>;
export const Annotation = Closed({
  campaign: Type.Optional(Type.String({ maxLength: 100 })),
  manual_intervention: optional.boolean,
  note: Type.Optional(Type.String({ maxLength: 2000 })),
});
export type Annotation = Static<typeof Annotation>;

export const StartupLogSnapshot = Type.Object({
  worker_id: Type.String(),
  revision: Type.Number(),
  phase: Type.Enum(['acquire', 'models', 'engine', 'complete']),
  collection: Type.Enum(['collecting', 'sealed']),
  availability: Type.Enum(['pending', 'available', 'unavailable']),
  attempted_at: optional.string,
  checked_at: optional.string,
  captured_at: optional.string,
  sealed_at: optional.string,
  sealed_reason: Type.Optional(
    Type.Enum(['ready', 'quit', 'released', 'rejected', 'not_captured']),
  ),
  reason: optional.string,
  truncated: Type.Boolean(),
  sections: Type.Array(
    Type.Object({ source: Type.String(), captured_at: Type.String(), text: Type.String() }),
  ),
});
export type StartupLogSnapshot = Static<typeof StartupLogSnapshot>;
