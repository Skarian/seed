import { randomUUID } from 'node:crypto';
import type { Agent, AgentMessage, AgentTool } from '@earendil-works/pi-agent-core';
import type { TSchema } from 'typebox';
import type { ChatAccounting, ChatCard, ChatMessageBody } from '../../shared/contracts/chat.js';
import { errorMessage } from '../core/http.js';
import {
  agentMentionContext,
  bindChatMentions,
  compactConversation,
  settingsOnlyMessage,
  toolAssetsOf,
  turnContext,
  type Scope,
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
import { chatPromptSnapshot, chatTitlePrompt, referenceMode, requestToolRules } from './prompts.js';
import { requestTools } from './request-tools.js';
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

/** One agent run of a chat, valid until the chat is stopped. */
type Turn = { id: string; epoch: number; runId: string };
const scope = (card: ChatCard): Scope => ({
  card_id: card.id,
  revision: latest(card).number,
  references: latest(card).request.references ?? [],
});
/** The chosen clips of each video the context requests use. */
function visualRanges(cards: ChatCard[]) {
  const ranges = new Map<string, VisualRange[]>();
  for (const ref of cards.flatMap((c) => latest(c).request.references ?? []))
    if (ref.range)
      ranges.set(ref.asset_id, [
        ...(ranges.get(ref.asset_id) ?? []),
        { ...ref.range, input_id: ref.id },
      ]);
  return ranges;
}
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
  /** Records the user's message and starts the agent turn that answers it. */
  start(chat: StoredChat, input: ChatMessageBody, key: string, target?: ChatCard) {
    const group = openGroup(chat);
    const contextCards = target
      ? [target]
      : ((group ?? chat.groups.filter((g) => g.workflow === chat.workflow).at(-1))?.cards ?? []);
    const mentionBindings = bindChatMentions(
      input.text,
      input.mention_bindings,
      this.store.contextAssets(chat),
      target ? scope(target) : undefined,
    );
    const mentioned = mentionBindings.map((binding) => binding.asset_id);
    this.store.assertAssets(chat, mentioned);
    const selected = this.selectedAssets(chat, input, mentioned, contextCards);
    const snapshot = chatPromptSnapshot(
      this.store.paths,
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
    const runId = randomUUID();
    chat.runs.push({
      id: runId,
      workflow: chat.workflow,
      source_assets: [...input.assets],
      target_request_id: target?.id,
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
      if (this.tasks.get(chat.id) === task) {
        this.tasks.delete(chat.id);
        this.agents.delete(chat.id);
      }
    });
    this.tasks.set(chat.id, task);
    if (needsTitle)
      try {
        this.generateTitle(chat.id, input.text, key);
      } catch (error) {
        this.store.patch(chat.id, (current) => (current.title_error = errorMessage(error)));
      }
  }
  /** The attachments a turn shows the agent: new, mentioned and request inputs, or else the
   * latest attachments, unless the message only changes settings. */
  private selectedAssets(
    chat: StoredChat,
    input: ChatMessageBody,
    mentioned: string[],
    contextCards: ChatCard[],
  ) {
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
      const agent = createChatAgent({
        apiKey: key,
        systemPrompt: prepared.system,
        tools: prepared.tools,
        reasoning: prepared.reasoning,
        fetch: this.transport,
        onAccounting: account,
      });
      this.agents.set(turn.id, agent);
      this.record(agent, turn);
      await agent.prompt(
        'Conversation and application context (data):\n' + prepared.context,
        prepared.images,
      );
      this.finish(agent, turn);
    } catch (error) {
      const current = this.store.get(turn.id);
      runOf(current, turn.runId).state = 'failed';
      if (current.epoch === turn.epoch) {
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
    const { prompt: snapshot, target_request_id: target } = runOf(chat, turn.runId);
    const contextCards = allCards(chat).filter((c) => contextCardIds.includes(c.id));
    const visual = await visualContext(
      store.paths.data,
      selected.map((assetId) => store.jobs.media.get(assetId)).filter((asset) => asset !== null),
      visualRanges(contextCards),
    );
    if (store.get(turn.id).epoch !== turn.epoch) return undefined;
    const manifest = store.contextAssets(chat);
    const toolAssets = toolAssetsOf(manifest);
    const scopes = contextCards.map(scope);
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
        loras: store.eligibleLoras(chat.mode, chat.workflow),
        visual,
        compact,
        contextCardIds,
      }),
    );
    if (context.length > 400000)
      throw Error(
        'Current requests and attachments exceed the context budget. Start another chat with fewer assets.',
      );
    const tools: AgentTool<TSchema, object>[] = chat.workflow
      ? requestTools(store, turn, chat.workflow, toolAssets, target)
      : [];
    if (chat.workflow === 'reference-to-video' && toolAssets.some((a) => a.kind === 'video'))
      tools.push(
        createReadInputTool({
          data: store.paths.data,
          assets: toolAssets,
          getAsset: (assetId) => store.jobs.media.get(assetId) ?? undefined,
        }),
      );
    return {
      context,
      images: visual.images,
      tools,
      system: snapshot.system,
      reasoning: chat.reasoning,
    };
  }
  /** Streams the agent's progress into the turn transcript. */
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
    for (const title of this.titles.values()) title.agent.abort();
    await Promise.allSettled([...this.titles.values()].map((t) => t.task));
  }
  /** The chats with a working agent. */
  active() {
    return [...this.agents.keys()];
  }
  settled() {
    return Promise.allSettled(this.tasks.values());
  }
}
