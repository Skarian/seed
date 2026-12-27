import type { Mode } from '../../shared/contracts/common.js';
import type { GenerationRequest, LoraSelection } from '../../shared/contracts/generation.js';
import type { LoraRoute } from '../../shared/contracts/loras.js';
import { loraFor } from '../../shared/loras.js';
import { loraRoute } from '../../shared/workflows.js';
import type { ChatStore } from './store.js';
import { ToolRequestError } from './tool-inputs.js';

/** Which requests each kind of LoRA works in. Video LoRAs depend on the inputs too. */
const loraUses: Record<LoraRoute, string> = {
  image: 'text-to-image',
  edit: 'image-to-image',
  fl: 'text-to-video, or reference-to-video when every input is a first_frame or last_frame',
  ref: 'reference-to-video with at least one input of role reference',
};
/** Every LoRA of a chat, with the requests that can use it. */
export function loraCatalog(store: ChatStore, mode: Mode) {
  const ready = store.readyLoras(mode);
  return ready.flatMap((l) => {
    const entries = ready.filter((other) => other.group_id === l.group_id);
    if (entries[0] !== l) return [];
    return {
      id: l.id,
      revision: l.revision,
      // A saved request can hold the entry for its own kind of inputs.
      ...(entries.length > 1 ? { also_shown_as: entries.slice(1).map(({ id }) => id) } : {}),
      name: l.name,
      works_in: entries.map(({ route }) => loraUses[route]),
      version: l.version,
      description: l.description ?? '',
      trigger_words: l.trigger_words ?? [],
      default_scale: l.default_scale,
      min_scale: l.min_scale,
      max_scale: l.max_scale,
    };
  });
}
/** A LoRA does nothing without its trigger words. A prompt with no room for them still runs. */
export function addTriggers(store: ChatStore, request: GenerationRequest) {
  if (request.workflow !== 'text-to-image') return;
  const triggers = store
    .readyLoras(request.mode)
    .filter((l) => request.loras?.some((selection) => selection.id === l.id))
    .flatMap((l) => (l.trigger_words ?? []).slice(0, 1))
    .filter((word) => !request.prompt.toLowerCase().includes(word.toLowerCase()));
  const prompt = [...triggers, request.prompt].join(', ');
  if (prompt.length <= 5000) request.prompt = prompt;
}
/** Gives each selected LoRA its entry for the request's inputs. Refuses ones the call chose that
 *  do not fit, and otherwise leaves them out and returns their names. */
export function fitLoras(store: ChatStore, request: GenerationRequest, chosen: boolean) {
  const ready = store.readyLoras(request.mode),
    route = loraRoute(request),
    fitted = new Map<string, LoraSelection>(),
    unfit: string[] = [],
    reasons: string[] = [];
  for (const selection of request.loras ?? []) {
    const entry = loraFor(selection, ready, route);
    if (entry) {
      fitted.set(entry.id, { ...selection, id: entry.id, revision: entry.revision });
      continue;
    }
    const known = ready.find((l) => l.id === selection.id);
    unfit.push(known?.name ?? selection.id);
    reasons.push(
      !known
        ? `${selection.id} is not in available_loras.`
        : known.revision !== selection.revision
          ? `${known.name} has revision ${known.revision}.`
          : `${known.name} does not work in this request.`,
    );
  }
  if (unfit.length && chosen) {
    const usable = ready
      .filter((l) => l.route === route)
      .map(({ id, revision, name }) => ({ id, revision, name }));
    throw new ToolRequestError([
      {
        field: 'loras',
        message: `${reasons.join(' ')} This request needs LoRAs for ${loraUses[route]}.`,
        fix: usable.length
          ? `Use only these, if they suit the request, and leave out the rest: ${JSON.stringify(usable)}`
          : 'No LoRA fits this request. Send loras as [] and tell the user.',
      },
    ]);
  }
  if (request.loras) request.loras = [...fitted.values()];
  return unfit;
}
