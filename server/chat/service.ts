import { transition, type Transitions } from '../core/states.js';
import { errorMessage } from '../core/http.js';
import { videoDetail, videoSteps } from '../../shared/video-settings.js';
import { bindChatMentions, agentMentionContext } from './mentions.js';
import { loraRoute, isVideoWorkflow } from '../../shared/workflows.js';
import type { MentionBinding } from '../../shared/chat-mentions.js';
import {
  inputLabels,
  promptBindings,
  promptReferencePattern,
  remapReferences,
} from '../../shared/reference-labels.js';
import { createReadInputTool } from './read-input.js';
import {
  requestToolSchemas,
  prepareToolRequest,
  requestToolRules,
  requestToolResultError,
  type ToolAsset,
} from './request-tools.js';
import { visualContext, type VisualRange } from './visual-context.js';
import { recordTurnEvent, finishTurn } from './transcript.js';
import type Database from 'better-sqlite3';
import { randomUUID } from 'node:crypto';
import type { Agent, AgentMessage, AgentTool } from '@earendil-works/pi-agent-core';
import type {
  ChatView,
  ChatMode,
  ChatWorkflow,
  ChatGroup,
  ChatCard,
  ChatRevision,
  TurnStep,
} from '../../shared/chat.js';
import type { StudioPaths } from '../core/storage.js';
import { imageRequest, seeds, type GenerationRequest } from '../requests/workflows.js';
import type { Jobs } from '../jobs/jobs.js';
import { createChatAgent, textOf, type ChatAccounting } from './provider.js';
import { chatCredential } from './credentials.js';
import { chatPromptSnapshot, chatTitlePrompt } from './prompts.js';
import { compactConversation, settingsOnlyMessage, type ConversationSummary } from './context.js';

const referenceMode = () =>
  process.env.SEED_AGENT_REFERENCE_MODE !== 'direct' ? 'stable' : 'direct';
/** Agent snapshots mirror the flat tool fields; canonical requests remain persisted unchanged. */
function agentRequest(request: GenerationRequest, assets: ToolAsset[] = []) {
  const bindings = new Map(
    [...promptBindings(request.references ?? [])].map(([id, label]) => [label, '[[' + id + ']]']),
  );
  return {
    prompt:
      referenceMode() === 'stable'
        ? request.prompt.replace(promptReferencePattern, (label) => bindings.get(label) ?? label)
        : request.prompt,
    batch_size: request.count,
    seed: request.seed,
    aspect_ratio: request.output.aspect,
    loras: request.loras ?? [],
    ...(request.note ? { note: request.note } : {}),
    ...(request.mode === 'nsfw' ? { mode: request.mode } : {}),
    ...(isVideoWorkflow(request.workflow)
      ? {
          duration_seconds: request.output.duration_seconds,
          audio_output: request.audio?.output,
          steps: videoSteps(request),
          detail: videoDetail(request),
        }
      : {}),
    ...(request.references
      ? {
          inputs: request.references.map((ref) => ({
            id: ref.id,
            asset: assets.find((a) => a.asset_id === ref.asset_id)?.handle ?? ref.asset_id,
            role: ref.role,
            ...(ref.framing ? { framing: ref.framing } : {}),
            ...ref.range,
            ...(ref.kind === 'video' ? { include_audio: Boolean(ref.include_audio) } : {}),
          })),
        }
      : {}),
  };
}
export function validateChatReferences(request: GenerationRequest) {
  const allowed = new Set(inputLabels(request.references ?? []).values());
  if (
    request.prompt.includes('[removed reference]') ||
    [...request.prompt.matchAll(/<(?:Picture|Video|Audio) [1-9][0-9]*>|<image[1-9][0-9]*>/g)].some(
      (m) => !allowed.has(m[0]),
    )
  )
    throw Error('Update the prompt to replace its missing reference labels.');
}
/** Preserve label-to-input-instance meaning when order changes without a prompt edit. */
export function preserveChatLabels(previous: GenerationRequest, next: GenerationRequest) {
  if (previous.prompt !== next.prompt) return next;
  const before = promptBindings(previous.references ?? []),
    after = promptBindings(next.references ?? []);
  return { ...next, prompt: remapReferences(next.prompt, before, after) };
}
interface StoredChat extends ChatView {
  title_manual?: boolean;
  title_accounting?: ChatAccounting[];
  title_error?: string;
  summary?: ConversationSummary;
  runs: Array<{
    id: string;
    workflow?: ChatWorkflow | null;
    source_assets?: string[];
    target_request_id?: string;
    prompt: ReturnType<typeof chatPromptSnapshot>;
    accounting: ChatAccounting[];
    messages: AgentMessage[];
    state: string;
    summary?: ConversationSummary;
  }>;
}
const terminal = ['completed', 'failed', 'cancelled'];
const latest = (card: ChatCard) => card.revisions.at(-1)!;
const allCards = (chat: ChatView) => chat.groups.flatMap((g) => g.cards);
const runOf = (chat: StoredChat, id: string) => chat.runs.find((r) => r.id === id)!;
/** Ends every running run and turn, as after a stop or a server restart. */
function endRunning(chat: StoredChat, run: string, turn: 'failed' | 'stopped', error?: string) {
  for (const r of chat.runs) if (r.state === 'running') r.state = run;
  for (const { transcript } of chat.messages)
    if (transcript?.state === 'running') {
      finishTurn(transcript, turn);
      if (error) transcript.error = error;
    }
}
const openGroup = (chat: ChatView) =>
  chat.groups.find((g) => !['released', 'stopped'].includes(g.state));
