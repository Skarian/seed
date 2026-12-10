import { checked, extraSeeds, invalidSeed, oneOf, videoRequest, within } from './video.js';
import { editRequest } from './image-edit.js';
import { ExecutionTarget, type GenerationRequest } from '../../shared/contracts/generation.js';
export type { GenerationRequest } from '../../shared/contracts/generation.js';
import { randomBytes } from 'node:crypto';
import { isResolutionSize } from '../../shared/resolution.js';
import { isRecord } from '../core/storage.js';

/** Output values only releases before October 2026 saved, mapped to their current equivalents. */
const retiredOutput: Record<string, Record<string, string> | undefined> = {
  size: { '720p': '768p', native: '768p' },
  format: { images: 'video' },
};
/** Parses a saved chat or job, giving each request output from an earlier release its current value. */
export const parseSavedRequests = (text: string): unknown =>
  JSON.parse(text, (key, value: unknown) =>
    key === 'output' && isRecord(value)
      ? Object.fromEntries(
          Object.entries(value).map(([field, v]) => [
            field,
            (typeof v === 'string' && retiredOutput[field]?.[v]) || v,
          ]),
        )
      : value,
  );

const onlyKeys = (value: Record<string, unknown>, allowed: string[]) =>
  Object.keys(value).every((k) => allowed.includes(k));
const validLora = (l: unknown) =>
  isRecord(l) &&
  onlyKeys(l, ['id', 'revision', 'scale']) &&
  typeof l.id === 'string' &&
  typeof l.revision === 'string' &&
  within(l.scale, 0, 4, false);

function textImageRequest(v: Record<string, unknown>) {
  const { prompt, output } = v;
  if (
    !onlyKeys(v, ['workflow', 'prompt', 'mode', 'output', 'seed', 'count']) ||
    typeof prompt !== 'string' ||
    !prompt.trim() ||
    prompt.length > 5000 ||
    !oneOf(v.mode, ['sfw', 'nsfw']) ||
    !isRecord(output) ||
    !onlyKeys(output, ['aspect', 'size']) ||
    !oneOf(output.aspect, ['16:9', '9:16']) ||
    !isResolutionSize('text-to-image', output.size, process.env.SEED_QUALIFY_RESOLUTIONS === '1')
  )
    throw new Error('Check the image settings.');
  const count = v.count ?? 1,
    seed = v.seed ?? 'random';
  if (!within(count, 1, 16) || invalidSeed(seed, extraSeeds(count)))
    throw new Error('Check the generation count and seed.');
  const { aspect, size } = output;
  return checked({
    workflow: 'text-to-image',
    prompt,
    mode: v.mode,
    output: { aspect, size },
    seed,
    count,
  });
}

/** The request without the fields every workflow shares: target, note, seeds and LoRAs. */
function baseRequest(value: unknown) {
  if (!isRecord(value)) throw new Error('Check the image settings.');
  if (value.workflow === 'image-to-image') return editRequest(value);
  if (value.workflow === 'text-to-video' || value.workflow === 'reference-to-video')
    return videoRequest(value);
  if (value.workflow !== 'text-to-image') throw new Error('Check the image settings.');
  return textImageRequest(value);
}

export function imageRequest(value: unknown): GenerationRequest {
  const { target, note, resolved_seeds, loras, ...rest } = isRecord(value) ? value : {};
  if (target !== undefined && !oneOf(target, ExecutionTarget.enum))
    throw Error('Choose Auto, This PC, or Cloud.');
  const request = baseRequest(isRecord(value) ? rest : value);
  checkShared(request, loras, note, resolved_seeds);
  return checked({
    ...request,
    ...(target !== undefined ? { target } : {}),
    ...(loras !== undefined ? { loras } : {}),
    ...(typeof note === 'string' && note.trim() ? { note: note.trim() } : {}),
    ...(resolved_seeds !== undefined ? { resolved_seeds } : {}),
  });
}

function checkShared(request: GenerationRequest, loras: unknown, note: unknown, resolved: unknown) {
  if (request.workflow === 'image-to-image' && Array.isArray(loras) && loras.length)
    throw Error('Image editing does not support LoRAs.');
  if (loras !== undefined && (!Array.isArray(loras) || loras.length > 3 || !loras.every(validLora)))
    throw Error('Check the LoRA selection.');
  if (note !== undefined && (typeof note !== 'string' || note.length > 4000))
    throw Error('Keep the note under 4000 characters.');
  if (
    resolved !== undefined &&
    (!Array.isArray(resolved) ||
      resolved.length !== request.count ||
      resolved.some((seed) => seed === 'random' || invalidSeed(seed)))
  )
    throw Error('Check the output seeds.');
}

export function seeds(request: GenerationRequest) {
  if (request.resolved_seeds) return [...request.resolved_seeds];
  const result = new Set<string>();
  while (result.size < request.count)
    result.add(
      request.seed === 'random'
        ? String(randomBytes(6).readUIntBE(0, 6))
        : String(BigInt(request.seed) + BigInt(result.size)),
    );
  return [...result];
}
