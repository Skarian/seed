import type { LoraFamily, LoraRoute, LoraSource } from './contracts/loras.js';

export type LoraSourceManifest = {
  id: string;
  name: string;
  revision: string;
  route: LoraRoute;
  path: string;
  url: string;
  sha256: string;
  size_bytes: number;
  source: LoraSource;
};
export const loraWorkflowLabels: Record<LoraRoute, string> = {
  image: 'Images',
  fl: 'Text / frame-guided video',
  ref: 'Reference video',
};
export const loraFamilyLabels: Record<LoraFamily, string> = { krea2: 'Krea 2', h3: 'MiniMax H3' };
export function familyRoutes(family: LoraFamily): LoraRoute[] {
  return family === 'krea2' ? ['image'] : ['fl', 'ref'];
}
