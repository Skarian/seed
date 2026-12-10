import type { GenerationRequest, InputReference } from '../../shared/contracts/generation.js';
import { MAX_EDIT_IMAGES } from '../../shared/workflows.js';
import { VideoRequestError, invalidSeed, within } from './video.js';
import { isResolutionSize } from '../../shared/resolution.js';

export function editRequest(value: any): GenerationRequest {
  const issues: Array<{ field: string; message: string }> = [];
  const add = (field: string, message: string) => issues.push({ field, message });
  const allowed = ['workflow', 'mode', 'prompt', 'references', 'output', 'seed', 'count'];
  if (Object.keys(value).some((k) => !allowed.includes(k)))
    add('request', 'Unsupported image editing setting.');
  if (typeof value.prompt !== 'string' || !value.prompt.trim() || value.prompt.length > 5000)
    add('prompt', 'Describe your edit in 1–5000 characters.');
  if (!['sfw', 'nsfw'].includes(value.mode)) add('mode', 'Invalid mode.');
  const qualify = process.env.SEED_QUALIFY_RESOLUTIONS === '1';
  if (
    !value.output ||
    value.output.aspect !== 'source' ||
    !isResolutionSize('image-to-image', value.output.size, qualify) ||
    Object.keys(value.output).some((k) => !['aspect', 'size'].includes(k))
  )
    add('output', 'Choose a supported image resolution; editing follows the source shape.');
  const refs: InputReference[] = Array.isArray(value.references) ? value.references : [];
  if (!refs.length || refs.length > MAX_EDIT_IMAGES)
    add('references', `Choose a source image and up to ${MAX_EDIT_IMAGES - 1} reference images.`);
  const ids = new Set<string>();
  refs.forEach((r, index) => {
    if (
      !r ||
      Object.keys(r).some((k) => !['id', 'asset_id', 'kind', 'role'].includes(k)) ||
      r.kind !== 'image' ||
      !['source', 'reference'].includes(r.role) ||
      typeof r.id !== 'string' ||
      !/^[-\w]{1,100}$/.test(r.id) ||
      typeof r.asset_id !== 'string' ||
      !/^[-\w]{1,100}$/.test(r.asset_id) ||
      ids.has(r.id)
    )
      add(`references[${index}]`, 'Choose a valid, distinct image input.');
    if (r) ids.add(r.id);
  });
  if (refs.filter((r) => r?.role === 'source').length !== 1)
    add('references', 'Choose exactly one source image to edit.');
  const seed = value.seed ?? 'random',
    count = value.count ?? 1;
  if (!within(count, 1, 16)) add('count', 'Choose a quantity from 1 to 16.');
  if (invalidSeed(seed, Number.isInteger(count) ? count - 1 : 0))
    add('seed', 'Choose a valid seed or Random.');
  if (issues.length) throw new VideoRequestError(issues);
  return {
    workflow: 'image-to-image',
    mode: value.mode,
    prompt: value.prompt.trim(),
    references: [
      ...refs.filter((r) => r.role === 'source'),
      ...refs.filter((r) => r.role === 'reference'),
    ],
    output: { aspect: 'source', size: value.output.size },
    seed,
    count,
  };
}
