import { SeedError } from '../../shared/client-failure.js';
import {
  requestMentionPattern,
  type ChatCard,
  type ChatMessage,
  type MentionBinding,
  type TurnStep,
} from '../../shared/contracts/chat.js';
import { Type } from 'typebox';
import { Value } from 'typebox/value';
import { chatMentions } from '../../shared/chat-mentions.js';
import { optional } from '../../shared/contracts/common.js';
import { displayLabels, displayPrompt, inputLabels } from '../../shared/reference-labels.js';
import { referenceMode } from './prompts.js';
import { agentRequest, type ToolAsset } from './tool-inputs.js';
import { allCards, latest, openGroup, runOf, type ChatStore, type StoredChat } from './store.js';
import type { visualContext } from './visual-context.js';

/** Summarizes all but the latest messages once the recent conversation outgrows its budget. */
export async function compactConversation(
  history: Array<{ role: string; text: string }>,
  previous: StoredChat['summary'],
  summarize: (input: string) => Promise<string>,
) {
  const start = previous?.through ?? 0;
  if (start > history.length)
    throw new SeedError('Conversation summary is inconsistent with its history.');
  if (JSON.stringify(history.slice(start)).length <= 60000)
    return { summary: previous, recent: history.slice(start) };
  const through = Math.max(start, history.length - 8);
  if (through === start) return { summary: previous, recent: history.slice(start) };
  const input = JSON.stringify({
    previous_summary: previous?.text ?? '',
    earlier_messages: history.slice(start, through),
  });
  if (input.length > 200000)
    throw new SeedError(
      'The earlier conversation exceeds the summarization budget. Start a new chat with the relevant assets.',
    );
  const text = (await summarize(input)).trim();
  if (!text || text.length > 16000)
    throw new SeedError(
      'Conversation summary did not complete within its budget. Try sending again.',
    );
  return { summary: { through, text }, recent: history.slice(through) };
}

// Only omit visual context for narrowly recognized, entirely settings-only messages.
// Unrecognized or mixed requests keep the images; merely seeing them in an older turn is insufficient.
export function settingsOnlyMessage(text: string): boolean {
  const value = text
    .trim()
    .toLowerCase()
    .replace(/[.!?]+$/, '')
    .replace(/^please\s+/, '');
  return [
    /^(?:(?:set|change|use|make)\s+)?(?:the\s+)?seed\s+(?:(?:to|is)\s+)?(?:random|\d+)$/,
    /^(?:(?:set|change)\s+)?(?:the\s+)?(?:count|output count|number of outputs)\s+(?:to\s+)?\d+$/,
    /^(?:make|generate|create)\s+\d+\s+(?:outputs?|copies|variations)$/,
    /^(?:(?:set|change)\s+)?(?:the\s+)?(?:aspect ratio|aspect)\s+(?:to\s+)?(?:16:9|9:16)$/,
  ].some((pattern) => pattern.test(value));
}

