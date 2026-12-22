import { Type, type Static } from 'typebox';
import type { WorkerStatus } from './connection.js';
import {
  type EnginePhase,
  InstalledLora,
  PoolWorker,
  type WorkerClass,
  WorkerOffer,
  type Provider,
} from '../../shared/contracts/pool.js';
import { maybe, optional } from '../../shared/contracts/common.js';

/** A LoRA file a worker holds, as its status and downloader report it. */
export const LoraFile = Type.Object({
  filename: Type.String(),
  sha256: Type.String(),
  routes: Type.Array(Type.String()),
});
export const ModelSource = Type.Object({
  path: Type.String(),
  url: Type.String(),
  sha256: Type.String(),
  size: Type.Number(),
  routes: Type.Optional(Type.Array(InstalledLora.properties.route)),
});
export type ModelSource = Static<typeof ModelSource>;
/** A pinned worker image and the disk it needs, as `worker/releases.json` lists it. */
export const PinnedImage = Type.Object({
  image: Type.String({ pattern: '@sha256:[a-f0-9]{64}$' }),
  disk_gb: Type.Number(),
});
export type PinnedImage = Static<typeof PinnedImage>;
/** What a launch rents: the pinned image and the models its worker downloads. */
export type Release = PinnedImage & { manifest: ModelSource[] };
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
  attempt_id: optional.string,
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
  offers(role: WorkerClass, requirements: PinnedImage): Promise<OfferResult[]>;
  create(
    worker: RentalRecord,
    auth: { public_key: string; pairing_secret: string },
  ): Promise<RentalResource>;
  find(worker: RentalRecord): Promise<RentalResource | null>;
  prepareAccess?: (worker: RentalRecord, publicKey: string) => Promise<void>;
  destroy(worker: RentalRecord): Promise<void>;
  validateCredential?: (key: string, workers: RentalRecord[]) => Promise<void>;
}

/** A worker's model preparation, as `/worker/v1/preparation` reports it. */
export const Preparation = Type.Object({
  state: Type.String(),
  revision: optional.number,
  error: Type.Optional(Type.Unknown()),
  phase: maybe.string,
  stage: maybe.of(Type.Enum(['pending', 'downloading', 'verifying'])),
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
  hardware: maybe.of(Type.Object({ ready: maybe.boolean, error: maybe.string })),
});
export type WorkerHealth = {
  workflows?: string[];
  busy?: boolean;
  active_job_id?: string;
  activity?: string;
  phase?: EnginePhase;
  ready: boolean;
  session_id?: string;
  installed_loras: NonNullable<WorkerStatus['installed_loras']>;
  preparation: NonNullable<PoolWorker['preparation']>;
  revision?: number;
};
/** Fresh identity-checked engine observation; probing never prepares or restarts it. */
export type WorkerProbe = {
  terminal_error?: boolean;
  state: 'preparing' | 'ready' | 'busy';
  session_id: string | null;
  active_job_id?: string;
  workspace_id: string;
  worker_instance_id: string;
};
const WorkerOutput = Type.Object({
  id: Type.String({ pattern: '^[0-9]+$' }),
  path: Type.String(),
  size: Type.Integer({ minimum: 1, maximum: 20 * 1024 ** 3 }),
  sha256: Type.String({ pattern: '^[a-f0-9]{64}$' }),
  mime_type: Type.String(),
});
export type WorkerOutput = Static<typeof WorkerOutput>;
export const WorkerProtocol = Type.Union([Type.Literal(2), Type.Literal(3)]);
/** The output manifest of a finished job, which its receipt carries as signed bytes. */
export const OutputManifest = Type.Object({
  job_id: Type.String(),
  workspace_id: Type.String(),
  engine_session_id: optional.string,
  state: Type.Enum(['completed', 'failed', 'cancelled']),
  outputs: Type.Array(WorkerOutput),
  error: maybe.of(
    Type.Union([
      Type.String(),
      Type.Object({
        code: Type.Enum(['out_of_memory', 'interrupted', 'unknown']),
        message: Type.String(),
      }),
    ]),
  ),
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
export const CancelResult = Type.Object({
  result: Type.Enum(['cancelled', 'cancelling', 'already_finished', 'unknown', 'previous_session']),
});
export interface WorkerDriver<W = RentalRecord> {
  preflight(role: WorkerClass): Promise<void>;
  probe(worker: W): Promise<WorkerProbe>;
  fallbackBaseModels?: (worker: W) => Promise<void>;
  auth(worker: W): Promise<{ public_key: string; pairing_secret: string }>;
  prepare(worker: W, options?: { retry?: boolean; omit?: string[] }): Promise<WorkerHealth>;
  upload(worker: W, job: string, file: string, name: string, signal?: AbortSignal): Promise<void>;
  submit(
    worker: W,
    body: Record<string, unknown>,
    options?: { beforePost?: () => void },
  ): Promise<void>;
  receipt(worker: W, job: string): Promise<WorkerReceipt | null>;
  cancel(worker: W, job: string): Promise<Static<typeof CancelResult>['result']>;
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
  releases?: Partial<Record<WorkerClass, Release>>;
};
