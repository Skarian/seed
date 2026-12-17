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
export const loraWorker = (route: LoraRoute) => (routeFamily[route] === 'h3' ? 'video' : 'image');
export function familyRoutes(family: LoraFamily): LoraRoute[] {
  return LoraRoute.enum.filter((route) => routeFamily[route] === family);
}
