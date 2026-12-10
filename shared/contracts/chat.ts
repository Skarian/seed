import { Type, type Static } from 'typebox';
import { workflowIds } from '../studio.js';
import { Closed, IdParams, MediaKind, Mode, Nullable, optional } from './common.js';
import { GenerationRequest } from './generation.js';
import { JobRecord } from './jobs.js';

const Workflow = Type.Enum(workflowIds);
const notes = Type.Record(Type.String(), Type.String());
const strings = Type.Array(Type.String());
export const MentionBinding = Type.Object({
  token: Type.String(),
  asset_id: Type.String(),
  input_id: optional.string,
  channel: Type.Optional(Type.Literal('audio')),
  card_id: optional.string,
  revision: optional.number,
  input_settings: Type.Optional(
    Type.Object({
      role: Type.String(),
      start_seconds: optional.number,
      duration_seconds: optional.number,
      include_audio: optional.boolean,
      framing: optional.string,
    }),
  ),
});
export type MentionBinding = Static<typeof MentionBinding>;
export const ChatRevision = Type.Object({
  number: Type.Number(),
  request: GenerationRequest,
  notes,
  decision: Type.Enum(['undecided', 'approved', 'denied']),
  approved_snapshot: optional.boolean,
  job_ids: strings,
  source_job_id: optional.string,
  after_message_id: Type.Optional(Nullable(Type.String())),
  run_id: optional.string,
});
export type ChatRevision = Static<typeof ChatRevision>;
export const ChatCard = Type.Object({
  timeline_start: optional.number,
  id: Type.String(),
  workflow: Workflow,
  revisions: Type.Array(ChatRevision),
});
export type ChatCard = Static<typeof ChatCard>;
export const ChatGroup = Type.Object({
  id: Type.String(),
  after_message_id: Type.Optional(Nullable(Type.String())),
  workflow: Workflow,
  state: Type.Enum(['assembling', 'reviewing', 'revising', 'released', 'stopped']),
  cards: Type.Array(ChatCard),
  submission_error: optional.string,
});
export type ChatGroup = Static<typeof ChatGroup>;
export const TurnStep = Type.Object({
  id: Type.String(),
  kind: Type.Enum(['reasoning', 'text', 'tool']),
  text: optional.string,
  name: optional.string,
  input: Type.Optional(Type.Unknown()),
  result: Type.Optional(Type.Unknown()),
  state: Type.Optional(Type.Enum(['running', 'succeeded', 'failed', 'stopped'])),
  started_at: Type.String(),
  ended_at: optional.string,
});
export type TurnStep = Static<typeof TurnStep>;
export const TurnTranscript = Type.Object({
  started_at: Type.String(),
  ended_at: optional.string,
  state: Type.Enum(['running', 'completed', 'failed', 'stopped']),
  steps: Type.Array(TurnStep),
  error: optional.string,
});
export type TurnTranscript = Static<typeof TurnTranscript>;
export const ChatMessage = Type.Object({
  id: Type.String(),
  role: Type.Enum(['user', 'assistant', 'event']),
  text: Type.String(),
  mention_bindings: Type.Optional(Type.Array(MentionBinding)),
  reasoning_text: optional.string,
  transcript: Type.Optional(TurnTranscript),
  request_attachment: Type.Optional(
    Type.Object({
      card_id: Type.String(),
      revision: Type.Number(),
      request: GenerationRequest,
      notes,
    }),
  ),
  assets: strings,
  created_at: Type.String(),
});
export type ChatMessage = Static<typeof ChatMessage>;
const ChatActivity = Type.Enum(['idle', 'thinking', 'preparing', 'generating']);
export const ChatView = Type.Object({
  id: Type.String(),
  title: Type.String(),
  mode: Mode,
  workflow: Nullable(Workflow),
  version: Type.Number(),
  epoch: Type.Number(),
  reasoning: Type.Boolean(),
  messages: Type.Array(ChatMessage),
  groups: Type.Array(ChatGroup),
  assets: strings,
  partial: optional.string,
  partial_reasoning: optional.string,
  activity: ChatActivity,
  error: Nullable(Type.String()),
  created_at: Type.String(),
  updated_at: Type.String(),
});
/** A chat as stored. Routes answer with `ChatDetails`. */
export type ChatView = Static<typeof ChatView>;
const nullableNumber = Nullable(Type.Number());
export const ChatAccounting = Type.Object({
  id: Nullable(Type.String()),
  provider: Nullable(Type.String()),
  inputTokens: nullableNumber,
  outputTokens: nullableNumber,
  cost: nullableNumber,
});
export type ChatAccounting = Static<typeof ChatAccounting>;
/** GET `/chats/:id` and every chat action: the chat, its attached files, jobs and cost. */
export const ChatDetails = Type.Object({
  ...ChatView.properties,
  asset_manifest: Type.Array(
    Type.Object({
      id: Type.String(),
      name: Type.String(),
      kind: Type.Optional(MediaKind),
      metadata: Type.Optional(Type.Record(Type.String(), Type.Unknown())),
      note: Type.String(),
    }),
  ),
  jobs: Type.Array(JobRecord),
  accounting: Type.Array(ChatAccounting),
});
export type ChatDetails = Static<typeof ChatDetails>;
/** GET `/chats?mode=`: `{ items }`, newest first. */
export const ChatSummary = Type.Object({
  id: Type.String(),
  title: Type.String(),
  last_reply_id: Type.String(),
  activity: ChatActivity,
  error: Type.Optional(Nullable(Type.String())),
  status: Type.Enum(['Failed', 'Completed', '']),
  updated_at: Type.String(),
});
export type ChatSummary = Static<typeof ChatSummary>;
export type ChatConfig = { configured: boolean };

const version = Type.Integer({ minimum: 0 });
export const BranchBody = Closed({
  draft: optional.boolean,
  fresh: Type.Boolean(),
  job_ids: Type.Optional(Type.Array(Type.String(), { minItems: 1, maxItems: 16 })),
});
export type BranchBody = Static<typeof BranchBody>;
export const ChatSettings = Closed({
  version,
  title: Type.Optional(Type.String({ minLength: 1, maxLength: 120 })),
  workflow: Type.Optional(Nullable(Workflow)),
  reasoning: optional.boolean,
});
export type ChatSettings = Static<typeof ChatSettings>;
const mentionInput = Type.Pick(MentionBinding, ['token', 'asset_id', 'input_id', 'channel'], {
  additionalProperties: false,
});
export const ChatMessageBody = Closed({
  version,
  text: Type.String({ minLength: 1, maxLength: 16000 }),
  assets: Type.Array(Type.String(), { maxItems: 24 }),
  mention_bindings: Type.Optional(Type.Array(mentionInput, { maxItems: 100 })),
  card_id: optional.string,
  revision: Type.Optional(version),
  attach_request: optional.boolean,
});
export type ChatMessageBody = Static<typeof ChatMessageBody>;
export const CardParams = Type.Object({ ...IdParams.properties, card: Type.String() });
export type CardParams = Static<typeof CardParams>;
export const DecisionBody = Closed({
  revision: version,
  decision: Type.Enum(['approved', 'denied']),
});
export type DecisionBody = Static<typeof DecisionBody>;
/** `revise` and `restore`: the request is checked by the chat service. */
export const CardRequestBody = Closed({ revision: version, request: Type.Object({}) });
export type CardRequestBody = Static<typeof CardRequestBody>;
export const CardRepeatBody = Closed({
  revision: version,
  fresh: Type.Boolean(),
  failed_only: optional.boolean,
  job_id: optional.string,
});
export type CardRepeatBody = Static<typeof CardRepeatBody>;
