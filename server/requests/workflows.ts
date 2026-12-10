import { invalidSeed, videoRequest, within } from './video.js';
import { editRequest } from './image-edit.js';
import type { GenerationRequest } from '../../shared/contracts/generation.js';
export type { GenerationRequest } from '../../shared/contracts/generation.js';
import { randomBytes } from 'node:crypto';
import { isResolutionSize } from '../../shared/resolution.js';

export function imageRequest(value: unknown): GenerationRequest {
  const fields = value && typeof value === 'object' ? Object.keys(value) : [];
  if (fields.includes('target')) {
    const { target, ...rest } = value as GenerationRequest;
    if (!['auto', 'local', 'cloud'].includes(target as string))
      throw Error('Choose Auto, This PC, or Cloud.');
    return { ...imageRequest(rest), target };
  }
  if (['note', 'resolved_seeds', 'loras'].some((k) => fields.includes(k))) {
    const { note, resolved_seeds, loras, ...rest } = value as GenerationRequest;
    const request = imageRequest(rest);
    if (request.workflow === 'image-to-image' && loras?.length)
      throw Error('Image editing does not support LoRAs.');
    if (
      loras !== undefined &&
      (!Array.isArray(loras) ||
        loras.length > 3 ||
        loras.some(
          (l) =>
            !l ||
            Object.keys(l).some((k) => !['id', 'revision', 'scale'].includes(k)) ||
            typeof l.id !== 'string' ||
            typeof l.revision !== 'string' ||
            !Number.isFinite(l.scale) ||
            l.scale < 0 ||
            l.scale > 4,
        ))
    )
      throw Error('Check the LoRA selection.');
    if (note !== undefined && (typeof note !== 'string' || note.length > 4000))
      throw Error('Keep the note under 4000 characters.');
    if (
      resolved_seeds !== undefined &&
      (!Array.isArray(resolved_seeds) ||
        resolved_seeds.length !== request.count ||
        resolved_seeds.some((seed) => seed === 'random' || invalidSeed(seed)))
    )
      throw Error('Check the output seeds.');
    return {
      ...request,
      ...(loras ? { loras } : {}),
      ...(note?.trim() ? { note: note.trim() } : {}),
      ...(resolved_seeds ? { resolved_seeds } : {}),
    };
  }
  const v = value as GenerationRequest;
  if (v?.workflow === 'image-to-image') return editRequest(v);
  if (v?.workflow === 'text-to-video' || v?.workflow === 'reference-to-video')
    return videoRequest(v);
  const allowed = ['workflow', 'prompt', 'mode', 'output', 'seed', 'count'];
  if (
    !v ||
    Object.keys(v).some((k) => !allowed.includes(k)) ||
    v.workflow !== 'text-to-image' ||
    typeof v.prompt !== 'string' ||
    !v.prompt.trim() ||
    v.prompt.length > 5000 ||
    !['sfw', 'nsfw'].includes(v.mode) ||
    !v.output ||
    Object.keys(v.output).some((k) => !['aspect', 'size'].includes(k)) ||
    !['16:9', '9:16'].includes(v.output.aspect) ||
    !isResolutionSize(v.workflow, v.output.size, process.env.SEED_QUALIFY_RESOLUTIONS === '1')
  )
    throw new Error('Check the image settings.');
  const count = v.count ?? 1,
    seed = v.seed ?? 'random';
  if (!within(count, 1, 16) || invalidSeed(seed, count - 1))
    throw new Error('Check the generation count and seed.');
  return {
    workflow: v.workflow,
    prompt: v.prompt,
    mode: v.mode,
    output: { aspect: v.output.aspect, size: v.output.size },
    seed,
    count,
  };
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
