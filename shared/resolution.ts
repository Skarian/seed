import { SeedError } from './client-failure.js';
import catalog from '../worker/resolutions.json' with { type: 'json' };
import {
  EditSize,
  ImageSize,
  LegacyImageSize,
  VideoSize,
  type GeneratePreferences,
  type ResolutionSize,
} from './contracts/generation.js';

export type ResolutionFamily = 'image' | 'edit' | 'video';
export type Dimensions = { width: number; height: number };
type ResolutionPreset = Dimensions & { id: ResolutionSize; released: boolean; legacy?: boolean };
const sizes: readonly string[] = [
  ...EditSize.enum,
  ...ImageSize.enum,
  ...LegacyImageSize.enum,
  ...VideoSize.enum,
];
const isSize = (id: string): id is ResolutionSize => sizes.includes(id);
const presets: Record<ResolutionFamily, ResolutionPreset[]> = {
  image: catalog.image.flatMap((p) => (isSize(p.id) ? [{ ...p, id: p.id }] : [])),
  edit: catalog.edit.flatMap((p) => (isSize(p.id) ? [{ ...p, id: p.id }] : [])),
  video: catalog.video.flatMap((p) => (isSize(p.id) ? [{ ...p, id: p.id }] : [])),
};
export const defaultPreferences: GeneratePreferences = {
  image: 'image-768',
  edit: 'edit-9mp',
  video: '768p',
};

/** Accepts a workflow id or a family name; callers preparing inputs pass the family. */
export function resolutionFamily(workflow: string): ResolutionFamily {
  if (workflow === 'edit' || workflow === 'image-to-image') return 'edit';
  return workflow === 'text-to-video' || workflow === 'reference-to-video' || workflow === 'video'
    ? 'video'
    : 'image';
}
/** The sizes a menu offers. A legacy size appears only while a saved request selects it. */
export function sizeChoices(workflow: string, includeCandidates = false) {
  return presets[resolutionFamily(workflow)].filter(
    (p) => !p.legacy && (includeCandidates || p.released),
  );
}
/** Whether a request may name `value`, including a legacy size a saved request kept. */
export function isResolutionSize(
  workflow: string,
  value: unknown,
  includeCandidates = false,
): value is ResolutionSize {
  return presets[resolutionFamily(workflow)].some(
    (p) => p.id === value && (includeCandidates || p.released),
  );
}
export function editDimensions(width: number, height: number, size?: ResolutionSize): Dimensions {
  if (
    !Number.isFinite(width) ||
    !Number.isFinite(height) ||
    width < 32 ||
    height < 32 ||
    width * height > 100_000_000 ||
    width / height > 4 ||
    height / width > 4
  )
    throw new SeedError(
      'Choose an image at least 32 pixels on each side, up to 100 megapixels, with an aspect ratio between 1:4 and 4:1.',
    );
  const preset = catalog.edit.find((p) => p.id === size);
  if (size && !preset) throw new SeedError('Unsupported image resolution.');
  const scale = Math.min(
    1,
    preset ? Math.sqrt(preset.area / (width * height)) : 2048 / Math.min(width, height),
  );
  return {
    width: Math.min(Math.floor(width / 32), Math.round((width * scale) / 32)) * 32,
    height: Math.min(Math.floor(height / 32), Math.round((height * scale) / 32)) * 32,
  };
}
export function resolveDimensions(
  workflow: string,
  size: ResolutionSize,
  aspect: string,
  source?: Dimensions,
): Dimensions {
  const preset = presets[resolutionFamily(workflow)].find((p) => p.id === size);
  if (!preset) throw new SeedError('Unsupported resolution.');
  if (workflow === 'image-to-image') {
    if (!source) throw new SeedError('Choose a source image first.');
    return editDimensions(source.width, source.height, size);
  }
  if (aspect !== '16:9' && aspect !== '9:16')
    throw new SeedError('Choose a supported orientation.');
  return aspect === '9:16'
    ? { width: preset.height, height: preset.width }
    : { width: preset.width, height: preset.height };
}
export function dimensionLabel(dimensions: Dimensions): string {
  return `${dimensions.width} × ${dimensions.height}`;
}

/** A small source may collapse multiple presets to the same menu row. */
export function resolutionOptions(
  workflow: string,
  aspect: string,
  selected: ResolutionSize,
  source?: Dimensions,
  includeCandidates = false,
) {
  const groups = new Map<string, { label: string; size: ResolutionSize }>();
  const saved = presets[resolutionFamily(workflow)].filter((p) => p.legacy && p.id === selected);
  for (const preset of [...sizeChoices(workflow, includeCandidates), ...saved]) {
    const label = dimensionLabel(resolveDimensions(workflow, preset.id, aspect, source));
    if (!groups.has(label) || preset.id === selected) groups.set(label, { label, size: preset.id });
  }
  return [...groups.values()];
}