type Mention = ReturnType<typeof chatMentions>[number];
/** A request revision whose inputs a message can mention. */
export const requestScope = (card: ChatCard) => ({
  card_id: card.id,
  revision: latest(card).number,
  references: latest(card).request.references ?? [],
});
export function mentionedRequests(chat: StoredChat, text: string) {
  const cards = allCards(chat);
  return [...text.matchAll(new RegExp(requestMentionPattern, 'g'))].map(([, , id]) => {
    const card = cards.find((c) => c.id === id);
    if (!card) throw new SeedError('A mentioned request is not in this chat.');
    return card;
  });
}
export function conversationMessages(
  messages: ChatMessage[],
  assets: ToolAsset[],
  cards: ChatCard[],
  all: ChatCard[] = [],
) {
  const scopes = cards.map(requestScope);
  /** The requests a reply prepared or changed, since its words rarely say which. */
  const prepared = (id: string) =>
    all.flatMap((c) => (c.revisions.some((r) => r.run_id === id) ? [c.id] : []));
  return messages
    .filter((m) => m.role !== 'event')
    .map((m) => {
      const ids = m.role === 'assistant' ? prepared(m.id) : [];
      return {
        role: m.role,
        ...agentMentionContext(m.text, m.mention_bindings, assets, scopes),
        ...(ids.length ? { request_ids: ids } : {}),
      };
    });
}
type Scope = ReturnType<typeof requestScope>;
/** The request input a mention names: its explicit id, or the one input with its numbered label. */
function scopedInput(mention: Mention, assetId: string, scope?: Scope, explicit?: MentionBinding) {
  const labelled = [...displayLabels(scope?.references ?? [])]
    .map(([id, label]) => [id.replace(/:audio$/, ''), label])
    .filter(
      ([id, label]) =>
        label === displayPrompt(`<${mention.label}>`) &&
        scope?.references.some((r) => r.id === id && r.asset_id === assetId),
    );
  const inputId = explicit
    ? explicit.input_id
    : labelled.length === 1
      ? labelled[0]?.[0]
      : undefined;
  if (inputId === undefined) return {};
  const ref = scope?.references.find((r) => r.id === inputId && r.asset_id === assetId);
  if (!ref || !scope)
    throw new SeedError(
      'Mentioned input instance changed. Reinsert the reference from the current request.',
    );
  const { role, range, include_audio, framing } = ref;
  return {
    input_id: inputId,
    card_id: scope.card_id,
    revision: scope.revision,
    input_settings: { role, ...range, include_audio, framing },
  };
}
function bindMention(
  mention: Mention,
  provided: MentionBinding[],
  assets: Array<{ id: string; kind?: string }>,
  scope: Scope | undefined,
): MentionBinding {
  const asset = assets.find((a) => a.id === mention.asset_id);
  if (!asset?.kind) throw new SeedError('A mentioned input is no longer available in this chat.');
  const [explicit, conflicting] = provided.filter((b) => b.token === mention.token);
  if (conflicting) throw new SeedError('This input mention has conflicting bindings.');
  if (
    explicit?.card_id !== undefined ||
    explicit?.revision !== undefined ||
    explicit?.input_settings !== undefined
  )
    throw new SeedError('Mention revision scope is assigned by the server.');
  const audio =
    explicit?.channel === 'audio' || (/^Audio \d+$/.test(mention.label) && asset.kind === 'video');
  if (audio && asset.kind !== 'video')
    throw new SeedError(
      'Soundtrack mentions require a video input. Audio files use their own input token.',
    );
  return {
    token: mention.token,
    asset_id: asset.id,
    ...scopedInput(mention, asset.id, scope, explicit),
    ...(audio ? { channel: 'audio' as const } : {}),
  };
}
/** Resolve at send time, then persist. Display numbering is never a source identifier.
 * The route schema bounds the bindings and their channel. */
export function bindChatMentions(
  text: string,
  provided: MentionBinding[] = [],
  assets: Array<{ id: string; kind?: string }>,
  scope?: Scope,
): MentionBinding[] {
  const mentions = chatMentions(text),
    bindings: MentionBinding[] = [];
  for (const value of provided)
    if (!mentions.some((m) => m.token === value.token && m.asset_id === value.asset_id))
      throw new SeedError('Input mention binding does not match the message.');
  for (const mention of mentions)
    if (!bindings.some((b) => b.token === mention.token))
      bindings.push(bindMention(mention, provided, assets, scope));
  return bindings;
}
/** Old messages without stored bindings resolve source IDs only, never current request labels. */
export function agentMentionContext(
  text: string,
  stored: MentionBinding[] | undefined,
  assets: Array<{ handle: string; asset_id: string; kind: string }>,
  activeScopes: Scope[] = [],
) {
  const bindings: MentionBinding[] =
    stored ??
    chatMentions(text).map((m) => ({
      token: m.token,
      asset_id: m.asset_id,
      ...(/^Audio \d+$/.test(m.label) &&
      assets.some((a) => a.asset_id === m.asset_id && a.kind === 'video')
        ? { channel: 'audio' as const }
        : {}),
    }));
  const resolved = bindings.map((binding) => {
    const asset = assets.find((a) => a.asset_id === binding.asset_id);
    const active = Boolean(
      binding.input_id &&
      activeScopes.some(
        (scope) =>
          scope.card_id === binding.card_id &&
          scope.revision === binding.revision &&
          scope.references.some(
            (ref) => ref.id === binding.input_id && ref.asset_id === binding.asset_id,
          ),
      ),
    );
    return {
      ...binding,
      source_handle: asset?.handle,
      available: Boolean(asset),
      ...(binding.input_id ? { historical_instance: !active } : {}),
      prompt_token: asset
        ? `[[${active ? binding.input_id : asset.handle}${binding.channel === 'audio' ? ':audio' : ''}]]`
        : undefined,
    };
  });
  let agentText = text;
  for (const binding of resolved)
    agentText = agentText.replaceAll(
      binding.token,
      binding.prompt_token ?? '[Input no longer available]',
    );
  return { text: agentText, ...(resolved.length ? { mention_bindings: resolved } : {}) };
}

