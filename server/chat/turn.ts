import { randomUUID } from 'node:crypto';
import type { Agent, AgentMessage } from '@earendil-works/pi-agent-core';
import type {
  ChatAccounting,
  ChatCard,
  ChatMessage,
  ChatMessageBody,
} from '../../shared/contracts/chat.js';
import { errorMessage } from '../core/http.js';
import {
  agentMentionContext,
  bindChatMentions,
  compactConversation,
  settingsOnlyMessage,
  toolAssetsOf,
  turnContext,
  requestScope,
  mentionedRequests,
} from './context.js';
import {
  createChatAgent,
  finalText,
  finishTurn,
  recordTurnEvent,
  replyText,
  stepText,
  stopError,
} from './provider.js';
import { chatPromptSnapshot, chatTitlePrompt } from './prompts.js';
import { turnTools } from './request-tools.js';
import {
  allCards,
  latest,
  moveGroup,
  now,
  openGroup,
  review,
  runOf,
  type ChatStore,
  type StoredChat,
} from './store.js';
import { createReadInputTool, visualContext, type VisualRange } from './visual-context.js';

type Turn = { id: string; epoch: number; runId: string };
/** Closes a finished turn: its transcript, where its revisions sit, and its review. */
function completeTurn(chat: StoredChat, runId: string, failed: boolean) {
  const message = chat.messages.find((m) => m.id === runId);
  if (message?.transcript) {
    finishTurn(message.transcript, failed ? 'failed' : 'completed');
    message.text = replyText(message.transcript.steps);
    message.reasoning_text = stepText(message.transcript.steps, 'reasoning');
  }
  const anchor = chat.messages.at(-1)?.id ?? null;
  for (const revision of allCards(chat).flatMap((c) => c.revisions))
    if (revision.run_id === runId) revision.after_message_id = anchor;
  const pending = openGroup(chat);
  if (pending?.cards.length) review(pending);
  else if (pending) chat.groups = chat.groups.filter((g) => g.id !== pending.id);
  chat.activity = 'idle';
  chat.partial = '';
  chat.partial_reasoning = '';
}

