import { SeedError } from '../../shared/client-failure.js';
import { randomUUID } from 'node:crypto';
import type Database from 'better-sqlite3';
import { Type, type Static } from 'typebox';
import { Compile } from 'typebox/compile';
import { transition, type Transitions } from '../core/states.js';
import { loraRoute } from '../../shared/workflows.js';
import {
  isOpen,
  reviewLimit,
  ChatAccounting,
  ChatView,
  Workflow,
  type ChatCard,
  type ChatGroup,
  type ChatMessage,
  type ChatRevision,
} from '../../shared/contracts/chat.js';
import { Nullable, optional, type Mode } from '../../shared/contracts/common.js';
import { inputLabels, promptBindings, remapReferences } from '../../shared/reference-labels.js';
import type { WorkflowId } from '../../shared/studio.js';
import type { StudioPaths } from '../core/storage.js';
import { imageRequest, parseSavedRequests } from '../requests/workflows.js';
import type { GenerationRequest } from '../../shared/contracts/generation.js';
import type { Jobs } from '../jobs/jobs.js';
import { finishTurn } from './provider.js';

const Summary = Type.Object({ through: Type.Number(), text: Type.String() });
/** One agent turn: its prompt snapshot, cost and final agent messages. */
const ChatRun = Type.Object({
  id: Type.String(),
  /** The workflow the turn started in. */
  workflow: Type.Optional(Nullable(Workflow)),
  source_assets: Type.Optional(Type.Array(Type.String())),
  prompt: Type.Object({ system: Type.String(), summarySystem: Type.String() }),
  accounting: Type.Array(ChatAccounting),
  messages: Type.Array(Type.Unknown()),
  state: Type.String(),
  summary: Type.Optional(Summary),
});
/** A chat as saved in `chats.body_json`: the view plus its turns and title bookkeeping. */
const StoredChat = Type.Object({
  ...ChatView.properties,
  title_manual: optional.boolean,
  title_accounting: Type.Optional(Type.Array(ChatAccounting)),
  title_error: optional.string,
  summary: Type.Optional(Summary),
  runs: Type.Array(ChatRun),
});
export type StoredChat = Static<typeof StoredChat>;
export type ChatUpdate = Pick<ChatView, 'version' | 'activity' | 'error'> & {
  partial: string;
  partial_reasoning: string;
  stream_message?: ChatMessage;
};
const storedChat = Compile(StoredChat);

export const latest = (card: ChatCard): ChatRevision => {
  const revision = card.revisions.at(-1);
  if (!revision) throw new SeedError('Request has no revisions.');
  return revision;
};
export const allCards = (chat: ChatView) => chat.groups.flatMap((g) => g.cards);
export const openGroup = (chat: ChatView) => chat.groups.find(isOpen);
export function addCard(
  chat: StoredChat,
  state: 'assembling' | 'reviewing',
  card: Omit<ChatCard, 'id'>,
) {
  let group = openGroup(chat);
  if (!group) {
    const anchor =
      state === 'assembling'
        ? chat.messages.filter((m) => m.role === 'user').at(-1)
        : chat.messages.at(-1);
    group = { id: randomUUID(), after_message_id: anchor?.id ?? null, state, cards: [] };
    chat.groups.push(group);
  }
  const limit = reviewLimit(group);
  if (limit) throw new SeedError(limit);
  const saved = { id: randomUUID(), ...card };
  group.cards.push(saved);
  return saved;
}
export const now = () => new Date().toISOString();
export const assetIds = (request: GenerationRequest) => [
  ...new Set((request.references ?? []).map((r) => r.asset_id)),
];
export function runOf(chat: StoredChat, id: string) {
  const run = chat.runs.find((r) => r.id === id);
  if (!run) throw new SeedError('Chat turn not found.');
  return run;
}
/** Ends every running run and turn, as after a stop or a server restart. */
export function endRunning(
  chat: StoredChat,
  run: string,
  turn: 'failed' | 'stopped',
  error?: string,
) {
  for (const r of chat.runs) if (r.state === 'running') r.state = run;
  for (const { transcript } of chat.messages)
    if (transcript?.state === 'running') {
      finishTurn(transcript, turn);
      if (error) transcript.error = error;
    }
}
/** A group of request cards is assembled by a turn, reviewed, and released as jobs or stopped. */
export const groupTransitions = {
  assembling: ['reviewing', 'revising', 'stopped'],
  reviewing: ['revising', 'released', 'stopped'],
  revising: ['reviewing', 'released', 'stopped'],
  released: [],
  stopped: [],
} as const satisfies Transitions<ChatGroup['state']>;
export const moveGroup = (group: ChatGroup, next: ChatGroup['state']) =>
  transition(groupTransitions, group, next);