/** The latest request tool call of the turns since the attachments changed. */
function priorAttempt(chat: StoredChat, runId: string): TurnStep | undefined {
  const current = runOf(chat, runId);
  if (current.source_assets?.length) return undefined;
  for (const prior of chat.runs.filter((r) => r.id !== runId).reverse()) {
    const attempt = (chat.messages.find((m) => m.id === prior.id)?.transcript?.steps ?? [])
      .filter((s) => s.kind === 'tool' && /^(create|edit)_request$/.test(s.name ?? ''))
      .at(-1);
    if (attempt || prior.source_assets?.length) return attempt;
  }
  return undefined;
}
/** A recorded tool result; its text parts carry the tool's JSON report. */
const ToolResult = Type.Object({ content: Type.Array(Type.Object({ text: optional.string })) });
/** The unsaved request tool call of the latest attempt, if it failed. */
function lastAttempt(chat: StoredChat, runId: string) {
  const attempt = priorAttempt(chat, runId);
  if (!attempt || attempt.state === 'succeeded') return undefined;
  const text = Value.Check(ToolResult, attempt.result)
    ? attempt.result.content.flatMap((part) => part.text ?? []).join('\n')
    : '';
  let result = attempt.result;
  if (text)
    try {
      result = JSON.parse(text);
    } catch {
      result = { message: text.slice(0, 3000), truncated: text.length > 3000 };
    }
  return { tool: attempt.name, input: attempt.input, saved: false, result };
}

const loraUses: Record<string, string> = {
  image: 'Krea images',
  fl: 'Text to video and first/last-frame guides',
};
/** The LoRAs a workflow may use, as the agent reads them. */
export const loraCatalog = (loras: ReturnType<ChatStore['eligibleLoras']>) =>
  loras.map((l) => ({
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
  }));
type Manifest = ReturnType<ChatStore['contextAssets']>;
export const toolAssetsOf = (manifest: Manifest) =>
  manifest.flatMap((a, index): ToolAsset[] =>
    a.kind
      ? [
          {
            handle: 'input' + (index + 1),
            asset_id: a.id,
            kind: a.kind,
            duration_seconds: Number(a.metadata?.duration) || undefined,
          },
        ]
      : [],
  );
