import { Type, type Static } from 'typebox';
import { Lora, LoraSource, type LoraFamily, type LoraRoute } from './contracts/loras.js';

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
  fl: 'Text / frame-guided video',
  ref: 'Reference video',
};
export const loraFamilyLabels: Record<LoraFamily, string> = { krea2: 'Krea 2', h3: 'MiniMax H3' };
export function familyRoutes(family: LoraFamily): LoraRoute[] {
  return family === 'krea2' ? ['image'] : ['fl', 'ref'];
}
