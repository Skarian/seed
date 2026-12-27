import type { Mode } from '../../shared/contracts/common.js';
import type { GenerationRequest } from '../../shared/contracts/generation.js';
import type { LoraRoute } from '../../shared/contracts/loras.js';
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
export const loraCatalog = (store: ChatStore, mode: Mode) =>
  store.readyLoras(mode).map((l) => ({
    id: l.id,
    revision: l.revision,
    name: l.name,
    works_in: loraUses[l.route],
    version: l.version,
    description: l.description ?? '',
    trigger_words: l.trigger_words ?? [],
    default_scale: l.default_scale,
    min_scale: l.min_scale,
    max_scale: l.max_scale,
  }));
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
/** Keeps the LoRAs that fit the request, or refuses ones the call chose that do not. Returns the
 *  names of those an edit left behind. */
export function fitLoras(store: ChatStore, request: GenerationRequest, chosen: boolean) {
  const ready = store.readyLoras(request.mode),
    route = loraRoute(request),
    fitting = ready.filter((l) => l.route === route);
  const fits = ({ id, revision }: { id: string; revision: string }) =>
    fitting.some((l) => l.id === id && l.revision === revision);
  const unfit = (request.loras ?? [])
    .filter((selection) => !fits(selection))
    .map(({ id }) => ready.find((l) => l.id === id) ?? { id, name: id, route: undefined });
  if (!unfit.length) return [];
  if (!chosen) {
    request.loras = request.loras?.filter(fits);
    return unfit.map((l) => l.name);
  }
  const usable = fitting.map(({ id, revision, name }) => ({ id, revision, name }));
  throw new ToolRequestError([
    {
      field: 'loras',
      message:
        unfit
          .map((l) =>
            !l.route
              ? `${l.id} is not in available_loras.`
              : l.route === route
                ? `${l.name} (${l.id}) has another revision.`
                : `${l.name} (${l.id}) works in ${loraUses[l.route]}.`,
          )
          .join(' ') + ` This request needs LoRAs for ${loraUses[route]}.`,
      fix: usable.length
        ? `Use only these, if they suit the request, and leave out the rest: ${JSON.stringify(usable)}`
        : 'No LoRA fits this request. Send loras as [] and tell the user.',
    },
  ]);
}
