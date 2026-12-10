import catalog from '../worker/resolutions.json' with { type: 'json' };

export type ImageSize = 'image-480' | 'image-768' | '2mp' | 'image-1440';
/** Internal target for Qwen edit auxiliary inputs. Never a user size choice. */
export const editAuxiliarySize = '1mp';
type EditSize = ImageSize | typeof editAuxiliarySize;
export type VideoSize = '480p' | '768p';
export type ResolutionSize = ImageSize | VideoSize;
export type ResolutionFamily = 'image' | 'video';
export type Dimensions = { width: number; height: number };
type ResolutionPreset = Dimensions & {
  id: ResolutionSize | EditSize;
  area?: number;
  released: boolean;
  internal?: boolean;
};
export type GeneratePreferences = { image: ImageSize; video: VideoSize };
export const defaultPreferences: GeneratePreferences = { image: 'image-768', video: '768p' };

/** Accepts a workflow id or a family name; callers preparing inputs pass the family. */
export function resolutionFamily(workflow: string): ResolutionFamily {
  return workflow === 'text-to-video' || workflow === 'reference-to-video' || workflow === 'video'
    ? 'video'
    : 'image';
}
export function sizeChoices(workflow: string, includeCandidates = false) {
  return (catalog[resolutionFamily(workflow)] as ResolutionPreset[]).filter(
    (p) => !p.internal && (includeCandidates || p.released),
  ) as Array<ResolutionPreset & { id: ResolutionSize }>;
}
export function isResolutionSize(
  workflow: string,
  value: unknown,
  includeCandidates = false,
): value is ResolutionSize {
  return sizeChoices(workflow, includeCandidates).some((p) => p.id === value);
}
export function editDimensions(
  width: number,
  height: number,
  size: EditSize = editAuxiliarySize,
): Dimensions {
  if (
    !Number.isFinite(width) ||
    !Number.isFinite(height) ||
    width < 32 ||
    height < 32 ||
    width * height > 100_000_000 ||
    width / height > 4 ||
    height / width > 4
  )
    throw Error(
      'Choose an image at least 32 pixels on each side, up to 100 megapixels, with an aspect ratio between 1:4 and 4:1.',
    );
  const preset = catalog.image.find((p) => p.id === size);
  if (!preset) throw Error('Unsupported image resolution.');
  const scale = Math.min(1, Math.sqrt(preset.area / (width * height)));
  return {
    width: Math.max(32, Math.round((width * scale) / 32) * 32),
    height: Math.max(32, Math.round((height * scale) / 32) * 32),
  };
}
export function resolveDimensions(
  workflow: string,
  size: ResolutionSize,
  aspect: string,
  source?: Dimensions,
): Dimensions {
  const preset = (catalog[resolutionFamily(workflow)] as ResolutionPreset[]).find(
    (p) => p.id === size,
  );
  if (!preset) throw Error('Unsupported resolution.');
  if (workflow === 'image-to-image') {
    if (!source) throw Error('Choose a source image first.');
    return editDimensions(source.width, source.height, size as ImageSize);
  }
  if (aspect !== '16:9' && aspect !== '9:16') throw Error('Choose a supported orientation.');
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
  for (const preset of sizeChoices(workflow, includeCandidates)) {
    const label = dimensionLabel(resolveDimensions(workflow, preset.id, aspect, source));
    if (!groups.has(label) || preset.id === selected) groups.set(label, { label, size: preset.id });
  }
  return [...groups.values()];
}
