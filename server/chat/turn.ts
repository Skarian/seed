import { randomUUID } from 'node:crypto';
import type { Agent, AgentMessage } from '@earendil-works/pi-agent-core';
import type { ChatAccounting } from '../../shared/contracts/chat.js';
import { SeedError } from '../../shared/client-failure.js';
import { errorMessage } from '../core/http.js';
import {
  conversationMessages,
  compactConversation,
  toolAssetsOf,
  turnContext,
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
  toolFailure,
} from './provider.js';
import { chatPromptSnapshot, chatTitlePrompt } from './prompts.js';
import { turnTools } from './request-tools.js';
import {
  allCards,
  moveGroup,
  now,
  openGroup,
  review,
  runOf,
  type ChatStore,
  type StoredChat,
} from './store.js';
import { createReadInputTool, sampleInputs, selectedAssets } from './visual-context.js';

import { ChatQueue } from './queue.js';
const interrupted = 'The chat response was interrupted. Send a follow-up to continue.';
const titleFailed = 'Could not generate a chat title. Rename the chat or retry.';
type Turn = {
  id: string;
  epoch: number;
  runId: string;
  referenced: string[];
  failures: Map<string, string>;
};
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
  readonly queue: ChatQueue;
  private closing = false;
  private agents = new Map<string, Agent>();
  private tasks = new Map<string, Promise<void>>();
  private titles = new Map<string, { agent: Agent; task: Promise<void> }>();
  private store: ChatStore;
  private transport?: typeof fetch;
  constructor(store: ChatStore, transport?: typeof fetch) {
    this.store = store;
    this.queue = new ChatQueue(store);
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
  start(chat: StoredChat, key: string) {
    const { id, epoch } = chat;
    const next = () => {
      if (this.closing) return;
      const current = this.store.get(id);
      if (current.epoch !== epoch || !current.queued?.length) return;
      try {
        this.store.collectOutputs(current);
        this.start(current, key);
      } catch (error) {
        current.error = errorMessage(error, interrupted);
        this.store.save(current);
      }
    };
    const batch = this.queue.ready(chat, next);
    if (!batch.length) return false;
    const group = openGroup(chat);
    const recent = (group ?? chat.groups.at(-1))?.cards ?? [];
    const requests = batch.flatMap((m) => mentionedRequests(chat, m.text));
    const contextCards = [...new Set([...recent, ...requests])];
    const workflow =
      batch.filter((m) => m.workflow).at(-1)?.workflow ??
      (requests.at(-1) ?? recent.at(-1))?.workflow;
    const inputs = selectedAssets(this.store, chat, batch, requests, recent);
    const { text, assets, selected, referenced } = inputs;
    const snapshot = chatPromptSnapshot(this.store.paths, chat.mode, workflow ?? null);
    const needsTitle = !chat.messages.some((m) => m.role === 'user') && !chat.title_manual;
    chat.assets = [...new Set([...chat.assets, ...assets])];
    chat.messages.push(...batch);
    chat.queued?.splice(0, batch.length);
    if (!chat.queued?.length) delete chat.queued;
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
    const failures = new Map<string, string>();
    const turn = { id: chat.id, epoch: chat.epoch, runId, referenced, failures };
    const contextIds = contextCards.map((c) => c.id);
    const task = this.run(turn, key, selected, contextIds).finally(() => {
      this.tasks.delete(chat.id);
      this.agents.delete(chat.id);
      next();
    });
    this.tasks.set(chat.id, task);
    if (needsTitle)
      try {
        this.generateTitle(chat.id, text, key);
      } catch (error) {
        this.store.patch(
          chat.id,
          (current) => (current.title_error = errorMessage(error, titleFailed)),
        );
      }
    return true;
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
        if (!title) throw new SeedError('Title generation returned no title.');
        const chat = this.store.get(id);
        if (!chat.title_manual) {
          chat.title = title;
          this.store.save(chat);
        }
      } catch (error) {
        this.store.patch(id, (chat) => (chat.title_error = errorMessage(error, titleFailed)));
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
        current.error = errorMessage(error, interrupted);
        const message = current.messages.find((m) => m.id === turn.runId);
        if (message?.transcript) {
          finishTurn(message.transcript, 'failed');
          message.transcript.error = current.error;
        }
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
    const visual = await sampleInputs(store, selected, contextCards);
    if (store.get(turn.id).epoch !== turn.epoch) return undefined;
    const manifest = store.contextAssets(chat, [], turn.referenced);
    const toolAssets = toolAssetsOf(manifest);
    const history = conversationMessages(
      chat.messages.filter((m) => m.id !== turn.runId),
      toolAssets,
      contextCards,
    );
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
      if (store.get(turn.id).epoch !== turn.epoch) throw new SeedError('Stopped.');
      return finalText(summarizer, 'Conversation summarization did not complete.');
    });
    const afterSummary = store.get(turn.id);
    if (afterSummary.epoch !== turn.epoch) return undefined;
    afterSummary.summary = compact.summary;
    runOf(afterSummary, turn.runId).summary = compact.summary;
    store.save(afterSummary);
    const context = turnContext(chat, turn.runId, {
      manifest,
      toolAssets,
      loras: workflow ? store.eligibleLoras(chat.mode, workflow) : [],
      visual,
      compact,
      contextCardIds,
      jobs: store.chatJobs(chat),
    });
    const tools = turnTools(store, turn, toolAssets, {
      workflow: workflow ?? undefined,
      readInput: createReadInputTool({
        data: store.paths.data,
        assets: toolAssets,
        getAsset: (assetId) => store.jobs.media.get(assetId) ?? undefined,
      }),
    });
    const agent = createChatAgent({
      apiKey: key,
      systemPrompt: snapshot.system,
      tools,
      beforeStep: (active) => this.steer(turn, active, toolAssets),
      reasoning: chat.reasoning,
      fetch: this.transport,
      onAccounting: account,
    });
    if (afterSummary.queued?.length) {
      await this.steer(turn, agent, toolAssets);
      if (store.get(turn.id).epoch !== turn.epoch) return undefined;
    }
    return { agent, context, images: visual.images };
  }
  private async steer(
    turn: Turn,
    agent: Agent,
    tools: ReturnType<typeof toolAssetsOf>,
  ): Promise<void> {
    const { store } = this;
    const chat = store.get(turn.id),
      batch = this.queue.ready(chat);
    if (!batch.length || chat.epoch !== turn.epoch) return;
    const cards = batch.flatMap((m) => mentionedRequests(chat, m.text));
    const { selected, assets, referenced } = selectedAssets(store, chat, batch, cards);
    const visual = await sampleInputs(store, selected, cards);
    const current = store.get(turn.id);
    if (current.epoch !== turn.epoch) return;
    const ready = this.queue.ready(current);
    if (batch.some((m, i) => ready[i]?.id !== m.id)) {
      await this.steer(turn, agent, tools);
      return;
    }
    current.assets = [...new Set([...current.assets, ...assets])];
    const manifest = store.contextAssets(current, [], referenced);
    // Existing tool closures share this array. Keep earlier handles in place.
    tools.splice(0, tools.length, ...toolAssetsOf(manifest));
    const recent = conversationMessages(batch, tools, cards);
    const context = turnContext(current, turn.runId, {
      manifest,
      toolAssets: tools,
      visual,
      compact: { recent, summary: undefined },
      contextCardIds: cards.map((c) => c.id),
      jobs: store.chatJobs(current),
    });
    const text = 'New user messages (data):\n' + context;
    agent.steer({
      role: 'user',
      timestamp: Date.now(),
      content: [{ type: 'text', text }, ...visual.images],
    });
    current.queued?.splice(0, batch.length);
    const transcript = current.messages.at(-1)?.transcript;
    for (const message of batch)
      transcript?.steps.push({ kind: 'user', id: message.id, started_at: now() });
    current.messages.splice(-1, 0, ...batch);
    runOf(current, turn.runId).source_assets?.push(...assets);
    current.version++;
    store.save(current);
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
      recordTurnEvent(message.transcript, event, messageIndex, undefined, turn.failures);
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
      m.role === 'assistant' && m.errorMessage
        ? { ...m, errorMessage: stopError(m) }
        : m.role === 'toolResult' && m.isError
          ? {
              ...m,
              content: [{ type: 'text', text: turn.failures.get(m.toolCallId) ?? toolFailure }],
              details: undefined,
            }
          : m.role === 'user' && typeof m.content !== 'string'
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
        throw new SeedError(stopError(final));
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
  settled(id?: string) {
    return id === undefined ? Promise.allSettled(this.tasks.values()) : this.tasks.get(id);
  }
}
