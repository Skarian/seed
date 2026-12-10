import { Type, type Static, type TSchema } from 'typebox';
import { Value } from 'typebox/value';
import type { WorkerStatus } from './connection.js';
import {
  type EnginePhase,
  InstalledLora,
  PoolWorker,
  type WorkerClass,
  WorkerOffer,
  type Provider,
} from '../../shared/contracts/pool.js';
import { Nullable, optional } from '../../shared/contracts/common.js';

/** Optional fields a worker or provider may also send as null. */
export const maybe = {
  number: Type.Optional(Nullable(Type.Number())),
  string: Type.Optional(Nullable(Type.String())),
  boolean: Type.Optional(Nullable(Type.Boolean())),
};
/** Parses JSON text that must match `schema`, or throws `invalid`. */
export function parseJson<T extends TSchema>(schema: T, text: string, invalid: string) {
  const value: unknown = JSON.parse(text);
  if (!Value.Check(schema, value)) throw Error(invalid);
  return value;
}

export const ModelSource = Type.Object({
  path: Type.String(),
  url: Type.String(),
  sha256: Type.String(),
  size: Type.Number(),
  routes: Type.Optional(Type.Array(InstalledLora.properties.route)),
});
export type ModelSource = Static<typeof ModelSource>;
const RentalResource = Type.Object({
  id: Type.String(),
  status: Type.String(),
  created_at: optional.string,
  hourly: optional.number,
  ssh: Type.Optional(
    Type.Object({ host: Type.String(), port: Type.Number(), user: Type.String() }),
  ),
  image: optional.string,
  account_id: optional.string,
  host_id: optional.string,
  startup_stage: PoolWorker.properties.startup_stage,
});
export type RentalResource = Static<typeof RentalResource>;
/** A rental's saved snapshot: its public view plus what Seed needs to manage it. */
export const RentalRecord = Type.Object({
  ...Type.Omit(PoolWorker, ['estimated_spend', 'elapsed_seconds', 'actions']).properties,
  offer: WorkerOffer,
  provider_data: Type.Record(Type.String(), Type.Unknown()),
  manifest: Type.Array(ModelSource),
  requested_loras: Type.Array(InstalledLora),
  create_sent: optional.boolean,
  resource: Type.Optional(RentalResource),
  ready: optional.boolean,
  adapters_frozen: optional.boolean,
  session_id: optional.string,
  preparation_revision: optional.number,
  finish_before: optional.string,
  submit_key: Type.String(),
  delete_sent: optional.boolean,
  last_verified_at: optional.string,
  access_prepared: optional.boolean,
});
export type RentalRecord = Static<typeof RentalRecord>;
/** The diagnostic scope of one rental. */
export const rental = (w: RentalRecord) => ({ worker_id: w.id, provider: w.provider });
export type OfferResult = { offer: WorkerOffer; data: Record<string, unknown> };
export type ProviderStartupLog = {
  source: string;
  text: string;
  truncated: boolean;
  cursor?: string;
};
export interface ProviderDriver {
  collectStartupLogs?(
    worker: RentalRecord,
    signal: AbortSignal,
    cursor?: string,
  ): Promise<ProviderStartupLog>;
  configured(): boolean;
  offers(
    role: WorkerClass,
    requirements: { image: string; disk_gb: number },
  ): Promise<OfferResult[]>;
  create(
    worker: RentalRecord,
    auth: { public_key: string; pairing_secret: string },
  ): Promise<RentalResource>;
  find(worker: RentalRecord): Promise<RentalResource | null>;
  prepareAccess?: (worker: RentalRecord, publicKey: string) => Promise<void>;
  destroy(worker: RentalRecord): Promise<void>;
  validateCredential?: (key: string, workers: RentalRecord[]) => Promise<void>;
}