const now = () => new Date().toISOString();
const assetIds = (request: GenerationRequest) => [
  ...new Set((request.references ?? []).map((r) => r.asset_id)),
];
const scope = (card: ChatCard) => ({
  card_id: card.id,
  revision: latest(card).number,
  references: latest(card).request.references ?? [],
});
/** The text of an agent's completed final reply. */
function finalText(agent: Agent, incomplete: string, separator = '\n') {
  const final = agent.state.messages.at(-1);
  if (final?.role !== 'assistant' || final.stopReason !== 'stop') throw Error(incomplete);
  return textOf(final.content, separator);
}
const stepText = (steps: TurnStep[], kind: TurnStep['kind']) =>
  steps
    .filter((s) => s.kind === kind)
    .map((s) => s.text ?? '')
    .join('\n');
// Text following the latest tool is the currently streamed response.
const replyText = (steps: TurnStep[]) =>
  stepText(steps.slice(steps.map((s) => s.kind).lastIndexOf('tool') + 1), 'text');
const loraUses: Record<string, string> = {
  image: 'Krea images',
  fl: 'Text to video and first/last-frame guides',
};
/** The unsaved request tool call of an earlier attempt at this run's target, if it failed. */
function lastAttempt(chat: StoredChat, runId: string) {
  const current = runOf(chat, runId);
  let attempt: TurnStep | undefined;
  if (!current.source_assets?.length)
    for (const prior of chat.runs.filter((r) => r.id !== runId).reverse()) {
      if (prior.workflow !== chat.workflow || prior.target_request_id !== current.target_request_id)
        break;
      const steps = chat.messages.find((m) => m.id === prior.id)?.transcript?.steps ?? [];
      attempt = steps
        .filter((s) => s.kind === 'tool' && /^(create|edit)_request$/.test(s.name ?? ''))
        .at(-1);
      if (attempt || prior.source_assets?.length) break;
    }
  if (!attempt || attempt.state === 'succeeded') return undefined;
  let result = attempt.result;
  const text = textOf((result as { content?: Array<{ type: string }> } | undefined)?.content ?? []);
  if (text)
    try {
      result = JSON.parse(text);
    } catch {
      result = { message: text.slice(0, 3000), truncated: text.length > 3000 };
    }
  return { tool: attempt.name, input: attempt.input, saved: false, result };
}
/** A group of request cards is assembled by a turn, reviewed, and released as jobs or stopped. */
export const groupTransitions = {
  assembling: ['reviewing', 'revising', 'stopped'],
  reviewing: ['revising', 'released', 'stopped'],
  revising: ['reviewing', 'stopped'],
  released: [],
  stopped: [],
} as const satisfies Transitions<ChatGroup['state']>;
const moveGroup = (group: ChatGroup, next: ChatGroup['state']) =>
  transition(groupTransitions, group, next);
const review = (group: ChatGroup) => {
  moveGroup(group, 'reviewing');
  for (const card of group.cards)
    if (card.timeline_start && card.timeline_start > latest(card).number)
      card.timeline_start = latest(card).number;
};

