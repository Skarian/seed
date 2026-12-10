import type { GenerationRequest } from '../../shared/contracts/generation.js';
import { MAX_EDIT_IMAGES } from '../../shared/workflows.js';
import { isRecord } from '../core/storage.js';
import { VideoRequestError, checked, extraSeeds, invalidSeed, oneOf, within } from './video.js';
import { isResolutionSize } from '../../shared/resolution.js';

const onlyKeys = (value: Record<string, unknown>, allowed: string[]) =>
  Object.keys(value).every((k) => allowed.includes(k));
const validReference = (r: unknown, ids: Set<string>) =>
  isRecord(r) &&
  onlyKeys(r, ['id', 'asset_id', 'kind', 'role']) &&
  r.kind === 'image' &&
  oneOf(r.role, ['source', 'reference']) &&
  typeof r.id === 'string' &&
  /^[-\w]{1,100}$/.test(r.id) &&
  typeof r.asset_id === 'string' &&
  /^[-\w]{1,100}$/.test(r.asset_id) &&
  !ids.has(r.id);

export function editRequest(value: Record<string, unknown>): GenerationRequest {
  const issues: Array<{ field: string; message: string }> = [];
  const add = (field: string, message: string) => issues.push({ field, message });
  if (!onlyKeys(value, ['workflow', 'mode', 'prompt', 'references', 'output', 'seed', 'count']))
    add('request', 'Unsupported image editing setting.');
  const { output } = value,
    prompt =
      typeof value.prompt === 'string' && value.prompt.length <= 5000 ? value.prompt.trim() : '';
  if (!prompt) add('prompt', 'Describe your edit in 1–5000 characters.');
  if (!oneOf(value.mode, ['sfw', 'nsfw'])) add('mode', 'Invalid mode.');
  const qualify = process.env.SEED_QUALIFY_RESOLUTIONS === '1';
  const size =
    isRecord(output) &&
    output.aspect === 'source' &&
    onlyKeys(output, ['aspect', 'size']) &&
    isResolutionSize('image-to-image', output.size, qualify)
      ? output.size
      : undefined;
  if (!size)
    add('output', 'Choose a supported image resolution; editing follows the source shape.');
  const refs: unknown[] = Array.isArray(value.references) ? value.references : [];
  if (!refs.length || refs.length > MAX_EDIT_IMAGES)
    add('references', `Choose a source image and up to ${MAX_EDIT_IMAGES - 1} reference images.`);
  const ids = new Set<string>();
  refs.forEach((r, index) => {
    if (!validReference(r, ids))
      add(`references[${index}]`, 'Choose a valid, distinct image input.');
    if (isRecord(r) && typeof r.id === 'string') ids.add(r.id);
  });
  const role = (name: string) => refs.filter((r) => isRecord(r) && r.role === name);
  if (role('source').length !== 1) add('references', 'Choose exactly one source image to edit.');
  const seed = value.seed ?? 'random',
    count = value.count ?? 1;
  if (!within(count, 1, 16)) add('count', 'Choose a quantity from 1 to 16.');
  if (invalidSeed(seed, extraSeeds(count))) add('seed', 'Choose a valid seed or Random.');
  if (issues.length) throw new VideoRequestError(issues);
  return checked({
    workflow: 'image-to-image',
    mode: value.mode,
    prompt,
    references: [...role('source'), ...role('reference')],
    output: { aspect: 'source', size },
    seed,
    count,
  });
}
