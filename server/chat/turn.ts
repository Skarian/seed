import { randomUUID } from 'node:crypto';
import type { Agent, AgentMessage } from '@earendil-works/pi-agent-core';
import type { Message } from '@earendil-works/pi-ai';
import type { ChatMessage } from '../../shared/contracts/chat.js';
import { SeedError } from '../../shared/client-failure.js';
import { errorMessage } from '../core/http.js';
import { mentionedRequests, relevantRequests, toolAssetsOf } from './context.js';
import { loraCatalog } from './loras.js';
import { chatHistory } from './history.js';
import {
  createChatAgent,
  finalText,
  finishTurn,
  recordTurnEvent,
  replyText,
  stepText,
  stopError,
  storedMessages,
  type ReportUsage,
} from './provider.js';
import { chatPromptSnapshot, chatTitlePrompt, editGuide } from './prompts.js';
import { turnTools, type Known } from './request-actions.js';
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
import { createReadInputTool, userMessage } from './visual-context.js';

import type { ToolAsset } from './tool-inputs.js';
import { ChatQueue } from './queue.js';
const interrupted = 'The chat response was interrupted. Send a follow-up to continue.';
const titleFailed = 'Could not generate a chat title. Rename the chat or retry.';
type Turn = {
  id: string;
  epoch: number;
  runId: string;
  batch: ChatMessage[];
  prompts: ReturnType<typeof chatPromptSnapshot>;
  /** Requests to show the agent in full, and those among them the user chose. */
  cards: string[];
  mentioned: string[];
  failures: Map<string, string>;
  /** The version to keep of each user message sent. */
  kept: Map<AgentMessage, Message>;
  seen: Set<string>;
  /** The closing message, when the last tool call carried it. */
  closing?: string;
};
const batchAssets = (batch: ChatMessage[]) => [...new Set(batch.flatMap((m) => m.assets))];
/** Closes a finished turn: its transcript, where its revisions sit, and its review. */
function completeTurn(chat: StoredChat, { runId, closing }: Turn, failed: boolean) {
  const message = chat.messages.find((m) => m.id === runId);
  const saved = allCards(chat).some((c) => latest(c).run_id === runId);
  if (message?.transcript) {
    const { steps } = message.transcript;
    // The agent sometimes saves a request and then says nothing.
    const text =
      closing ?? (saved && !failed && !replyText(steps).trim() ? 'Ready for you to review.' : '');
    if (text) steps.push({ id: 'closing', kind: 'text', text, started_at: now(), ended_at: now() });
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
    if (!batch[0]) return false;
    const group = openGroup(chat);
    const mentioned = mentionedRequests(chat, batch[0].text);
    const cards = relevantRequests(chat, mentioned);
    const assets = batchAssets(batch);
    this.store.assertAssets(chat, assets);
    const prompts = chatPromptSnapshot(
      this.store.paths,
      chat.mode,
      loraCatalog(this.store, chat.mode),
    );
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
    chat.runs.push({ id: runId, accounting: [], state: 'running' });
    chat.messages.push({
      id: runId,
      role: 'assistant',
      text: '',
      assets: [],
      created_at: now(),
      transcript: { started_at: now(), state: 'running', steps: [] },
    });
    this.store.save(chat);
    const turn: Turn = {
      id,
      epoch,
      runId,
      batch,
      prompts,
      cards: cards.map((c) => c.id),
      mentioned: mentioned.map((c) => c.id),
      failures: new Map(),
      kept: new Map(),
      seen: new Set(),
    };
    const task = this.run(turn, key).finally(() => {
      this.tasks.delete(chat.id);
      this.agents.delete(chat.id);
      next();
    });
    this.tasks.set(chat.id, task);
    if (needsTitle)
      try {
        this.generateTitle(chat.id, batch.map((m) => m.text).join('\n'), key);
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
  private async run(turn: Turn, key: string) {
    try {
      // All model calls in a run are sequential.
      const account: ReportUsage = (value, update) =>
        this.store.patch(turn.id, (c) => {
          const list = runOf(c, turn.runId).accounting;
          if (update) list[list.length - 1] = value;
          else list.push(value);
        });
      const prepared = await this.prepare(turn, key, account);
      if (!prepared) return;
      const { agent, message, tools } = prepared;
      const from = agent.state.messages.length;
      this.agents.set(turn.id, agent);
      this.record(agent, turn);
      await agent.prompt(message);
      this.finish(agent, turn, storedMessages(agent, tools, from, turn.kept));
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
  /** Rebuilds the conversation, summarizing it when it is long, and adds the user's message. */
  private async prepare(turn: Turn, key: string, account: ReportUsage) {
    const { store } = this,
      { prompts } = turn,
      chat = store.get(turn.id);
    const provider = { apiKey: key, fetch: this.transport, onAccounting: account };
    const stopped = () => store.get(turn.id).epoch !== turn.epoch;
    const manifest = store.contextAssets(chat);
    const assets = toolAssetsOf(manifest);
    const history = await chatHistory(store, chat, turn.runId, assets, async (input) => {
      const summarizer = createChatAgent({
        ...provider,
        systemPrompt: prompts.summarySystem,
        reasoning: false,
      });
      this.agents.set(turn.id, summarizer);
      await summarizer.prompt(input);
      const final = summarizer.state.messages.at(-1);
      return final?.role === 'assistant' && final.stopReason === 'stop'
        ? finalText(summarizer, 'Conversation summarization did not complete.').trim()
        : '';
    });
    if (stopped()) return undefined;
    turn.seen = history.seen;
    const cards = turn.cards.flatMap((id) => allCards(chat).find((c) => c.id === id) ?? []);
    // A new picture is usually there to be edited. Waiting for the agent to ask costs a step.
    const command = turn.batch[0]?.workflow;
    const editing = command
      ? command === 'image-to-image'
      : cards.some((c) => c.workflow === 'image-to-image') ||
        batchAssets(turn.batch).some((id) => manifest.find((m) => m.id === id)?.kind === 'image');
    const needsGuide = !history.hasEditGuide && editing;
    const message = await userMessage(store, chat, turn.batch, {
      manifest,
      assets,
      seen: turn.seen,
      cards,
      mentioned: cards.filter((c) => turn.mentioned.includes(c.id)),
      ...(needsGuide ? { guide: editGuide(store.paths) } : {}),
    });
    const current = store.get(turn.id);
    if (current.epoch !== turn.epoch) return undefined;
    current.summary = history.summary;
    // Kept now as well, so a restart does not lose the attached files.
    runOf(current, turn.runId).history = [message.kept];
    store.save(current);
    const known: Known = {
      revisions: new Map([
        ...allCards(chat).flatMap((c) =>
          history.runs.has(latest(c).run_id) ? [[c.id, latest(c).number] as const] : [],
        ),
        ...message.read.map((r) => [r.id, r.revision] as const),
      ]),
      editGuide: history.hasEditGuide || needsGuide,
    };
    const kit = turnTools(store, turn, assets, {
      known,
      readInput: createReadInputTool({
        data: store.paths.data,
        assets,
        getAsset: (assetId) => store.jobs.media.get(assetId) ?? undefined,
      }),
    });
    const agent = createChatAgent({
      ...provider,
      systemPrompt: prompts.system,
      messages: history.messages,
      tools: kit.tools,
      beforeStep: async (active) => {
        kit.nextStep();
        await this.steer(turn, active, assets);
      },
      finished: ({ content }) => {
        const calls = content.flatMap((part) => (part.type === 'toolCall' ? [part.id] : []));
        turn.closing = calls.length ? kit.closing(calls) : undefined;
        return Boolean(turn.closing);
      },
      reasoning: chat.reasoning,
    });
    this.sent(turn, message, batchAssets(turn.batch));
    if (current.queued?.length) {
      await this.steer(turn, agent, assets);
      if (stopped()) return undefined;
    }
    return { agent, message: message.live, tools: kit.tools };
  }
  /** Adds the messages the user sent while the agent works. */
  private async steer(turn: Turn, agent: Agent, assets: ToolAsset[]): Promise<void> {
    const { store } = this;
    const chat = store.get(turn.id),
      batch = this.queue.ready(chat);
    if (!batch.length || chat.epoch !== turn.epoch) return;
    chat.assets = [...new Set([...chat.assets, ...batchAssets(batch)])];
    const manifest = store.contextAssets(chat);
    // Existing tool closures share this array. Keep earlier handles in place.
    assets.splice(0, assets.length, ...toolAssetsOf(manifest));
    const message = await userMessage(store, chat, batch, { manifest, assets, seen: turn.seen });
    const current = store.get(turn.id);
    if (current.epoch !== turn.epoch) return;
    const ready = this.queue.ready(current);
    if (batch.some((m, i) => ready[i]?.id !== m.id)) {
      await this.steer(turn, agent, assets);
      return;
    }
    current.assets = [...new Set([...current.assets, ...chat.assets])];
    agent.steer(message.live);
    this.sent(turn, message, batchAssets(batch));
    runOf(current, turn.runId).history?.push(message.kept);
    current.queued?.splice(0, batch.length);
    const transcript = current.messages.at(-1)?.transcript;
    for (const sent of batch)
      transcript?.steps.push({ kind: 'user', id: sent.id, started_at: now() });
    current.messages.splice(-1, 0, ...batch);
    current.version++;
    store.save(current);
  }
  private sent(turn: Turn, message: Awaited<ReturnType<typeof userMessage>>, assets: string[]) {
    turn.kept.set(message.live, message.kept);
    for (const id of assets) turn.seen.add(id);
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
  private finish(agent: Agent, turn: Turn, history: Message[]) {
    const current = this.store.get(turn.id),
      run = runOf(current, turn.runId);
    run.state = current.epoch !== turn.epoch ? 'stopped' : 'completed';
    run.history = history;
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
      completeTurn(current, turn, Boolean(toolResults.at(-1)?.isError));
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