export class Chats {
  private listeners = new Map<string, Set<(value: unknown) => void>>();
  subscribe(id: string, listener: (value: unknown) => void) {
    this.get(id);
    const group = this.listeners.get(id) ?? new Set();
    this.listeners.set(id, group);
    group.add(listener);
    return () => {
      group.delete(listener);
      if (!group.size) this.listeners.delete(id);
    };
  }
  private agents = new Map<string, Agent>();
  private tasks = new Map<string, Promise<void>>();
  private preparing = new Set<string>();
  private titles = new Map<string, { agent: Agent; task: Promise<void> }>();
  private db: Database.Database;
  private paths: StudioPaths;
  private jobs: Jobs;
  private transport?: typeof fetch;
  constructor(db: Database.Database, paths: StudioPaths, jobs: Jobs, transport?: typeof fetch) {
    this.db = db;
    this.paths = paths;
    this.jobs = jobs;
    this.transport = transport;
    for (const row of db.prepare('SELECT body_json FROM chats').all() as { body_json: string }[]) {
      const chat = JSON.parse(row.body_json) as StoredChat;
      let changed = false;
      for (const group of chat.groups) {
        const decided = group.cards.map(latest);
        if (
          group.state !== 'reviewing' ||
          !decided.length ||
          decided.some((r) => r.decision === 'undecided' || r.job_ids.length)
        )
          continue;
        if (!decided.some((r) => r.decision === 'approved')) {
          moveGroup(group, 'released');
          delete group.submission_error;
          changed = true;
        } else if (!group.submission_error) {
          group.submission_error =
            chat.activity === 'preparing'
              ? 'Preparation was interrupted by server restart. Retry to continue.'
              : 'These approved requests did not start. Retry to continue.';
          changed = true;
        }
      }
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
  private save(chat: StoredChat) {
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
  private patch(id: string, change: (chat: StoredChat) => void) {
    try {
      const chat = this.get(id);
      change(chat);
      this.save(chat);
    } catch {
      /* Chat was deleted. */
    }
  }
  private commit(chat: StoredChat) {
    chat.version++;
    this.save(chat);
    return this.view(chat.id);
  }
  private get(id: string): StoredChat {
    const row = this.db.prepare('SELECT body_json FROM chats WHERE id=?').get(id) as
      { body_json: string } | undefined;
    if (!row) throw Error('Chat not found.');
    return JSON.parse(row.body_json);
  }
  private jobIds(chat: ChatView) {
    return [...new Set(allCards(chat).flatMap((c) => c.revisions.flatMap((r) => r.job_ids)))];
  }
  private chatJobs(chat: ChatView) {
    return this.jobIds(chat).flatMap((id) => this.jobs.get(id) ?? []);
  }
  private activeJobs(chat: ChatView) {
    return this.chatJobs(chat).filter((job) => !terminal.includes(job.state));
  }
  private generating(chat: ChatView) {
    return this.activeJobs(chat).some(
      (job) =>
        !['needs_attention', 'blocked'].includes(job.state) &&
        !job.recovery_blocked &&
        !this.db.prepare('SELECT id FROM job_cancel_intents WHERE id=?').get(job.id),
    );
  }
  private working(id: string) {
    return this.tasks.has(id) || this.preparing.has(id);
  }
  private busy(chat: ChatView) {
    return this.working(chat.id) || this.generating(chat);
  }
  private checkVersion(chat: ChatView, version: number) {
    if (chat.version !== version)
      throw Error('Chat changed in another tab. Refresh and send again.');
  }
  private collectOutputs(chat: StoredChat) {
    for (const job of this.chatJobs(chat))
      for (const asset of job.outputs ?? [])
        if (!chat.assets.includes(asset)) chat.assets.push(asset);
  }
  view(id: string) {
    const chat = this.get(id);
    const { runs, ...view } = chat;
    view.activity = this.tasks.has(id)
      ? 'thinking'
      : this.preparing.has(id)
        ? 'preparing'
        : this.generating(chat)
          ? 'generating'
          : 'idle';
    this.collectOutputs(chat);
    return {
      ...view,
      asset_manifest: this.contextAssets(chat),
      jobs: this.chatJobs(chat).map((job) => this.jobs.publicJob(job)),
      accounting: [...runs.flatMap((run) => run.accounting), ...(chat.title_accounting ?? [])],
    };
  }
  list(mode: ChatMode) {
    return (this.db.prepare('SELECT id FROM chats WHERE mode=?').all(mode) as { id: string }[])
      .map((row) => {
        const c = this.view(row.id);
        return {
          id: c.id,
          title: c.title,
          last_reply_id: c.messages.filter((m) => m.role === 'assistant').at(-1)?.id ?? '',
          activity: c.activity,
          error:
            c.error ??
            c.groups.find((g) => g.state === 'reviewing' && g.submission_error)?.submission_error ??
            c.jobs.find((j) => j?.state === 'failed')?.error,
          status: c.jobs.some((j) => j?.state === 'failed')
            ? 'Failed'
            : c.jobs.length && c.jobs.every((j) => j && terminal.includes(j.state))
              ? 'Completed'
              : '',
          updated_at: c.updated_at,
        };
      })
      .sort((a, b) => b.updated_at.localeCompare(a.updated_at));
  }
  create(mode: ChatMode) {
    const id = randomUUID();
    this.save({
      id,
      mode,
      title: 'New chat',
      workflow: null,
      version: 0,
      epoch: 0,
      reasoning: true,
      messages: [],
      groups: [],
      assets: [],
      runs: [],
      activity: 'idle',
      error: null,
      created_at: now(),
      updated_at: now(),
    });
    return this.view(id);
  }
  settings(
    id: string,
    version: number,
    values: { title?: string; workflow?: ChatWorkflow | null; reasoning?: boolean },
  ) {
    const chat = this.get(id);
    this.checkVersion(chat, version);
    if (this.busy(chat)) throw Error('Stop this chat before changing its settings.');
    // The route schema bounds the title length and the workflow choices.
    if (values.title !== undefined) {
      if (!values.title.trim()) throw Error('Choose a title of 1–120 characters.');
      chat.title = values.title.trim();
      chat.title_manual = true;
    }
    if (values.workflow !== undefined) chat.workflow = values.workflow;
    if (values.reasoning !== undefined) chat.reasoning = values.reasoning;
    return this.commit(chat);
  }
  delete(id: string) {
    const chat = this.get(id);
    if (this.busy(chat)) throw Error('Stop generation before deleting this chat, then try again.');
    if (this.activeJobs(chat).length)
      throw Error(
        'Remote cancellation or output saving is still pending. Check the worker status and try deletion after it settles.',
      );
    this.titles.get(id)?.agent.abort();
    this.db.prepare('DELETE FROM chats WHERE id=?').run(id);
  }
  stop(id: string) {
    this.titles.get(id)?.agent.abort();
    const chat = this.get(id);
    chat.epoch++;
    chat.version++;
    chat.activity = 'idle';
    endRunning(chat, 'stopped', 'stopped');
    for (const group of chat.groups) if (group.state !== 'released') moveGroup(group, 'stopped');
    this.db.transaction(() => {
      this.jobs.stopJobs(this.jobIds(chat));
      this.save(chat);
    })();
    this.agents.get(id)?.abort();
    return this.view(id);
  }
  private assertAssets(chat: StoredChat, ids: string[]) {
    if (ids.length > 24 || new Set(ids).size !== ids.length)
      throw Error('Choose up to 24 distinct assets.');
    for (const id of ids) {
      const asset = this.jobs.media.get(id);
      if (!asset || (asset.metadata.state ?? 'ready') !== 'ready')
        throw Error('An attached asset is missing or still uploading.');
      const row = this.db
        .prepare<[string], { mode: string }>(
          `SELECT COALESCE(json_extract(metadata_json,'$.mode'),'sfw') mode FROM assets WHERE id=?`,
        )
        .get(id);
      if (!chat.assets.includes(id) && row?.mode !== chat.mode)
        throw Error('Choose assets available in this chat.');
    }
  }
  /** Checks a candidate request against this chat's attachments and LoRA catalog. */
  private checkRequest(chat: StoredChat, request: GenerationRequest, unattached: string) {
    validateChatReferences(request);
    if (request.workflow !== 'image-to-image')
      this.jobs.loras.resolve(request.loras, loraRoute(request), request.mode);
    for (const ref of request.references ?? [])
      if (!chat.assets.includes(ref.asset_id)) throw Error(unattached);
    this.assertAssets(chat, assetIds(request));
  }
  private contextAssets(chat: StoredChat) {
    return chat.assets.map((id) => {
      const asset = this.jobs.media.get(id);
      const own = this.db.prepare('SELECT note FROM asset_notes WHERE id=?').get(id) as
        { note: string } | undefined;
      return {
        id,
        name: asset?.name ?? 'Missing media',
        kind: asset?.kind,
        metadata: asset?.metadata,
        note: own?.note ?? '',
      };
    });
  }
  private eligibleLoras(mode: ChatMode, workflow: ChatWorkflow | null) {
    return this.jobs.loras
      .list(mode)
      .filter(
        (l) =>
          l.source_status === 'ready' &&
          (workflow === 'text-to-image'
            ? l.route === 'image'
            : workflow === 'text-to-video'
              ? l.route === 'fl'
              : workflow === 'reference-to-video' && l.route !== 'image'),
      );
  }
  private request(
    chat: StoredChat,
    workflow: ChatWorkflow,
    raw: unknown,
    previous: GenerationRequest,
  ): GenerationRequest {
    const value = raw as Record<string, unknown>; // The route schema requires an object.
    if (chat.mode === 'sfw' && Object.hasOwn(value, 'mode'))
      throw Error('This request cannot supply a mode field.');
    const request = preserveChatLabels(
      previous,
      imageRequest({
        ...value,
        workflow,
        mode: chat.mode === 'sfw' ? 'sfw' : (value.mode ?? 'nsfw'),
      }),
    );
    if (value.note === undefined && previous.note) request.note = previous.note;
    this.checkRequest(chat, request, 'Reference must be provided in this conversation.');
    return request;
  }
  private notes(chat: StoredChat, request: GenerationRequest) {
    return Object.fromEntries(
      this.contextAssets(chat)
        .filter((a) => request.references?.some((r) => r.asset_id === a.id))
        .map((a) => [a.id, a.note]),
    );
  }
  private revision(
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
  private amend(chat: StoredChat, card: ChatCard, request: GenerationRequest) {
    const { number, source_job_id } = latest(card);
    card.revisions.push(this.revision(chat, request, number + 1, source_job_id));
  }
  private workflowTools(
    id: string,
    epoch: number,
    workflow: ChatWorkflow,
    runId: string,
    assets: ToolAsset[],
    target?: string,
  ): AgentTool[] {
    const initial = this.get(id),
      snapshots = new Map(allCards(initial).map((c) => [c.id, latest(c).number]));
    const schemas = requestToolSchemas(
      workflow,
      initial.mode,
      this.eligibleLoras(initial.mode, workflow).length > 0,
    );
    const save = (operation: 'create' | 'edit', value: Record<string, unknown>) => {
      const current = this.get(id);
      if (current.epoch !== epoch || current.workflow !== workflow)
        throw Error('This run is no longer active.');
      let group = openGroup(current);
      if (group && group.workflow !== workflow)
        throw Error('Resolve the current review before changing workflows.');
      const editId = operation === 'edit' ? String(value.request_id) : target;
      const card = editId ? group?.cards.find((c) => c.id === editId) : undefined;
      if (editId && !card)
        throw Error(
          'Request not found. Use a request_id listed in current review. A failed create has no request_id.',
        );
      if (card && snapshots.get(card.id) !== latest(card).number)
        throw Error(
          'Request changed after this agent started. Read the current request before editing; no changes were saved.',
        );
      const previous = card && latest(card).request;
      const request = prepareToolRequest(
        { workflow, mode: current.mode, assets, previous, referenceMode: referenceMode() },
        value,
      );
      this.checkRequest(current, request, 'Input is not attached to this chat.');
      if (!group) {
        const asked = current.messages.filter((m) => m.role === 'user').at(-1);
        group = {
          id: randomUUID(),
          after_message_id: asked?.id ?? null,
          workflow,
          state: 'assembling',
          cards: [],
        };
        current.groups.push(group);
      }
      let saved = card;
      if (saved) this.amend(current, saved, request);
      else {
        if (group.cards.length >= 16) throw Error('A review supports at most 16 requests.');
        saved = { id: randomUUID(), workflow, revisions: [this.revision(current, request, 1)] };
        group.cards.push(saved);
      }
      latest(saved).run_id = runId;
      snapshots.set(saved.id, latest(saved).number);
      if (target === saved.id) target = undefined;
      delete group.submission_error;
      this.save(current);
      return {
        ok: true,
        saved: true,
        request_id: saved.id,
        revision: latest(saved).number,
        request: agentRequest(request, assets),
        reference_labels: Object.fromEntries(inputLabels(request.references ?? [])),
      };
    };
    return (['create', 'edit'] as const).map((operation) => ({
      name: operation + '_request',
      label: operation === 'create' ? 'Create request' : 'Edit request',
      description:
        operation === 'create'
          ? 'Prepare one new request for user review. Does not generate media.'
          : 'Change an existing request. Copy request_id from context. Send only changed fields; all omitted fields stay unchanged.',
      parameters: schemas[operation],
      execute: async (_call, raw) => {
        try {
          const result = save(operation, raw as Record<string, unknown>);
          return { content: [{ type: 'text', text: JSON.stringify(result) }], details: result };
        } catch (error) {
          throw Error(JSON.stringify(requestToolResultError(error, operation)));
        }
      },
    }));
  }
  send(
    id: string,
    input: {
      version: number;
      text: string;
      assets: string[];
      mention_bindings?: MentionBinding[];
      card_id?: string;
      revision?: number;
      attach_request?: boolean;
    },
  ) {
    const chat = this.get(id);
    this.checkVersion(chat, input.version);
    if (this.busy(chat)) throw Error('This chat is busy. Stop it before sending another message.');
    if (!input.text.trim() || input.text.length > 16000)
      throw Error('Write a message of 1–16000 characters.');
    const key = chatCredential(this.paths);
    if (!key) throw Error('Add your OpenRouter key in Admin → Credentials.');
    this.collectOutputs(chat);
    this.assertAssets(chat, input.assets);
    for (const asset of input.assets) if (!chat.assets.includes(asset)) chat.assets.push(asset);
    const group = openGroup(chat);
    let target: ChatCard | undefined;
    if (input.card_id) {
      target = group?.cards.find((c) => c.id === input.card_id);
      if (!target || latest(target).number !== input.revision)
        throw Error('This card changed or already started. Refresh it.');
      if (target.workflow !== chat.workflow)
        throw Error('Switch to this card’s workflow before sending feedback.');
    }
    if (input.attach_request && !target) throw Error('Choose the request to attach.');
    const contextCards = target
      ? [target]
      : ((group ?? chat.groups.filter((g) => g.workflow === chat.workflow).at(-1))?.cards ?? []);
    const mentionBindings = bindChatMentions(
      input.text,
      input.mention_bindings,
      this.contextAssets(chat),
      target ? scope(target) : undefined,
    );
    const mentioned = mentionBindings.map((binding) => binding.asset_id);
    this.assertAssets(chat, mentioned);
    const settingsOnly = settingsOnlyMessage(input.text);
    const inherited = settingsOnly
      ? []
      : contextCards.flatMap((c) => latest(c).request.references?.map((r) => r.asset_id) ?? []);
    const priorInputs =
      chat.messages.filter((m) => m.role === 'user' && m.assets.length).at(-1)?.assets ?? [];
    const selected = [
      ...new Set([
        ...input.assets,
        ...mentioned,
        ...inherited,
        ...(!input.assets.length && !inherited.length && !settingsOnly ? priorInputs : []),
      ]),
    ];
    if (selected.filter((id) => this.jobs.media.get(id)?.kind === 'image').length > 9)
      throw Error('Choose at most nine images for this message.');
    const snapshot = chatPromptSnapshot(
      this.paths,
      chat.mode,
      chat.workflow,
      requestToolRules(referenceMode(), chat.workflow ?? undefined),
    );
    chat.messages.push({
      id: randomUUID(),
      role: 'user',
      text: input.text,
      mention_bindings: mentionBindings,
      assets: input.assets,
      ...(input.attach_request && target
        ? {
            request_attachment: {
              card_id: target.id,
              revision: latest(target).number,
              request: structuredClone(latest(target).request),
              notes: structuredClone(latest(target).notes),
            },
          }
        : {}),
      created_at: now(),
    });
    const needsTitle =
      chat.messages.filter((m) => m.role === 'user').length === 1 && !chat.title_manual;
    if (group) moveGroup(group, 'revising');
    chat.activity = 'thinking';
    chat.error = null;
    chat.partial = '';
    chat.partial_reasoning = '';
    chat.version++;
    const run = {
      id: randomUUID(),
      workflow: chat.workflow,
      source_assets: [...input.assets],
      target_request_id: target?.id,
      prompt: snapshot,
      accounting: [] as ChatAccounting[],
      messages: [] as AgentMessage[],
      state: 'running',
    };
    chat.runs.push(run);
    chat.messages.push({
      id: run.id,
      role: 'assistant',
      text: '',
      assets: [],
      created_at: now(),
      transcript: { started_at: now(), state: 'running', steps: [] },
    });
    this.save(chat);
    const contextIds = contextCards.map((c) => c.id);
    const task = this.run(id, chat.epoch, run.id, key, selected, contextIds).finally(() => {
      if (this.tasks.get(id) === task) {
        this.tasks.delete(id);
        this.agents.delete(id);
      }
    });
    this.tasks.set(id, task);
    if (needsTitle) {
      try {
        this.generateTitle(id, input.text, key);
      } catch (error) {
        this.patch(id, (current) => (current.title_error = errorMessage(error)));
      }
    }
    return this.view(id);
  }
  private generateTitle(id: string, firstMessage: string, key: string) {
    const agent = createChatAgent({
      apiKey: key,
      systemPrompt: chatTitlePrompt(this.paths),
      reasoning: false,
      maxTokens: 128,
      fetch: this.transport,
      onAccounting: (value) => this.patch(id, (chat) => (chat.title_accounting = [value])),
    });
    const task = (async () => {
      try {
        await agent.prompt(firstMessage);
        const title = finalText(agent, 'Title generation did not complete.', '')
          .trim()
          .replace(/^['"“”]+|['"“”]+$/g, '')
          .replace(/\s+/g, ' ')
          .slice(0, 70);
        if (!title) throw Error('Title generation returned no title.');
        const chat = this.get(id);
        if (!chat.title_manual) {
          chat.title = title;
          this.save(chat);
        }
      } catch (error) {
        this.patch(id, (chat) => (chat.title_error = errorMessage(error)));
      } finally {
        this.titles.delete(id);
      }
    })();
    this.titles.set(id, { agent, task });
  }
  private async run(
    id: string,
    epoch: number,
    runId: string,
    key: string,
    selected: string[],
    contextCardIds: string[],
  ) {
    try {
      const chat = this.get(id);
      const { prompt: snapshot, target_request_id: target } = runOf(chat, runId);
      const contextCards = allCards(chat).filter((c) => contextCardIds.includes(c.id));
      const ranges = new Map<string, VisualRange[]>();
      for (const ref of contextCards.flatMap((c) => latest(c).request.references ?? []))
        if (ref.range)
          ranges.set(ref.asset_id, [
            ...(ranges.get(ref.asset_id) ?? []),
            { ...ref.range, input_id: ref.id },
          ]);
      const visual = await visualContext(
        this.paths.data,
        selected.map((assetId) => this.jobs.media.get(assetId)).filter(Boolean),
        ranges,
      );
      if (this.get(id).epoch !== epoch) return;
      const manifest = this.contextAssets(chat),
        group = openGroup(chat);
      const toolAssets = manifest
        .map((a, index) => ({
          handle: 'input' + (index + 1),
          asset_id: a.id,
          kind: a.kind as 'image' | 'video' | 'audio',
          duration_seconds: Number(a.metadata?.duration) || undefined,
        }))
        .filter((a) => a.kind);
      const defaultLabels = inputLabels(
        toolAssets.map((a) => ({ ...a, id: a.handle, role: 'reference' as const })),
      );
      const availableInputs = toolAssets.map((a) => ({
        ...a,
        ...(referenceMode() === 'direct' ? { prompt_label: defaultLabels.get(a.handle) } : {}),
        ...(a.kind === 'video'
          ? {
              soundtrack_token: '[[' + a.handle + ':audio]]',
              soundtrack_usage: 'Set include_audio true to use this soundtrack.',
            }
          : {}),
        prompt_token: '[[' + a.handle + ']]',
        name: manifest.find((m) => m.id === a.asset_id)?.name,
      }));
      // Each provider response reports cumulative usage under one id.
      const account = (value: ChatAccounting) =>
        this.patch(id, (c) => {
          const list = runOf(c, runId).accounting;
          const prior = value.id ? list.findIndex((v) => v.id === value.id) : -1;
          list.splice(prior < 0 ? list.length : prior, 1, value);
        });
      const scopes = contextCards.map(scope);
      const history = chat.messages
        .filter((m) => m.role !== 'event' && m.id !== runId)
        .map((m) => ({
          role: m.role === 'assistant' ? 'assistant' : 'user',
          ...agentMentionContext(m.text, m.mention_bindings, toolAssets, scopes),
        }));
      const compact = await compactConversation(history, chat.summary, async (input) => {
        const summarizer = createChatAgent({
          apiKey: key,
          systemPrompt: snapshot.summarySystem,
          reasoning: false,
          fetch: this.transport,
          onAccounting: account,
        });
        this.agents.set(id, summarizer);
        await summarizer.prompt(input);
        if (this.get(id).epoch !== epoch) throw Error('Stopped.');
        return finalText(summarizer, 'Conversation summarization did not complete.');
      });
      const afterSummary = this.get(id);
      if (afterSummary.epoch !== epoch) return;
      afterSummary.summary = compact.summary;
      runOf(afterSummary, runId).summary = compact.summary;
      this.save(afterSummary);
      const context = JSON.stringify({
        available_loras: this.eligibleLoras(chat.mode, chat.workflow).map((l) => ({
          id: l.id,
          revision: l.revision,
          name: l.name,
          version: l.version,
          description: l.description ?? '',
          trigger_words: l.trigger_words ?? [],
          source_status: l.source_status,
          default_scale: l.default_scale,
          min_scale: l.min_scale,
          max_scale: l.max_scale,
          compatible_with: loraUses[l.route] ?? 'General image/video/audio references',
        })),
        worker_policy:
          'Approved requests queue for a compatible worker. Workers are rented and quit by the owner in the GPU panel; no chat tool acquires compute. Enabled local image workers download selected text-to-image LoRAs on first use and reuse cached files; adding LoRAs does not require local setup or an engine restart. Cloud workers install LoRAs when launched, so their installed inventory must match. Do not quote per-generation costs.',
        last_attempt: lastAttempt(chat, runId),
        earlier_conversation_summary: compact.summary?.text,
        conversation: compact.recent,
        assets: manifest,
        available_inputs: availableInputs,
        images_in_order: visual.evidence.filter((e) => e.type === 'image').map((e) => e.asset_id),
        visual_evidence_in_order: visual.evidence,
        video_evidence_note:
          'Video images are sampled frames, not a full video. Audio has not been supplied. Do not claim to hear audio.',
        unavailable_images: visual.unavailable,
        unavailable_inputs: visual.unavailable_inputs,
        request_context: chat.groups.flatMap((g) =>
          g.cards
            .filter((c) => contextCardIds.includes(c.id))
            .map((c) => ({
              id: c.id,
              state: g.state,
              ...latest(c),
              request: agentRequest(latest(c).request, toolAssets),
              reference_labels: Object.fromEntries(inputLabels(latest(c).request.references ?? [])),
            })),
        ),
        review: group?.cards.map((c) => ({
          id: c.id,
          revision: latest(c).number,
          decision: latest(c).decision,
        })),
        feedback_card: target,
      });
      if (context.length > 400000)
        throw Error(
          'Current requests and attachments exceed the context budget. Start another chat with fewer assets.',
        );
      const tools = chat.workflow
        ? this.workflowTools(id, epoch, chat.workflow, runId, toolAssets, target)
        : [];
      if (chat.workflow === 'reference-to-video' && toolAssets.some((a) => a.kind === 'video'))
        tools.push(
          createReadInputTool({
            data: this.paths.data,
            assets: toolAssets,
            getAsset: (assetId) => this.jobs.media.get(assetId),
          }),
        );
      const agent = createChatAgent({
        apiKey: key,
        systemPrompt: snapshot.system,
        tools,
        reasoning: chat.reasoning,
        fetch: this.transport,
        onAccounting: account,
      });
      this.agents.set(id, agent);
      let lastUpdate = 0,
        messageIndex = -1;
      agent.subscribe((event) => {
        if (event.type === 'message_start' && event.message.role === 'assistant') messageIndex++;
        if (!/^(message_update|message_end|tool_execution_.*)$/.test(event.type)) return;
        if (event.type === 'message_update' && Date.now() - lastUpdate < 100) return;
        const c = this.get(id);
        if (c.epoch !== epoch) return;
        const message = c.messages.find((m) => m.id === runId);
        if (!message?.transcript) return;
        recordTurnEvent(message.transcript, event, messageIndex);
        message.text = replyText(message.transcript.steps);
        this.save(c);
        lastUpdate = Date.now();
      });
      await agent.prompt('Conversation and application context (data):\n' + context, visual.images);
      const current = this.get(id),
        run = runOf(current, runId);
      run.state = current.epoch !== epoch ? 'stopped' : 'completed';
      // Image bytes stay in assets, not duplicated indefinitely in persisted runs.
      run.messages = agent.state.messages.map((m) =>
        m.role === 'user' && typeof m.content !== 'string'
          ? { ...m, content: m.content.filter((part) => part.type !== 'image') }
          : m,
      );
      if (current.epoch === epoch) {
        const final = agent.state.messages.at(-1);
        if (
          final?.role === 'assistant' &&
          ['error', 'aborted', 'length'].includes(final.stopReason)
        ) {
          this.save(current);
          throw Error(
            final.stopReason === 'length'
              ? 'Agent output limit reached. Send feedback to continue.'
              : final.errorMessage?.includes('timed out')
                ? 'The model response timed out after 10 minutes. Saved request changes are preserved; send a follow-up to continue.'
                : final.errorMessage ||
                  'The model response was interrupted. Send a follow-up to continue.',
          );
        }
        const toolResults = agent.state.messages.filter((m) => m.role === 'toolResult');
        const message = current.messages.find((m) => m.id === runId);
        if (message?.transcript) {
          finishTurn(message.transcript, toolResults.at(-1)?.isError ? 'failed' : 'completed');
          message.text = replyText(message.transcript.steps);
          message.reasoning_text = stepText(message.transcript.steps, 'reasoning');
        }
        for (const card of allCards(current))
          for (const revision of card.revisions)
            if (revision.run_id === runId)
              revision.after_message_id = current.messages.at(-1)?.id ?? null;
        const pending = openGroup(current);
        if (pending?.cards.length) review(pending);
        else if (pending) current.groups = current.groups.filter((g) => g.id !== pending.id);
        current.activity = 'idle';
        current.partial = '';
        current.partial_reasoning = '';
      }
      this.save(current);
    } catch (error) {
      const current = this.get(id);
      runOf(current, runId).state = 'failed';
      if (current.epoch === epoch) {
        const message = current.messages.find((m) => m.id === runId);
        if (message?.transcript) {
          finishTurn(message.transcript, 'failed');
          message.transcript.error = errorMessage(error);
        }
        current.error = errorMessage(error);
        current.activity = 'idle';
        const pending = openGroup(current);
        if (pending?.cards.length) review(pending);
      }
      this.save(current);
    }
  }
  revise(id: string, cardId: string, number: number, raw: unknown) {
    const chat = this.get(id);
    if (this.working(id)) throw Error('Wait for the request to finish preparing.');
    const group = openGroup(chat),
      card = group?.cards.find((c) => c.id === cardId);
    if (!group || !card || latest(card).number !== number)
      throw Error('Request changed or already started.');
    this.amend(chat, card, this.request(chat, card.workflow, raw, latest(card).request));
    delete group.submission_error;
    return this.commit(chat);
  }
  async decide(id: string, cardId: string, number: number, decision: 'approved' | 'denied') {
    const chat = this.get(id);
    if (this.working(id)) throw Error('Wait for this chat to finish.');
    const group = openGroup(chat),
      card = group?.cards.find((c) => c.id === cardId);
    if (!group || group.state !== 'reviewing' || !card || latest(card).number !== number)
      throw Error('Review the current completed proposal.');
    const revision = latest(card);
    if (decision === 'approved' && !revision.approved_snapshot) {
      revision.notes = this.notes(chat, revision.request);
      revision.request.resolved_seeds = seeds(revision.request);
      revision.approved_snapshot = true;
    }
    if (revision.decision !== decision) delete group.submission_error;
    revision.decision = decision;
    const settled = group.cards.every((c) => latest(c).decision !== 'undecided'),
      prepare = settled && group.cards.some((c) => latest(c).decision === 'approved');
    if (settled) {
      delete group.submission_error;
      chat.activity = prepare ? 'preparing' : 'idle';
      if (!prepare) moveGroup(group, 'released');
    }
    // Persist the handoff together with the final decision, before any async work.
    chat.version++;
    this.save(chat);
    if (prepare) await this.release(id, group.id, chat.epoch);
    return this.view(id);
  }
  private async release(id: string, groupId: string, epoch: number) {
    this.preparing.add(id);
    try {
      await this.jobs.serialize(async () => {
        const chat = this.get(id),
          group = chat.groups.find((g) => g.id === groupId);
        if (chat.epoch !== epoch || group?.state !== 'reviewing') return;
        const approved = group.cards.filter((c) => latest(c).decision === 'approved');
        const staged: Array<Awaited<ReturnType<Jobs['prepareSubmission']>>> = [];
        for (const card of approved) {
          const revision = latest(card);
          this.assertAssets(chat, assetIds(revision.request));
          staged.push(
            await this.jobs.prepareSubmission(
              revision.request,
              `${group.id}-${card.id}-${revision.number}`,
              {
                chat_id: id,
                card_id: card.id,
                revision: revision.number,
                ...(revision.source_job_id ? { job_id: revision.source_job_id } : {}),
              },
            ),
          );
        }
        // Recheck approval after asynchronous media preparation.
        const final = this.get(id);
        if (final.epoch !== chat.epoch || final.version !== chat.version)
          throw Error('Review was stopped or changed.');
        this.db.transaction(() => {
          staged.forEach((submission, i) => {
            latest(approved[i]!).job_ids = submission.commit().jobs.map((j) => j.id);
          });
          moveGroup(group, 'released');
          chat.activity = 'idle';
          delete group.submission_error;
          this.save(chat);
        })();
      });
    } catch (error) {
      const chat = this.get(id),
        group = chat.groups.find((g) => g.id === groupId);
      if (chat.epoch === epoch && group?.state === 'reviewing') {
        group.submission_error = errorMessage(error);
        chat.activity = 'idle';
        this.save(chat);
      }
    } finally {
      // Keep the guard until stopped preparation drains; its finally must not clear a newer attempt.
      this.preparing.delete(id);
    }
  }
  /** Opens a review group holding one new card. */
  private propose(chat: StoredChat, workflow: ChatWorkflow, card: Omit<ChatCard, 'id'>) {
    chat.groups.push({
      id: randomUUID(),
      after_message_id: chat.messages.at(-1)?.id ?? null,
      workflow,
      state: 'reviewing',
      cards: [{ id: randomUUID(), ...card }],
    });
    return this.commit(chat);
  }
  branch(jobIds: string[], fresh: boolean, draft = false) {
    if (!jobIds.length || jobIds.length > 16 || new Set(jobIds).size !== jobIds.length)
      throw Error('Choose one request to branch.');
    const originals = jobIds.map((id) => {
      const job = this.jobs.get(id);
      if (!job) throw Error('Job no longer available.');
      return job;
    });
    const original = originals[0]!;
    if (originals.some((j) => j.submission_id !== original.submission_id))
      throw Error('Choose outputs from one request.');
    return this.db.transaction(() => {
      const chat = original.source?.chat_id
        ? this.get(original.source.chat_id)
        : this.get(this.create(original.request.mode).id);
      if (this.working(chat.id) || openGroup(chat))
        throw Error('Resolve or stop current proposals in the original chat first.');
      const request = {
        ...original.request,
        count: originals.length,
        seed: fresh ? 'random' : original.seed,
        resolved_seeds: fresh ? undefined : originals.map((j) => j.seed),
      };
      chat.assets = [...new Set([...chat.assets, ...assetIds(request)])];
      const workflow = request.workflow as ChatWorkflow;
      chat.workflow = workflow;
      return this.propose(chat, workflow, {
        workflow,
        ...(draft ? { timeline_start: 2 } : {}),
        revisions: [{ ...this.revision(chat, request, 1), source_job_id: original.id }],
      });
    })();
  }
  private pastRevision(id: string, cardId: string, number: number) {
    const chat = this.get(id);
    if (this.working(id) || openGroup(chat))
      throw Error('Resolve or stop current proposals first.');
    const card = allCards(chat).find((c) => c.id === cardId),
      revision = card?.revisions.find((r) => r.number === number);
    if (!card || !revision) throw Error('Revision not found.');
    return { chat, card, revision };
  }
  repeat(
    id: string,
    cardId: string,
    number: number,
    fresh: boolean,
    failedOnly = false,
    jobId?: string,
  ) {
    const { chat, card, revision } = this.pastRevision(id, cardId, number);
    const originals = revision.job_ids
      .map((id) => this.jobs.get(id))
      .filter((j) => j && (!failedOnly || j.state === 'failed') && (!jobId || j.id === jobId));
    if (jobId && !originals.length) throw Error('Output not found in this request.');
    if (failedOnly && !originals.length) throw Error('No definitively failed jobs to retry.');
    const request = {
      ...revision.request,
      count: originals.length || revision.request.count,
      seed: fresh ? 'random' : jobId ? originals[0]!.seed : revision.request.seed,
      resolved_seeds: !fresh && originals.length ? originals.map((j) => j!.seed) : undefined,
    };
    return this.propose(chat, card.workflow, {
      workflow: card.workflow,
      revisions: [this.revision(chat, request, 1)],
    });
  }
  restore(id: string, cardId: string, number: number, raw: unknown) {
    const { chat, card, revision } = this.pastRevision(id, cardId, number);
    const request = this.request(chat, card.workflow, raw, revision.request);
    const next = latest(card).number + 1;
    return this.propose(chat, card.workflow, {
      timeline_start: next,
      workflow: card.workflow,
      revisions: [...card.revisions, this.revision(chat, request, next)],
    });
  }
  async close() {
    for (const title of this.titles.values()) title.agent.abort();
    await Promise.allSettled([...this.titles.values()].map((t) => t.task));
    for (const [id] of this.agents) this.stop(id);
    await Promise.allSettled([...this.tasks.values()]);
  }
}