/** The agents working on chats: each chat's current turn and its first-message title. */
export class ChatTurns {
  private closing = false;
  private agents = new Map<string, Agent>();
  private tasks = new Map<string, Promise<void>>();
  private titles = new Map<string, { agent: Agent; task: Promise<void> }>();
  private store: ChatStore;
  private transport?: typeof fetch;
  constructor(store: ChatStore, transport?: typeof fetch) {
    this.store = store;
    this.transport = transport;
  }
  running(id: string) {
    return this.tasks.has(id);
  }
  abortTitle(id: string) {
    this.titles.get(id)?.agent.abort();
  }
  abort(id: string) {
    this.agents.get(id)?.abort();
  }
  message(
    chat: StoredChat,
    input: Omit<ChatMessageBody, 'version'>,
    previous?: ChatMessage,
  ): ChatMessage {
    if (!input.text.trim() || input.text.length > 16000)
      throw Error('Write a message of 1–16000 characters.');
    const requests = mentionedRequests(chat, input.text);
    const [only] = requests;
    const mentionBindings = bindChatMentions(
      input.text,
      input.mention_bindings,
      this.store.contextAssets(chat, input.assets),
      only && requests.length === 1 ? requestScope(only) : undefined,
    );
    this.store.assertAssets(
      chat,
      mentionBindings.map((b) => b.asset_id),
    );
    return {
      id: previous?.id ?? randomUUID(),
      role: 'user',
      text: input.text,
      workflow: input.workflow,
      mention_bindings: mentionBindings,
      assets: input.assets,
      created_at: previous?.created_at ?? now(),
    };
  }
  start(chat: StoredChat, key: string) {
    const batch = chat.queued;
    if (!batch?.length) return;
    const group = openGroup(chat);
    const recent = (group ?? chat.groups.at(-1))?.cards ?? [];
    const requests = batch.flatMap((m) => mentionedRequests(chat, m.text));
    const contextCards = [...new Set([...recent, ...requests])];
    const workflow =
      batch.filter((m) => m.workflow).at(-1)?.workflow ??
      (requests.at(-1) ?? recent.at(-1))?.workflow;
    const assets = [...new Set(batch.flatMap((m) => m.assets))];
    const mentioned = batch.flatMap((m) => m.mention_bindings?.map((b) => b.asset_id) ?? []);
    const text = batch.map((m) => m.text).join('\n');
    const inputs = requests.length ? requests : recent;
    const selected = this.selectedAssets(chat, { text, assets }, mentioned, inputs);
    const snapshot = chatPromptSnapshot(this.store.paths, chat.mode, workflow ?? null);
    const needsTitle = !chat.messages.some((m) => m.role === 'user') && !chat.title_manual;
    chat.assets = [...new Set([...chat.assets, ...assets])];
    chat.messages.push(...batch);
    delete chat.queued;
    if (group) moveGroup(group, 'revising');
    chat.activity = 'thinking';
    chat.error = null;
    chat.partial = '';
    chat.partial_reasoning = '';
    chat.version++;
    const runId = randomUUID();
    chat.runs.push({
      id: runId,
      workflow,
      source_assets: assets,
      prompt: snapshot,
      accounting: [],
      messages: [],
      state: 'running',
    });
    chat.messages.push({
      id: runId,
      role: 'assistant',
      text: '',
      assets: [],
      created_at: now(),
      transcript: { started_at: now(), state: 'running', steps: [] },
    });
    this.store.save(chat);
    const turn = { id: chat.id, epoch: chat.epoch, runId };
    const contextIds = contextCards.map((c) => c.id);
    const task = this.run(turn, key, selected, contextIds).finally(() => {
      this.tasks.delete(chat.id);
      this.agents.delete(chat.id);
      if (this.closing) return;
      const next = this.store.get(chat.id);
      try {
        if (next.queued?.length) this.store.collectOutputs(next);
        this.start(next, key);
      } catch (error) {
        next.error = errorMessage(error);
        this.store.save(next);
      }
    });
    this.tasks.set(chat.id, task);
    if (needsTitle)
      try {
        this.generateTitle(chat.id, text, key);
      } catch (error) {
        this.store.patch(chat.id, (current) => (current.title_error = errorMessage(error)));
      }
  }
  /** The attachments a turn shows the agent: new, mentioned and request inputs, or else the
   * latest attachments, unless the message only changes settings. */
  private selectedAssets(
    chat: StoredChat,
    input: Pick<ChatMessageBody, 'text' | 'assets'>,
    mentioned: string[],
    contextCards: ChatCard[],
  ) {
    const settingsOnly = settingsOnlyMessage(input.text);
    const inherited = settingsOnly
      ? []
      : contextCards.flatMap((c) => latest(c).request.references?.map((r) => r.asset_id) ?? []);
    const priorInputs =
      !input.assets.length && !inherited.length && !settingsOnly
        ? (chat.messages.filter((m) => m.role === 'user' && m.assets.length).at(-1)?.assets ?? [])
        : [];
    const selected = [...new Set([...input.assets, ...mentioned, ...inherited, ...priorInputs])];
    if (selected.filter((asset) => this.store.jobs.media.get(asset)?.kind === 'image').length > 9)
      throw Error('Choose at most nine images for this message.');
    return selected;
  }
  private generateTitle(id: string, firstMessage: string, key: string) {
    const agent = createChatAgent({
      apiKey: key,
      systemPrompt: chatTitlePrompt(this.store.paths),
      reasoning: false,
      maxTokens: 128,
      fetch: this.transport,
      onAccounting: (value) => this.store.patch(id, (chat) => (chat.title_accounting = [value])),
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
        const chat = this.store.get(id);
        if (!chat.title_manual) {
          chat.title = title;
          this.store.save(chat);
        }
      } catch (error) {
        this.store.patch(id, (chat) => (chat.title_error = errorMessage(error)));
      } finally {
        this.titles.delete(id);
      }
    })();
    this.titles.set(id, { agent, task });
  }
  private async run(turn: Turn, key: string, selected: string[], contextCardIds: string[]) {
    try {
      // Each provider response reports cumulative usage under one id.
      const account = (value: ChatAccounting) =>
        this.store.patch(turn.id, (c) => {
          const list = runOf(c, turn.runId).accounting;
          const prior = value.id ? list.findIndex((v) => v.id === value.id) : -1;
          list.splice(prior < 0 ? list.length : prior, 1, value);
        });
      const prepared = await this.prepare(turn, key, selected, contextCardIds, account);
      if (!prepared) return;
      const { agent, context, images } = prepared;
      this.agents.set(turn.id, agent);
      this.record(agent, turn);
      await agent.prompt('Conversation and application context (data):\n' + context, images);
      this.finish(agent, turn);
    } catch (error) {
      const current = this.store.get(turn.id);
      if (current.epoch === turn.epoch) {
        runOf(current, turn.runId).state = 'failed';
        const message = current.messages.find((m) => m.id === turn.runId);
        if (message?.transcript) {
          finishTurn(message.transcript, 'failed');
          message.transcript.error = errorMessage(error);
        }
        current.error = errorMessage(error);
        current.activity = 'idle';
        const pending = openGroup(current);
        if (pending?.cards.length) review(pending);
      }
      this.store.save(current);
    }
  }
  /** Samples the attachments, compacts the conversation and builds the turn's context. */
  private async prepare(
    turn: Turn,
    key: string,
    selected: string[],
    contextCardIds: string[],
    account: (value: ChatAccounting) => void,
  ) {
    const { store } = this,
      chat = store.get(turn.id);
    const { prompt: snapshot, workflow } = runOf(chat, turn.runId);
    const contextCards = allCards(chat).filter((c) => contextCardIds.includes(c.id));
    // Sample the clips the context requests chose from each video.
    const ranges = new Map<string, VisualRange[]>();
    for (const ref of contextCards.flatMap((c) => latest(c).request.references ?? []))
      if (ref.range)
        ranges.set(ref.asset_id, [
          ...(ranges.get(ref.asset_id) ?? []),
          { ...ref.range, input_id: ref.id },
        ]);
    const visual = await visualContext(
      store.paths.data,
      selected.map((assetId) => store.jobs.media.get(assetId)).filter((asset) => asset !== null),
      ranges,
    );
    if (store.get(turn.id).epoch !== turn.epoch) return undefined;
    const manifest = store.contextAssets(chat);
    const toolAssets = toolAssetsOf(manifest);
    const scopes = contextCards.map(requestScope);
    const history = chat.messages
      .filter((m) => m.role !== 'event' && m.id !== turn.runId)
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
      this.agents.set(turn.id, summarizer);
      await summarizer.prompt(input);
      if (store.get(turn.id).epoch !== turn.epoch) throw Error('Stopped.');
      return finalText(summarizer, 'Conversation summarization did not complete.');
    });
    const afterSummary = store.get(turn.id);
    if (afterSummary.epoch !== turn.epoch) return undefined;
    afterSummary.summary = compact.summary;
    runOf(afterSummary, turn.runId).summary = compact.summary;
    store.save(afterSummary);
    const context = JSON.stringify(
      turnContext(chat, turn.runId, {
        manifest,
        toolAssets,
        loras: workflow ? store.eligibleLoras(chat.mode, workflow) : [],
        visual,
        compact,
        contextCardIds,
        jobs: store.chatJobs(chat),
      }),
    );
    if (context.length > 400000)
      throw Error(
        'Current requests and attachments exceed the context budget. Start another chat with fewer assets.',
      );
    const tools = turnTools(store, turn, toolAssets, {
      workflow: workflow ?? undefined,
      readInput: toolAssets.some((a) => a.kind === 'video')
        ? createReadInputTool({
            data: store.paths.data,
            assets: toolAssets,
            getAsset: (assetId) => store.jobs.media.get(assetId) ?? undefined,
          })
        : undefined,
    });
    const agent = createChatAgent({
      apiKey: key,
      systemPrompt: snapshot.system,
      tools,
      reasoning: chat.reasoning,
      fetch: this.transport,
      onAccounting: account,
    });
    return { agent, context, images: visual.images };
  }
  private record(agent: Agent, turn: Turn) {
    let lastUpdate = 0,
      messageIndex = -1;
    agent.subscribe((event) => {
      if (event.type === 'message_start' && event.message.role === 'assistant') messageIndex++;
      if (!/^(message_update|message_end|tool_execution_.*)$/.test(event.type)) return;
      if (event.type === 'message_update' && Date.now() - lastUpdate < 100) return;
      const c = this.store.get(turn.id);
      if (c.epoch !== turn.epoch) return;
      const message = c.messages.find((m) => m.id === turn.runId);
      if (!message?.transcript) return;
      recordTurnEvent(message.transcript, event, messageIndex);
      message.text = replyText(message.transcript.steps);
      this.store.save(c);
      lastUpdate = Date.now();
    });
  }
  private finish(agent: Agent, turn: Turn) {
    const current = this.store.get(turn.id),
      run = runOf(current, turn.runId);
    run.state = current.epoch !== turn.epoch ? 'stopped' : 'completed';
    // Image bytes stay in assets, not duplicated indefinitely in persisted runs.
    run.messages = agent.state.messages.map((m): AgentMessage =>
      m.role === 'user' && typeof m.content !== 'string'
        ? { ...m, content: m.content.filter((part) => part.type !== 'image') }
        : m,
    );
    if (current.epoch === turn.epoch) {
      const final = agent.state.messages.at(-1);
      if (
        final?.role === 'assistant' &&
        ['error', 'aborted', 'length'].includes(final.stopReason)
      ) {
        this.store.save(current);
        throw Error(stopError(final));
      }
      const toolResults = agent.state.messages.filter((m) => m.role === 'toolResult');
      completeTurn(current, turn.runId, Boolean(toolResults.at(-1)?.isError));
    }
    this.store.save(current);
  }
  async stopTitles() {
    this.closing = true;
    for (const title of this.titles.values()) title.agent.abort();
    await Promise.allSettled([...this.titles.values()].map((t) => t.task));
  }
  active() {
    return [...this.tasks.keys()];
  }
  settled() {
    return Promise.allSettled(this.tasks.values());
  }
}