/** Job order is the result order on the request card. */
export function requestOutputs(card: ChatCard, jobs: ReturnType<ChatStore['chatJobs']>) {
  return latest(card).job_ids.flatMap((id) => jobs.find((j) => j.id === id)?.outputs ?? []);
}
/** Everything a turn's agent is told about the chat, its attachments and its requests. */
export function turnContext(
  chat: StoredChat,
  runId: string,
  parts: {
    manifest: Manifest;
    toolAssets: ToolAsset[];
    loras?: ReturnType<ChatStore['eligibleLoras']>;
    visual: Awaited<ReturnType<typeof visualContext>>;
    compact: Awaited<ReturnType<typeof compactConversation>>;
    contextCardIds: string[];
    jobs: ReturnType<ChatStore['chatJobs']>;
  },
) {
  const { manifest, toolAssets, visual } = parts;
  const cards = allCards(chat);
  const shown = new Set([...parts.contextCardIds, ...cards.slice(-8).map((c) => c.id)]);
  const newer = new Map(cards.map((c) => [c.based_on?.card_id, c.id]));
  const message = parts.compact.recent
    .slice(parts.compact.recent.map((m) => m.role).lastIndexOf('assistant') + 1)
    .map((m) => m.text)
    .join('\n');
  const chosen = mentionedRequests(chat, message);
  const results = new Map(cards.map((card) => [card.id, requestOutputs(card, parts.jobs)]));
  const madeBy = new Map(
    cards.flatMap((card) =>
      (results.get(card.id) ?? []).map(
        (id, index) => [id, { request_id: card.id, result: index + 1 }] as const,
      ),
    ),
  );
  const handles = new Map(toolAssets.map((a) => [a.asset_id, a.handle]));
  const defaultLabels = inputLabels(
    toolAssets.map((a) => ({ ...a, id: a.handle, role: 'reference' })),
  );
  const text = JSON.stringify({
    available_loras: parts.loras && loraCatalog(parts.loras),
    worker_policy:
      'Approved requests queue for a compatible worker. Workers are rented and quit by the owner in the GPU panel; no chat tool acquires compute. Enabled local image workers download selected text-to-image LoRAs on first use and reuse cached files; adding LoRAs does not require local setup or an engine restart. Cloud workers install LoRAs when launched, so their installed inventory must match. Do not quote per-generation costs.',
    last_attempt: lastAttempt(chat, runId),
    earlier_conversation_summary: parts.compact.summary?.text,
    conversation: parts.compact.recent,
    assets: manifest,
    available_inputs: toolAssets.map((a) => ({
      ...a,
      ...(referenceMode() === 'direct' ? { prompt_label: defaultLabels.get(a.handle) } : {}),
      ...(a.kind === 'video'
        ? {
            soundtrack_token: '[[' + a.handle + ':audio]]',
            soundtrack_usage: 'Set include_audio true to use this soundtrack.',
          }
        : {}),
      prompt_token: '[[' + a.handle + ']]',
      made_by: madeBy.get(a.asset_id) ?? 'uploaded',
      name: manifest.find((m) => m.id === a.asset_id)?.name,
    })),
    visual_evidence_in_order: visual.evidence,
    pictures:
      'The pictures after this text are labeled. A finished result shows what came out; its prompt says what was asked for, and the two can differ. When the user reports a problem, look for it in the results and find the words that caused it. If you cannot see the problem, believe the user. If the prompt already asked for what is missing, sending the same words again will not fix it: say it more plainly, earlier and with a definite place, and remove what competes with it. Results of one request differ from each other, so "the second one" is result 2. Do not write accidental details of a result into the prompt unless the user likes them. Do not review results the user did not ask about. Video pictures are single frames; motion between them and sound are not shown.',
    unavailable_inputs: visual.unavailable_inputs,
    request_context: chat.groups.flatMap((g) =>
      g.cards
        .filter((c) => shown.has(c.id))
        .map((c) => ({
          id: c.id,
          state: g.state,
          ...latest(c),
          request: agentRequest(latest(c).request, toolAssets),
          reference_labels: Object.fromEntries(inputLabels(latest(c).request.references ?? [])),
        })),
    ),
    review: openGroup(chat)?.cards.map((c) => ({
      id: c.id,
      revision: latest(c).number,
      decision: latest(c).decision,
    })),
    // Internal request numbers follow card order across groups.
    requests: chat.groups
      .flatMap((g) => g.cards.map((c) => ({ g, c })))
      .map(({ g, c }, index) => ({
        number: index + 1,
        id: c.id,
        workflow: c.workflow,
        state: g.state,
        decision: latest(c).decision,
        jobs: parts.jobs
          .filter((j) => latest(c).job_ids.includes(j.id))
          .map(({ id, state }) => ({ id, state })),
        status: latest(c).job_ids.length
          ? 'already started: Approve is gone; to run it again, call edit_request with its batch_size'
          : latest(c).decision === 'undecided'
            ? 'waiting for the user to press Approve'
            : latest(c).decision,
        results: results.get(c.id)?.map((id) => handles.get(id) ?? id),
        ...(c.based_on ? { based_on: c.based_on.card_id } : {}),
        ...(chosen.includes(c) ? { mentioned: true } : { newer_version: newer.get(c.id) }),
        prompt_start: latest(c).request.prompt.slice(0, 120),
      })),
    // Last, beside the user's words: the exact versions they chose.
    ...(chosen.length
      ? {
          feedback: {
            user_message: message,
            on_requests: chosen.map((c) => ({
              request_id: c.id,
              workflow: c.workflow,
              request: agentRequest(latest(c).request, toolAssets),
            })),
            how: "The user chose these exact versions, even if newer ones exist. For a change, call edit_request with this request_id. It keeps this version's settings and makes a new request. Start from the prompt above and change only what user_message asks. Newer versions have changes the user does not want here, unless user_message asks for them.",
          },
        }
      : {}),
  });
  if (text.length > 400000)
    throw new SeedError(
      'Current requests and attachments exceed the context budget. Start another chat with fewer assets.',
    );
  return text;
}
