import { SeedError } from '../../shared/client-failure.js';
import {
  isOpen,
  requestMentionPattern,
  type ChatCard,
  type ChatMessage,
  type MentionBinding,
} from '../../shared/contracts/chat.js';
import type { Mode } from '../../shared/contracts/common.js';
import { chatMentions } from '../../shared/chat-mentions.js';
import {
  displayLabels,
  displayPrompt,
  inputLabels,
  promptReferencePattern,
} from '../../shared/reference-labels.js';
import { workflowIds } from '../../shared/studio.js';
import { isVideoWorkflow } from '../../shared/workflows.js';
import { agentRequest, type ToolAsset } from './tool-inputs.js';
import { allCards, latest, openGroup, type ChatStore, type StoredChat } from './store.js';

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
/** The requests a message is most likely about, which the agent then reads in full. */
export function relevantRequests(chat: StoredChat, mentioned: ChatCard[]) {
  const open = openGroup(chat)?.cards;
  // A chosen version stands beside the open review, not beside newer finished ones.
  if (mentioned.length) return [...new Set([...mentioned, ...(open ?? [])])];
  const newest = open ?? chat.groups.at(-1)?.cards ?? [];
  // "The picture" often follows a video, and the other way round.
  const kinds = new Set(newest.map((c) => isVideoWorkflow(c.workflow)));
  const other = allCards(chat).filter((c) => !kinds.has(isVideoWorkflow(c.workflow)));
  return [...newest, ...other.slice(-1)];
}
/** What was said, for a summary, with the requests each reply prepared or changed. */
export const conversationMessages = (
  messages: ChatMessage[],
  assets: ToolAsset[],
  cards: ChatCard[],
) =>
  messages.map((m) => {
    const ids = cards.filter((c) => c.revisions.some((r) => r.run_id === m.id)).map((c) => c.id);
    return {
      role: m.role,
      text: agentText(m, assets),
      ...(ids.length ? { request_ids: ids } : {}),
    };
  });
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
/** A message as the agent reads it: each mentioned file by its handle. Old messages without
 *  stored bindings resolve source IDs only, never current request labels. */
export function agentText(
  { text, mention_bindings: stored }: Pick<ChatMessage, 'text' | 'mention_bindings'>,
  assets: ToolAsset[],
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
  return bindings.reduce((said, { token, asset_id, channel }) => {
    const handle = assets.find((a) => a.asset_id === asset_id)?.handle;
    return said.replaceAll(
      token,
      handle ? `[[${handle}${channel ? ':audio' : ''}]]` : '[Input no longer available]',
    );
  }, text);
}

const loraUses: Record<string, string> = {
  image: 'Krea images',
  fl: 'Text to video and first/last-frame guides',
};
/** Every LoRA of a chat, with the workflows that can use it. */
export function loraCatalog(store: ChatStore, mode: Mode) {
  const loras = new Map(
    workflowIds.flatMap((workflow) => store.eligibleLoras(mode, workflow)).map((l) => [l.id, l]),
  );
  return [...loras.values()].map((l) => ({
    id: l.id,
    revision: l.revision,
    name: l.name,
    version: l.version,
    description: l.description ?? '',
    trigger_words: l.trigger_words ?? [],
    default_scale: l.default_scale,
    min_scale: l.min_scale,
    max_scale: l.max_scale,
    workflows: workflowIds.filter((workflow) =>
      store.eligibleLoras(mode, workflow).some((other) => other.id === l.id),
    ),
    compatible_with: loraUses[l.route] ?? 'General image/video/audio references',
  }));
}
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
type Jobs = ReturnType<ChatStore['chatJobs']>;
/** A request's results in the order its card shows them: each file, or the state of its job. */
export const requestResults = (card: ChatCard, jobs: Jobs) =>
  latest(card)
    .job_ids.flatMap((id) => jobs.find((j) => j.id === id) ?? [])
    .flatMap(({ outputs, state }): Array<{ asset?: string; state: string }> =>
      outputs.length ? outputs.map((asset) => ({ asset, state })) : [{ state }],
    );