/** Closes a review once every request in it is denied or started, and says whether it did. */
export function settle(group: ChatGroup) {
  const done = (c: ChatCard) => latest(c).decision === 'denied' || latest(c).job_ids.length > 0;
  if (!group.cards.every(done)) return false;
  moveGroup(group, 'released');
  return true;
}
export const review = (group: ChatGroup) => {
  moveGroup(group, 'reviewing');
  for (const card of group.cards)
    if (card.timeline_start && card.timeline_start > latest(card).number)
      card.timeline_start = latest(card).number;
};
export function validateChatReferences(request: GenerationRequest) {
  const allowed = new Set(inputLabels(request.references ?? []).values());
  if (
    request.prompt.includes('[removed reference]') ||
    [...request.prompt.matchAll(/<(?:Picture|Video|Audio) [1-9][0-9]*>|<image[1-9][0-9]*>/g)].some(
      (m) => !allowed.has(m[0]),
    )
  )
    throw new SeedError('Update the prompt to replace its missing reference labels.');
}
/** Preserve label-to-input-instance meaning when order changes without a prompt edit. */
export function preserveChatLabels(previous: GenerationRequest, next: GenerationRequest) {
  if (previous.prompt !== next.prompt) return next;
  const before = promptBindings(previous.references ?? []),
    after = promptBindings(next.references ?? []);
  return { ...next, prompt: remapReferences(next.prompt, before, after) };
}
/** After a restart, a review the agent was revising returns to review, a settled one closes,
 *  and one with an approved request that did not start says so. */
function recoverGroups(chat: StoredChat) {
  let changed = false;
  for (const group of chat.groups) {
    if (group.state === 'revising') {
      moveGroup(group, 'reviewing');
      changed = true;
    }
    if (group.state !== 'reviewing' || !group.cards.length) continue;
    const unstarted = group.cards
      .map(latest)
      .filter((r) => r.decision === 'approved' && !r.job_ids.length);
    if (!unstarted.length) changed = settle(group) || changed;
    for (const revision of unstarted.filter((r) => !r.start_error)) {
      revision.start_error =
        chat.activity === 'preparing'
          ? 'Preparation was interrupted by server restart. Retry to continue.'
          : 'This approved request did not start. Retry to continue.';
      changed = true;
    }
  }
  return changed;
}