const Lora = Type.Object({
  filename: Type.String(),
  sha256: Type.String(),
  routes: Type.Array(Type.String()),
});
/** `/worker/v1/status`: the worker's identity and its engine's state. */
export const Status = Type.Object({
  protocol_version: Type.Literal(2),
  worker_instance_id: Type.String(),
  workspace_id: Type.String(),
  state: Type.Enum(['preparing', 'ready', 'busy']),
  engine_session_id: maybe.string,
  terminal_error: Type.Optional(Nullable(Type.Object({ job_id: maybe.string }))),
  execution_activity: Type.Optional(
    Nullable(Type.Object({ phase: maybe.string, percent: maybe.number })),
  ),
  active_prompt_id: maybe.string,
  worker_class: Type.Enum(['image', 'video', 'all']),
  runtime_revision: Type.String(),
  installed_loras: Type.Optional(Nullable(Type.Array(Lora))),
});
/** The status a verified worker reported, bounded to what Seed displays. */
export function observed(result: Static<typeof Status>): WorkerStatus {
  const failed = result.terminal_error,
    activity = result.execution_activity,
    percent = activity?.percent;
  return {
    terminal_error: failed
      ? {
          job_id: failed.job_id?.slice(0, 200) ?? '',
          message: 'The local engine could not persist its terminal output record.',
        }
      : null,
    ...(activity?.phase
      ? {
          execution_activity: {
            phase: activity.phase.slice(0, 200),
            ...(percent != null ? { percent: Math.max(0, Math.min(100, percent)) } : {}),
          },
        }
      : {}),
    active_prompt_id: result.active_prompt_id,
    worker_class: result.worker_class,
    runtime_revision: result.runtime_revision,
    installed_loras: result.installed_loras ?? [],
    protocol_version: 2,
    workspace_id: result.workspace_id,
    worker_instance_id: result.worker_instance_id,
    state: result.state,
    engine_session_id: result.engine_session_id ?? null,
  };
}
/** A worker's model preparation, as `/worker/v1/preparation` reports it. */
export const Preparation = Type.Object({
  state: Type.String(),
  revision: optional.number,
  error: Type.Optional(Type.Unknown()),
  phase: maybe.string,
  stage: Type.Optional(Nullable(Type.Enum(['pending', 'downloading', 'verifying']))),
  bytes_per_second: maybe.number,
  eta_seconds: maybe.number,
  stalled: maybe.boolean,
  bytes_done: maybe.number,
  bytes_total: maybe.number,
  omitted_paths: Type.Optional(Type.Array(Type.String())),
  files: Type.Optional(
    Type.Array(
      Type.Object({
        path: Type.String(),
        state: maybe.string,
        ready: maybe.boolean,
        bytes_done: maybe.number,
        updated_at: Type.Optional(Type.Unknown()),
        error: Type.Optional(Type.Unknown()),
      }),
    ),
  ),
});
/** The engine's `/comfy/capabilities`: its session, workflows and verified hardware. */
export const Capabilities = Type.Object({
  workspace_id: maybe.string,
  engine_session_id: maybe.string,
  ready: maybe.boolean,
  workflows: Type.Optional(Type.Array(Type.String())),
  hardware: Type.Optional(Nullable(Type.Object({ ready: maybe.boolean, error: maybe.string }))),
});
export type WorkerHealth = {
  workflows?: string[];
  busy?: boolean;
  active_job_id?: string;
  activity?: string;
  phase?: EnginePhase;
  ready: boolean;
  session_id?: string;
  installed_loras: WorkerStatus['installed_loras'];
  preparation: NonNullable<PoolWorker['preparation']>;
  revision?: number;
};
/** Fresh identity-checked engine observation; probing never prepares or restarts it. */
export type WorkerProbe = {
  state: 'preparing' | 'ready' | 'busy';
  session_id: string | null;
  active_job_id?: string;
  workspace_id: string;
  worker_instance_id: string;
};
const WorkerOutput = Type.Object({
  id: Type.String(),
  path: Type.String(),
  size: Type.Number(),
  sha256: Type.String(),
  mime_type: Type.String(),
});
export type WorkerOutput = Static<typeof WorkerOutput>;
/** The output manifest of a finished job, which its receipt carries as signed bytes. */
export const OutputManifest = Type.Object({
  job_id: Type.String(),
  workspace_id: Type.String(),
  engine_session_id: optional.string,
  state: Type.Enum(['completed', 'failed', 'cancelled']),
  outputs: Type.Array(WorkerOutput),
  error: maybe.string,
});
/** A job's record on the worker: its submission and, once finished, its manifest. */
export const JobRecord = Type.Object({
  submission: Type.Object({
    graph_digest: optional.string,
    job_id: Type.String(),
    workspace_id: Type.String(),
    engine_session_id: optional.string,
  }),
  manifest_bytes: Type.Optional(Type.String()),
  manifest_digest: optional.string,
});
export type WorkerReceipt = {
  submission?: Partial<Static<typeof JobRecord>['submission']>;
  manifest?: Pick<Static<typeof OutputManifest>, 'state' | 'outputs' | 'error'>;
  manifest_digest?: string;
};
export interface WorkerDriver<W = RentalRecord> {
  preflight(role: WorkerClass): Promise<void>;
  probe?(worker: W): Promise<WorkerProbe>;
  fallbackBaseModels?: (worker: W) => Promise<void>;
  auth(worker: W): Promise<{ public_key: string; pairing_secret: string }>;
  prepare(worker: W, options?: { retry?: boolean; omit?: string[] }): Promise<WorkerHealth>;
  upload(worker: W, job: string, file: string, name: string): Promise<void>;
  submit(
    worker: W,
    body: Record<string, unknown>,
    options?: { beforePost?: () => void },
  ): Promise<void>;
  receipt(worker: W, job: string): Promise<WorkerReceipt | null>;
  cancel(worker: W, job: string): Promise<void>;
  download(worker: W, job: string, output: WorkerOutput, target: string): Promise<void>;
  acknowledge(worker: W, job: string, digest: string): Promise<void>;
  reconnect(worker: W): Promise<void>;
  disconnect(worker: W): Promise<void>;
  close(): Promise<void>;
}
export type PoolDependencies = {
  providers: Record<Provider, ProviderDriver>;
  worker: WorkerDriver;
  now?: () => number;
  releases?: Partial<
    Record<WorkerClass, { image: string; disk_gb: number; manifest: ModelSource[] }>
  >;
};
