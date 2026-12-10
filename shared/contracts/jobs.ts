import { Type, type Static } from 'typebox';
import { Closed, Nullable, Page, optional } from './common.js';
import { GenerationRequest } from './generation.js';
import { PoolSummary } from './pool.js';

export const JobState = Type.Union([
  Type.Enum(['queued', 'blocked', 'needs_attention', 'cancel_requested']),
  Type.Enum(['uploading', 'submitting', 'running', 'copying']),
  Type.Enum(['completed', 'failed', 'cancelled']),
]);
export type JobState = Static<typeof JobState>;
export const GenerationProgress = Type.Object({
  phase: Type.Enum(['starting', 'loading', 'generating', 'finishing']),
  percent: optional.number,
  since: Type.String(),
  preparing_loras: Type.Optional(Type.Literal(true)),
});
export type GenerationProgress = Static<typeof GenerationProgress>;
const RecoveryReason = Type.Union([
  Type.Enum(['submission_unknown', 'worker_unavailable', 'submission_unavailable', 'cancelled']),
  Type.Enum(['engine_interrupted', 'local_preparation_failed', 'local_stop_pending']),
]);
export const JobRecord = Type.Object({
  id: Type.String(),
  state: JobState,
  submission_id: Type.String(),
  submission_index: Type.Number(),
  request: GenerationRequest,
  seed: Type.String(),
  outputs: Type.Array(Type.String()),
  error: Nullable(Type.String()),
  created_at: Type.String(),
  updated_at: Type.String(),
  submission_pending: Type.Optional(Type.Boolean()),
  recovery_blocked: Type.Optional(Type.Boolean()),
  output_dimensions: Type.Optional(Type.Object({ width: Type.Number(), height: Type.Number() })),
  worker: Type.Optional(
    Type.Object({
      id: optional.string,
      executor: Type.Optional(Type.Enum(['local', 'cloud'])),
      profile: optional.string,
      runtime_revision: optional.string,
    }),
  ),
  recovery: Type.Optional(
    Type.Object({
      pending: Type.Boolean(),
      action: Type.Optional(Type.Enum(['retry', 'retry_local'])),
      reason: RecoveryReason,
      worker_id: optional.string,
    }),
  ),
  progress: Type.Optional(GenerationProgress),
  waiting_reason: optional.string,
  source: Type.Optional(
    Type.Object({
      chat_id: optional.string,
      card_id: optional.string,
      revision: optional.number,
      job_id: optional.string,
    }),
  ),
  input_snapshot: Type.Optional(
    Type.Array(
      Type.Object({
        id: Type.String(),
        name: Type.String(),
        kind: Type.String(),
        note: Type.String(),
        metadata: Type.Record(Type.String(), Type.Unknown()),
      }),
    ),
  ),
  deleted_outputs: Type.Optional(Type.Array(Type.String())),
  metrics: Type.Optional(
    Type.Object({
      inputs: Type.Object({
        total: Type.Number(),
        image: Type.Number(),
        video: Type.Number(),
        audio: Type.Number(),
        prepared_bytes: Type.Number(),
        video_soundtracks: Type.Number(),
      }),
      submitted_at: optional.string,
      saved_at: optional.string,
      terminal_at: optional.string,
      elapsed_to_terminal_seconds: optional.number,
      elapsed_to_saved_seconds: optional.number,
    }),
  ),
});
/** A job as `/jobs` returns it. The server may send internal worker fields too. */
export type JobRecord = Static<typeof JobRecord>;

export const JobsQuery = Type.Object({ cursor: optional.string, mode: optional.string });
export type JobsQuery = Static<typeof JobsQuery>;
export const JobsPage = Page(JobRecord);
export type JobsPage = Static<typeof JobsPage>;
/** POST `/jobs/:id/repeat`. Submission checks the request itself, as for POST `/jobs`. */
export const RepeatBody = Closed({ request: Type.Unknown() });
export type RepeatBody = Static<typeof RepeatBody>;
/** POST `/jobs` and `/jobs/:id/repeat`. `/jobs/:id/continue` returns only `jobs`. */
export const Submission = Type.Object({
  submission_id: Type.String(),
  jobs: Type.Array(JobRecord),
});
export type Submission = Static<typeof Submission>;
/** GET `/jobs/:id/status`: a diagnostic allowlist without prompts or errors. */
export const JobStatus = Type.Object({
  id: Type.String(),
  state: JobState,
  workflow: Type.String(),
  created_at: Type.String(),
  updated_at: Type.String(),
  output_count: Type.Number(),
  has_error: Type.Boolean(),
  executor: Nullable(Type.Enum(['local', 'cloud'])),
  execution_id: Nullable(Type.String()),
  selected_lora_count: Type.Number(),
});
export type JobStatus = Static<typeof JobStatus>;

export const StudioSnapshot = Type.Object({
  loras_revision: optional.number,
  pool: PoolSummary,
  activity: Type.Object({
    waiting: Type.Number(),
    active: Type.Number(),
    needs_attention: Type.Number(),
  }),
  outputs: Type.Object({ pending: Nullable(Type.Number()) }),
});
export type StudioSnapshot = Static<typeof StudioSnapshot>;
export const ClearedActivity = Type.Object({
  jobs: Type.Record(Type.String(), Type.String()),
  imports: Type.Record(Type.String(), Type.String()),
  workers: Type.Record(Type.String(), Type.String()),
});
export type ClearedActivity = Static<typeof ClearedActivity>;