/** Saved chats, their attachments and request revisions, and the observers of each chat. */
export class ChatStore {
  private listeners = new Map<string, Set<(update: ChatUpdate) => void>>();
  /** Chats whose record failed its schema, each reported once. */
  private damaged = new Set<string>();
  readonly db: Database.Database;
  readonly paths: StudioPaths;
  readonly jobs: Jobs;
  constructor(db: Database.Database, paths: StudioPaths, jobs: Jobs) {
    this.db = db;
    this.paths = paths;
    this.jobs = jobs;
  }
  /** After a restart, ends the turns that were running and settles interrupted reviews. */
  recover() {
    for (const chat of this.all()) {
      let changed = recoverGroups(chat);
      if (chat.activity === 'thinking' || chat.activity === 'preparing') {
        if (chat.activity === 'thinking')
          chat.error = 'Interrupted by server restart. Send a message to continue.';
        chat.activity = 'idle';
        changed = true;
        endRunning(chat, 'interrupted', 'failed', 'Interrupted by server restart.');
      }
      if (changed) this.save(chat);
    }
  }
  subscribe(id: string, listener: (update: ChatUpdate) => void) {
    this.get(id);
    const group = this.listeners.get(id) ?? new Set();
    this.listeners.set(id, group);
    group.add(listener);
    return () => {
      group.delete(listener);
      if (!group.size) this.listeners.delete(id);
    };
  }
  save(chat: StoredChat) {
    chat.updated_at = now();
    this.db
      .prepare(
        'INSERT INTO chats VALUES (?,?,?) ON CONFLICT(id) DO UPDATE SET body_json=excluded.body_json',
      )
      .run(chat.id, chat.mode, JSON.stringify(chat));
    for (const listener of this.listeners.get(chat.id) ?? []) {
      try {
        listener({
          version: chat.version,
          partial: chat.partial ?? '',
          partial_reasoning: chat.partial_reasoning ?? '',
          activity: chat.activity,
          error: chat.error,
          stream_message: chat.messages.filter((m) => m.transcript).at(-1),
        });
      } catch {
        /* A disconnected observer cannot undo a committed save. */
        this.listeners.get(chat.id)?.delete(listener);
      }
    }
  }
  /** Saves a change to a chat that may have been deleted meanwhile. */
  patch(id: string, change: (chat: StoredChat) => void) {
    try {
      const chat = this.get(id);
      change(chat);
      this.save(chat);
    } catch {
      /* Chat was deleted. */
    }
  }
  get(id: string): StoredChat {
    const row = this.db
      .prepare<[string], { body_json: string }>('SELECT body_json FROM chats WHERE id=?')
      .get(id);
    if (!row) throw new SeedError('Chat not found.');
    const chat = this.parse(id, row.body_json);
    if (!chat) throw new SeedError('This chat record is damaged.');
    return chat;
  }
  /** Every chat, or those of one mode. A damaged chat is left out. */
  all(mode?: Mode) {
    return this.db
      .prepare<[{ mode: Mode | null }], { id: string; body_json: string }>(
        'SELECT id, body_json FROM chats WHERE @mode IS NULL OR mode=@mode',
      )
      .all({ mode: mode ?? null })
      .flatMap((row) => this.parse(row.id, row.body_json) ?? []);
  }
  /** A saved chat, or null when its record does not match the schema. Seed alone writes
   * chats, so such a record is damaged: it is kept as it is and reported once, by id only. */
  private parse(id: string, body: string): StoredChat | null {
    let chat: unknown;
    try {
      chat = parseSavedRequests(body);
    } catch {
      chat = undefined;
    }
    if (storedChat.Check(chat)) return chat;
    if (!this.damaged.has(id))
      this.jobs.pool.diagnostics?.event({
        category: 'server',
        level: 'error',
        operation: 'chat.damaged',
        data: { chat_id: id },
      });
    this.damaged.add(id);
    return null;
  }
  chatJobs(chat: ChatView) {
    const ids = allCards(chat).flatMap((c) => c.revisions.flatMap((r) => r.job_ids));
    return this.jobs.all([...new Set(ids)]).filter((job) => job.request.mode === chat.mode);
  }
  collectOutputs(chat: StoredChat, jobs = this.chatJobs(chat)) {
    chat.assets = [...new Set([...chat.assets, ...jobs.flatMap((job) => job.outputs)])];
  }
  assertAssets(chat: StoredChat, ids: string[]) {
    if (ids.length > 24 || new Set(ids).size !== ids.length)
      throw new SeedError('Choose up to 24 distinct assets.');
    for (const id of ids) {
      const asset = this.jobs.media.get(id);
      if (!asset || (asset.metadata.state ?? 'ready') !== 'ready')
        throw new SeedError('An attached asset is missing or still uploading.');
      if ((asset.metadata.mode ?? 'sfw') !== chat.mode)
        throw new SeedError('Choose assets available in this chat.');
    }
  }
  /** Checks a candidate request against this chat's attachments and LoRA catalog. */
  checkRequest(chat: StoredChat, request: GenerationRequest, unattached: string) {
    if (request.mode !== chat.mode) throw new SeedError('This request is not available here.');
    validateChatReferences(request);
    this.jobs.loras.resolve(request.loras, loraRoute(request), request.mode);
    for (const ref of request.references ?? [])
      if (!chat.assets.includes(ref.asset_id)) throw new SeedError(unattached);
    this.assertAssets(chat, assetIds(request));
  }
  contextAssets(chat: StoredChat, extra: string[] = [], referenced: string[] = []) {
    const note = this.db.prepare<[string], { note: string }>(
      'SELECT note FROM asset_notes WHERE id=?',
    );
    return [...new Set([...chat.assets, ...extra])].map((id) => {
      const found = this.jobs.media.get(id);
      const asset = (found?.metadata.mode ?? 'sfw') === chat.mode ? found : undefined;
      const metadata = asset && { ...asset.metadata };
      if (metadata && !referenced.includes(id)) delete metadata.prompt;
      return {
        id,
        name: asset?.name ?? 'Missing media',
        kind: asset?.kind,
        metadata,
        note: asset ? (note.get(id)?.note ?? '') : '',
      };
    });
  }
  eligibleLoras(mode: Mode, workflow: WorkflowId | null) {
    return this.jobs.loras
      .list(mode)
      .filter(
        (l) =>
          l.source_status === 'ready' &&
          workflow &&
          (l.route === loraRoute({ workflow }) ||
            (workflow === 'reference-to-video' && l.route === 'fl')),
      );
  }
  /** A request edited in the review card. The route schema requires an object. */
  request(
    chat: StoredChat,
    workflow: WorkflowId,
    value: object,
    previous: GenerationRequest,
  ): GenerationRequest {
    const mode = 'mode' in value ? value.mode : undefined,
      note = 'note' in value ? value.note : undefined;
    if (mode !== undefined && (chat.mode === 'sfw' || mode !== chat.mode))
      throw new SeedError('This request cannot supply a mode field.');
    const request = preserveChatLabels(
      previous,
      imageRequest({
        ...value,
        workflow,
        mode: chat.mode,
      }),
    );
    if (note === undefined && previous.note) request.note = previous.note;
    this.checkRequest(chat, request, 'Reference must be provided in this conversation.');
    return request;
  }
  notes(chat: StoredChat, request: GenerationRequest) {
    return Object.fromEntries(
      this.contextAssets(chat)
        .filter((a) => request.references?.some((r) => r.asset_id === a.id))
        .map((a) => [a.id, a.note]),
    );
  }
  revision(
    chat: StoredChat,
    request: GenerationRequest,
    number: number,
    sourceJobId?: string,
  ): ChatRevision {
    return {
      number,
      request,
      notes: this.notes(chat, request),
      decision: 'undecided',
      job_ids: [],
      ...(sourceJobId ? { source_job_id: sourceJobId } : {}),
      after_message_id: chat.messages.at(-1)?.id ?? null,
    };
  }
  /** Appends the next revision of a card, keeping its source job. */
  amend(chat: StoredChat, card: ChatCard, request: GenerationRequest) {
    const { number, source_job_id } = latest(card);
    card.revisions.push(this.revision(chat, request, number + 1, source_job_id));
  }
}
