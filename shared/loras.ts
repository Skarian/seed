import { Type, type Static } from 'typebox';
import { Lora, LoraSource, type LoraFamily, LoraRoute } from './contracts/loras.js';

/** The pinned LoRA source a request selected, and where a worker saves it. */
export const LoraSourceManifest = Type.Object({
  ...Type.Pick(Lora, ['id', 'name', 'revision', 'route']).properties,
  ...Type.Pick(LoraSource, ['url', 'sha256', 'size_bytes']).properties,
  path: Type.String(),
  source: LoraSource,
});
export type LoraSourceManifest = Static<typeof LoraSourceManifest>;
export const loraWorkflowLabels: Record<LoraRoute, string> = {
  image: 'Images',
  edit: 'Image to image',
  fl: 'Text / frame-guided video',
  ref: 'Reference video',
};
export const loraFamilyLabels: Record<LoraFamily, string> = {
  krea2: 'Krea 2',
  h3image: 'MiniMax H3 Image',
  h3: 'MiniMax H3',
};
export const routeFamily: Record<LoraRoute, LoraFamily> = {
  image: 'krea2',
  edit: 'h3image',
  fl: 'h3',
  ref: 'h3',
};
/** The catalogue entry a selection uses for `route`. A LoRA mapped to both video workflows has an
 *  entry for each, so a selection of one stands for the other. */
export function loraFor<L extends Pick<Lora, 'id' | 'revision' | 'route' | 'group_id'>>(
  selection: { id: string; revision: string },
  loras: L[],
  route: LoraRoute,
) {
  const own = loras.find((l) => l.id === selection.id && l.revision === selection.revision);
  return own && loras.find((l) => l.route === route && (l === own || l.group_id === own.group_id));
}
export const loraWorker = (route: LoraRoute) => (routeFamily[route] === 'h3' ? 'video' : 'image');
export function familyRoutes(family: LoraFamily): LoraRoute[] {
  return LoraRoute.enum.filter((route) => routeFamily[route] === family);
}