/** Where a file came from, and what it was made from when that is not a request of this chat. */
export function describeFile(
  store: ChatStore,
  {
    id,
    handle,
    manifest,
    cards,
    jobs,
  }: {
    id: string;
    handle: string;
    manifest: Manifest;
    cards: ChatCard[];
    jobs: Jobs;
  },
) {
  const file = manifest.find((m) => m.id === id);
  const { duration, job_id, source_asset_id, source_time_seconds: at } = file?.metadata ?? {};
  const made = cards
    .map((card) => ({ card, result: requestResults(card, jobs).findIndex((r) => r.asset === id) }))
    .find(({ result }) => result >= 0);
  // A still has no prompt of its own. The labels in a prompt number the files of its own request.
  const maker = at === undefined ? id : (source_asset_id ?? '');
  const saved = file?.kind && store.jobs.media.get(maker)?.metadata.prompt;
  return {
    handle,
    kind: file?.kind ?? 'missing',
    name: file?.name,
    ...(duration ? { duration_seconds: duration } : {}),
    made_by: made
      ? { request_id: made.card.id, result: made.result + 1 }
      : at !== undefined
        ? `a still taken at ${at.toFixed(1)}s of a video`
        : job_id
          ? 'generated in Seed earlier'
          : 'uploaded',
    ...(file?.note ? { note: file.note } : {}),
    ...(saved && !made
      ? { saved_prompt: saved.replace(promptReferencePattern, 'another reference file') }
      : {}),
  };
}

/** One request in full, as read_request and the state give it. */
export const fullRequest = (card: ChatCard, assets: ToolAsset[]) => {
  const { number, decision, request, start_error } = latest(card);
  const labels = Object.fromEntries(inputLabels(request.references ?? []));
  return {
    id: card.id,
    workflow: card.workflow,
    revision: number,
    decision,
    ...(start_error ? { start_error } : {}),
    request: agentRequest(request, assets),
    ...(request.references?.length ? { reference_labels: labels } : {}),
  };
};
const fullRequestsLimit = 100_000;
/** The chat as it is now, sent beside the user's words and not kept in the conversation. */
export function chatState(
  chat: StoredChat,
  parts: {
    manifest: Manifest;
    assets: ToolAsset[];
    batch: ChatMessage[];
    /** Requests to show in full. */
    cards: ChatCard[];
    mentioned: ChatCard[];
    jobs: Jobs;
  },
) {
  const { assets, batch, mentioned, jobs } = parts;
  const cards = allCards(chat);
  const handles = new Map(assets.map((a) => [a.asset_id, a.handle]));
  const newer = new Map(cards.map((c) => [c.based_on?.card_id, c.id]));
  const results = new Map(cards.map((c) => [c.id, requestResults(c, jobs)]));
  const made = new Set([...results.values()].flat().map((r) => r.asset));
  const attached = new Set(batch.flatMap((m) => m.assets));
  const full: ReturnType<typeof fullRequest>[] = [];
  let size = 0;
  for (const card of parts.cards) {
    const shown = fullRequest(card, assets);
    size += JSON.stringify(shown).length;
    if (size <= fullRequestsLimit) full.push(shown);
  }
  const status = (open: boolean, card: ChatCard) => {
    const { job_ids, decision } = latest(card);
    if (job_ids.length) return 'already started';
    return decision === 'undecided' ? (open ? 'waiting for Approve' : 'not approved') : decision;
  };
  const state = {
    requests: chat.groups.flatMap((g) =>
      g.cards.map((c) => ({
        id: c.id,
        workflow: c.workflow,
        makes: isVideoWorkflow(c.workflow) ? 'video' : 'picture',
        status: status(isOpen(g), c),
        ...(results.get(c.id)?.length
          ? { results: results.get(c.id)?.map((r) => handles.get(r.asset ?? '') ?? r.state) }
          : {}),
        ...(c.based_on ? { based_on: c.based_on.card_id } : {}),
        ...(mentioned.includes(c) ? { mentioned: true } : { newer_version: newer.get(c.id) }),
        prompt_start: latest(c).request.prompt.slice(0, 120),
      })),
    ),
    full_requests: full,
    files: parts.manifest.flatMap(({ id, name, note }) => {
      const asset = assets.find((a) => a.asset_id === id);
      if (!asset || attached.has(id) || (made.has(id) && !note)) return [];
      const { handle, kind, duration_seconds } = asset;
      return [{ handle, kind, name, duration_seconds, ...(note ? { note } : {}) }];
    }),
    // A mention can name one input of a request, such as one of two clips of a video.
    mentioned_inputs: batch
      .flatMap((m) => m.mention_bindings ?? [])
      .flatMap(({ asset_id, input_id, card_id, input_settings }) =>
        input_id && input_id !== handles.get(asset_id)
          ? [{ mentioned: handles.get(asset_id), input_id, request_id: card_id, input_settings }]
          : [],
      ),
    ...(mentioned.length
      ? {
          feedback: {
            on_requests: mentioned.map((c) => c.id),
            how: "The user chose these exact versions, even if newer ones exist. For a change, call edit_request with this request_id. It keeps this version's settings and makes a new request. Start from its prompt in full_requests and change only what the user asks. Newer versions have changes the user does not want here, unless the message asks for them.",
          },
        }
      : {}),
  };
  return { text: JSON.stringify(state), read: full };
}
