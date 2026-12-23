import { Type, type Static } from 'typebox';
import { workflowIds } from '../studio.js';
import { Closed, IdParams, MediaKind, maybe, Mode, Nullable, optional } from './common.js';
import { GenerationRequest } from './generation.js';
import { JobRecord } from './jobs.js';

export const Workflow = Type.Enum(workflowIds);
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
  after_message_id: maybe.string,
  run_id: optional.string,
  /** Why this approved revision did not start. */
  start_error: optional.string,
});
export type ChatRevision = Static<typeof ChatRevision>;
export const ChatCard = Type.Object({
  timeline_start: optional.number,
  id: Type.String(),
  workflow: Workflow,
  /** The request revision this one was made from, when a change to a request that already
   *  left review made a new one. */
  based_on: Type.Optional(Type.Object({ card_id: Type.String(), revision: Type.Number() })),
  revisions: Type.Array(ChatRevision),
});
export type ChatCard = Static<typeof ChatCard>;
/** A request mentioned in a message: `[Request 3](request:<card id>)`. */
export const requestMentionPattern = /\[([^\]]+)\]\(request:([^)]+)\)/;
export const ChatGroup = Type.Object({
  id: Type.String(),
  after_message_id: maybe.string,
  state: Type.Enum(['assembling', 'reviewing', 'revising', 'released', 'stopped']),
  cards: Type.Array(ChatCard),
});
export type ChatGroup = Static<typeof ChatGroup>;
export const TurnStep = Type.Object({
  id: Type.String(),
  kind: Type.Enum(['reasoning', 'text', 'tool', 'user']),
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
  workflow: Type.Optional(Workflow),
  role: Type.Enum(['user', 'assistant', 'event']),
  text: Type.String(),
  mention_bindings: Type.Optional(Type.Array(MentionBinding)),
  reasoning_text: optional.string,
  transcript: Type.Optional(TurnTranscript),
  assets: strings,
  created_at: Type.String(),
});
export type ChatMessage = Static<typeof ChatMessage>;
const ChatActivity = Type.Enum(['idle', 'thinking', 'preparing', 'generating']);
export const ChatView = Type.Object({
  id: Type.String(),
  title: Type.String(),
  mode: Mode,
  version: Type.Number(),
  epoch: Type.Number(),
  reasoning: Type.Boolean(),
  messages: Type.Array(ChatMessage),
  queued: Type.Optional(Type.Array(ChatMessage)),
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
export const isOpen = (group: ChatGroup) => group.state !== 'released' && group.state !== 'stopped';
export function reviewLimit(group?: ChatGroup) {
  if (group && group.cards.length >= 16)
    return 'Review full. Finish reviewing the 16 requests before adding another.';
  return undefined;
}
// A turn's user messages precede its assistant message. Steers wait in the queue
// until they are inserted there. Only actual edits own the turn's timeline anchor.
export function revising(chat: ChatView, card: ChatCard, revision: ChatRevision) {
  if (chat.activity !== 'thinking') return false;
  if (revision.run_id && revision.run_id === chat.messages.at(-1)?.id) return true;
  if (revision.decision !== 'undecided') return false;
  const mentions = (message: ChatMessage) =>
    [...message.text.matchAll(new RegExp(requestMentionPattern, 'g'))].some(
      (match) => match[2] === card.id,
    );
  for (let i = chat.messages.length - 2; i >= 0; i--) {
    const message = chat.messages[i];
    if (message?.role !== 'user') break;
    if (mentions(message)) return true;
  }
  return chat.queued?.some(mentions) ?? false;
}
const nullableNumber = Nullable(Type.Number());
export const ChatAccounting = Type.Object({
  id: Nullable(Type.String()),
  provider: Nullable(Type.String()),
  inputTokens: nullableNumber,
  cacheReadTokens: Type.Optional(nullableNumber),
  cacheWriteTokens: Type.Optional(nullableNumber),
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
  error: maybe.string,
  status: Type.Enum(['Failed', 'Cancelled', 'Completed', '']),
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
  reasoning: optional.boolean,
});
export type ChatSettings = Static<typeof ChatSettings>;
const mentionInput = Type.Pick(MentionBinding, ['token', 'asset_id', 'input_id', 'channel'], {
  additionalProperties: false,
});
export const QueueEdit = Closed({
  id: Type.String(),
  token: Type.String({ minLength: 1, maxLength: 64 }),
});
export type QueueEdit = Static<typeof QueueEdit>;
export const ChatMessageBody = Closed({
  version,
  edit: Type.Optional(QueueEdit),
  text: Type.String({ minLength: 1, maxLength: 16000 }),
  assets: Type.Array(Type.String(), { maxItems: 24 }),
  mention_bindings: Type.Optional(Type.Array(mentionInput, { maxItems: 100 })),
  /** A workflow named with a slash command: the agent starts this message in it. */
  workflow: Type.Optional(Workflow),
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
