import type { MentionBinding, TurnStep } from '../../shared/contracts/chat.js';
import { chatMentions } from '../../shared/chat-mentions.js';
import {
  inputLabels,
  promptBindings,
  promptReferencePattern,
} from '../../shared/reference-labels.js';
import { isVideoWorkflow } from '../../shared/workflows.js';
import { videoDetail, videoSteps } from '../../shared/video-settings.js';
import type { InputReference } from '../library/media.js';
import type { GenerationRequest } from '../requests/workflows.js';
import { referenceMode } from './prompts.js';
import type { ToolAsset } from './tool-inputs.js';
import { latest, openGroup, runOf, type ChatStore, type StoredChat } from './store.js';
import type { visualContext } from './visual-context.js';

export interface ConversationLine {
  role: string;
  text: string;
}
export interface ConversationSummary {
  through: number;
  text: string;
}
/** Summarizes all but the latest messages once the recent conversation outgrows its budget. */
export async function compactConversation(
  history: ConversationLine[],
  previous: ConversationSummary | undefined,
  summarize: (input: string) => Promise<string>,
) {
  const start = previous?.through ?? 0;
  if (start > history.length) throw Error('Conversation summary is inconsistent with its history.');
  if (JSON.stringify(history.slice(start)).length <= 60000)
    return { summary: previous, recent: history.slice(start) };
  const through = Math.max(start, history.length - 8);
  if (through === start) return { summary: previous, recent: history.slice(start) };
  const input = JSON.stringify({
    previous_summary: previous?.text ?? '',
    earlier_messages: history.slice(start, through),
  });
  if (input.length > 200000)
    throw Error(
      'The earlier conversation exceeds the summarization budget. Start a new chat with the relevant assets.',
    );
  const text = (await summarize(input)).trim();
  if (!text || text.length > 16000)
    throw Error('Conversation summary did not complete within its budget. Try sending again.');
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
export type Scope = { card_id: string; revision: number; references: InputReference[] };
/** The request input a mention's numbered label names, when exactly one input has it. */
function labelledInput(mention: Mention, assetId: string, scope: Scope) {
  const matching = [...inputLabels(scope.references)].filter(
    ([id, label]) =>
      label === `<${mention.label}>` &&
      scope.references.some(
        (r) => r.id === (id.endsWith(':audio') ? id.slice(0, -6) : id) && r.asset_id === assetId,
      ),
  );
  return matching.length === 1 ? matching[0]?.[0].replace(/:audio$/, '') : undefined;
}
function scopedMention(inputId: string, assetId: string, scope: Scope | undefined) {
  const ref = scope?.references.find((r) => r.id === inputId && r.asset_id === assetId);
  if (!ref || !scope)
    throw Error(
      'Mentioned input instance changed. Reinsert the reference from the current request.',
    );
  return {
    input_id: inputId,
    card_id: scope.card_id,
    revision: scope.revision,
    input_settings: {
      role: ref.role,
      ...ref.range,
      ...(ref.include_audio !== undefined ? { include_audio: ref.include_audio } : {}),
      ...(ref.framing ? { framing: ref.framing } : {}),
    },
  };
}
function bindMention(
  mention: Mention,
  provided: MentionBinding[],
  assets: Array<{ id: string; kind?: string }>,
  scope: Scope | undefined,
): MentionBinding {
  const asset = assets.find((a) => a.id === mention.asset_id);
  if (!asset?.kind) throw Error('A mentioned input is no longer available in this chat.');
  const [explicit, conflicting] = provided.filter((b) => b.token === mention.token);
  if (conflicting) throw Error('This input mention has conflicting bindings.');
  if (
    explicit?.card_id !== undefined ||
    explicit?.revision !== undefined ||
    explicit?.input_settings !== undefined
  )
    throw Error('Mention revision scope is assigned by the server.');
  const audio =
    explicit?.channel === 'audio' || (/^Audio \d+$/.test(mention.label) && asset.kind === 'video');
  if (audio && asset.kind !== 'video')
    throw Error(
      'Soundtrack mentions require a video input. Audio files use their own input token.',
    );
  const inputId = explicit ? explicit.input_id : scope && labelledInput(mention, asset.id, scope);
  return {
    token: mention.token,
    asset_id: asset.id,
    ...(inputId !== undefined ? scopedMention(inputId, asset.id, scope) : {}),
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
      throw Error('Input mention binding does not match the message.');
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

/** Agent snapshots mirror the flat tool fields; canonical requests remain persisted unchanged. */
export function agentRequest(request: GenerationRequest, assets: ToolAsset[] = []) {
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
/** The latest request tool call of the turns since this run's target or attachments changed. */
function priorAttempt(chat: StoredChat, runId: string): TurnStep | undefined {
  const current = runOf(chat, runId);
  if (current.source_assets?.length) return undefined;
  for (const prior of chat.runs.filter((r) => r.id !== runId).reverse()) {
    if (prior.workflow !== chat.workflow || prior.target_request_id !== current.target_request_id)
      return undefined;
    const attempt = (chat.messages.find((m) => m.id === prior.id)?.transcript?.steps ?? [])
      .filter((s) => s.kind === 'tool' && /^(create|edit)_request$/.test(s.name ?? ''))
      .at(-1);
    if (attempt || prior.source_assets?.length) return attempt;
  }
  return undefined;
}
/** The text parts of a recorded tool result. */
function resultText(result: unknown) {
  const content: unknown =
    result && typeof result === 'object' && 'content' in result && result.content;
  return (Array.isArray(content) ? content : [])
    .flatMap((part: unknown) =>
      part && typeof part === 'object' && 'text' in part && typeof part.text === 'string'
        ? [part.text]
        : [],
    )
    .join('\n');
}
/** The unsaved request tool call of an earlier attempt at this run's target, if it failed. */
function lastAttempt(chat: StoredChat, runId: string) {
  const attempt = priorAttempt(chat, runId);
  if (!attempt || attempt.state === 'succeeded') return undefined;
  const text = resultText(attempt.result);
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
type Manifest = ReturnType<ChatStore['contextAssets']>;
/** The chat's attachments under the handles the request tools use. */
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
/** Everything a turn's agent is told about the chat, its attachments and its requests. */
export function turnContext(
  chat: StoredChat,
  runId: string,
  parts: {
    manifest: Manifest;
    toolAssets: ToolAsset[];
    loras: ReturnType<ChatStore['eligibleLoras']>;
    visual: Awaited<ReturnType<typeof visualContext>>;
    compact: Awaited<ReturnType<typeof compactConversation>>;
    contextCardIds: string[];
  },
) {
  const { manifest, toolAssets, visual } = parts;
  const defaultLabels = inputLabels(
    toolAssets.map((a) => ({ ...a, id: a.handle, role: 'reference' })),
  );
  return {
    available_loras: parts.loras.map((l) => ({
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
      name: manifest.find((m) => m.id === a.asset_id)?.name,
    })),
    images_in_order: visual.evidence.filter((e) => e.type === 'image').map((e) => e.asset_id),
    visual_evidence_in_order: visual.evidence,
    video_evidence_note:
      'Video images are sampled frames, not a full video. Audio has not been supplied. Do not claim to hear audio.',
    unavailable_images: visual.unavailable,
    unavailable_inputs: visual.unavailable_inputs,
    request_context: chat.groups.flatMap((g) =>
      g.cards
        .filter((c) => parts.contextCardIds.includes(c.id))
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
    feedback_card: runOf(chat, runId).target_request_id,
  };
}
