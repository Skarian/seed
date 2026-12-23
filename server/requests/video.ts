import { SeedError } from '../../shared/client-failure.js';
import { Value } from 'typebox/value';
import { inputLabels } from '../../shared/reference-labels.js';
import { GenerationRequest, InputReference } from '../../shared/contracts/generation.js';
import { isRecord } from '../core/storage.js';
import { isResolutionSize } from '../../shared/resolution.js';
import { isVideoDetail, isVideoSteps } from '../../shared/video-settings.js';
export type RequestIssue = { field: string; message: string; fix?: string };
type Fields = Record<string, unknown>;
type Add = (field: string, message: string, fix?: string) => void;
export class VideoRequestError extends SeedError {
  issues: RequestIssue[];
  constructor(issues: RequestIssue[]) {
    super(issues.map((i) => `${i.field}: ${i.message}${i.fix ? ' ' + i.fix : ''}`).join('\n'));
    this.issues = issues;
    this.name = 'VideoRequestError';
  }
}
/** Whether `seed` is neither random nor a decimal seed that stays safe after `extra` more. */
export const invalidSeed = (seed: unknown, extra = 0) =>
  typeof seed !== 'string' ||
  (seed !== 'random' &&
    (!/^(0|[1-9][0-9]{0,15})$/.test(seed) || BigInt(seed) + BigInt(extra) > 9007199254740991n));
/** Whether `n` is a number from `min` to `max`, and a whole one unless `whole` is false. */
export const within = (n: unknown, min: number, max: number, whole = true): n is number =>
  typeof n === 'number' &&
  (whole ? Number.isInteger(n) : Number.isFinite(n)) &&
  n >= min &&
  n <= max;
/** Whether `value` has no key outside `allowed`. */
export const onlyKeys = (value: Record<string, unknown>, allowed: string[]) =>
  Object.keys(value).every((k) => allowed.includes(k));
export const oneOf = <T>(value: unknown, choices: readonly T[]): value is T =>
  choices.some((choice) => choice === value);
/** Seeds left after the first of `count` outputs, for `invalidSeed`. */
export const extraSeeds = (count: unknown) => (within(count, 1, Infinity) ? count - 1 : 0);
/**
 * The hand checks report each problem in words a person or the chat model can act on.
 * This last check gives the request its type and refuses anything they let through.
 */
export function checked(request: Fields): GenerationRequest {
  if (!Value.Check(GenerationRequest, request))
    throw new VideoRequestError([{ field: 'request', message: 'Check the request settings.' }]);
  return request;
}
const clipSeconds = (r: Fields) =>
  isRecord(r.range) && within(r.range.duration_seconds, 2, Infinity, false)
    ? r.range.duration_seconds
    : 0;
const unknownFields = (add: Add, v: Fields, allowed: string, field: string) => {
  for (const k of Object.keys(v))
    if (!allowed.split(' ').includes(k))
      add(field || 'request', 'Unknown setting.', 'Use only these fields: ' + allowed + '.');
};

function checkOutput(add: Add, output: unknown) {
  if (!isRecord(output)) return add('output', 'Provide aspect, size, and duration_seconds.');
  unknownFields(add, output, 'aspect size duration_seconds format', 'output');
  if (!oneOf(output.aspect, ['16:9', '9:16'])) add('output.aspect', 'Choose 16:9 or 9:16.');
  if (!isResolutionSize('video', output.size, process.env.SEED_QUALIFY_RESOLUTIONS === '1'))
    add('output.size', 'Choose a supported video resolution.');
  if (!within(output.duration_seconds, 5, 15))
    add(
      'output.duration_seconds',
      'Use a whole number from 5 to 15.',
      'This is the generated video length, not an input clip length.',
    );
  if (output.format !== undefined && output.format !== 'video')
    add(
      'output.format',
      'Videos are saved as videos. Use Pick Frame in the preview to save an image.',
    );
}

/** An input instance needs its own identifier; several may share one asset. */
function checkIdentity(add: Add, ref: Fields, field: string, ids: Set<string>) {
  if (typeof ref.id !== 'string' || !/^[-\w]{1,100}$/.test(ref.id))
    add(
      field + '.id',
      'Use an input identifier without spaces.',
      'Do not use a prompt label such as Picture 1.',
    );
  else if (ids.has(ref.id))
    add(
      field + '.id',
      'This input identifier is already used.',
      'Each input instance needs a distinct identifier.',
    );
  else ids.add(ref.id);
  if (typeof ref.asset_id !== 'string' || !/^[-\w]{1,100}$/.test(ref.asset_id))
    add(field + '.asset_id', 'Use an asset identifier from the supplied inputs.');
}

function checkReference(add: Add, ref: unknown, field: string, ids: Set<string>) {
  if (!isRecord(ref)) return add(field, 'Provide an input object.');
  unknownFields(add, ref, 'id asset_id kind role range include_audio framing', field);
  checkIdentity(add, ref, field, ids);
  const clip = oneOf(ref.kind, ['video', 'audio']);
  if (!clip && ref.kind !== 'image') add(field + '.kind', 'Choose image, video, or audio.');
  if (!oneOf(ref.role, ['reference', 'first_frame', 'last_frame']))
    add(field + '.role', 'Choose reference, first_frame, or last_frame.');
  else if (clip && ref.role !== 'reference')
    add(
      field + '.role',
      `${ref.kind === 'video' ? 'Video' : 'Audio'} inputs cannot be ${ref.role.replace('_', ' ')} guides.`,
      'Use role reference. Only images can be first_frame or last_frame.',
    );
  if (ref.framing !== undefined && !oneOf(ref.framing, ['fit', 'fill']))
    add(field + '.framing', 'Choose fit or fill.');
  if (ref.include_audio !== undefined && typeof ref.include_audio !== 'boolean')
    add(field + '.include_audio', 'Use true or false.');
  if (!clip) return;
  if (!isRecord(ref.range))
    return add(
      field + '.range',
      'Provide start_seconds and duration_seconds for this input clip.',
      'Use 2–15 seconds, within the source duration.',
    );
  unknownFields(add, ref.range, 'start_seconds duration_seconds', field + '.range');
  if (!within(ref.range.start_seconds, 0, Infinity, false))
    add(field + '.range.start_seconds', 'Use a number greater than or equal to 0.');
  if (!within(ref.range.duration_seconds, 2, 15, false))
    add(
      field + '.range.duration_seconds',
      'Choose a 2–15 second clip range.',
      'Use a number, not a quoted string.',
    );
}

export const mixedFrameLabels =
  'If any input has role "reference", only images with that role get <Picture N> labels, starting at 1. Describe first_frame and last_frame as "the first frame" and "the last frame". For a loop with one midpoint reference, only the midpoint is <Picture 1>.';

/** Limits across all inputs, and prompt mentions that must name one of them. */
function checkReferenceSet(add: Add, valid: Fields[], prompt: unknown) {
  const kind = (k: string) => valid.filter((r) => r.kind === k),
    seconds = (list: Fields[]) => list.reduce((n, r) => n + clipSeconds(r), 0),
    sounding = valid.filter(
      (r) => r.kind === 'audio' || (r.kind === 'video' && r.include_audio === true),
    );
  for (const k of ['image', 'video', 'audio'])
    if (kind(k).length > (k === 'image' ? 9 : 3))
      add('references', `Choose at most ${k === 'image' ? 9 : 3} ${k} inputs.`);
  for (const role of ['first_frame', 'last_frame'])
    if (valid.filter((r) => r.role === role).length > 1)
      add('references', `Choose only one ${role.replace('_', ' ')} image.`);
  for (const k of ['video', 'audio'])
    if (seconds(kind(k)) > 15)
      add('references', `Choose at most 15 seconds of ${k} across all input clips.`);
  if (seconds(sounding) > 15)
    add(
      'references',
      'Choose at most 15 seconds of audio including video soundtracks.',
      'Shorten input clips or turn off unneeded video soundtracks.',
    );
  const soundtracks = valid.filter((r) => r.kind === 'video' && r.include_audio).length;
  if (valid.length + soundtracks > 12 || kind('audio').length + soundtracks > 3)
    add('references', 'Choose at most 12 files and 3 audio clips, including video soundtracks.');
  const labels = [...inputLabels(valid.filter((r) => Value.Check(InputReference, r))).values()];
  if (
    typeof prompt === 'string' &&
    (prompt.includes('[removed reference]') ||
      [...prompt.matchAll(/<(Picture|Video|Audio)\s+(\d+)>/g)].some(
        ([token]) => !labels.includes(token),
      ))
  ) {
    const mixed =
      valid.some((r) => r.role === 'reference') && valid.some((r) => r.role !== 'reference');
    const fix = labels.length
      ? 'Valid prompt labels are ' + labels.join(', ') + '.'
      : 'These inputs have no numbered labels.';
    add(
      'prompt',
      'A reference mention does not match these inputs.',
      mixed ? fix + ' ' + mixedFrameLabels : fix,
    );
  }
}

function checkReferences(add: Add, value: Fields, references: unknown) {
  if (!Array.isArray(references)) return add('references', 'Provide an array of inputs.');
  if (references.length > 12) add('references', 'Choose at most 12 inputs.');
  if (value.workflow === 'reference-to-video' && !references.length)
    add('references', 'Ref to video needs at least one input.');
  if (value.workflow === 'text-to-video' && references.length)
    add(
      'references',
      'Text to video does not accept inputs.',
      'Use the reference-to-video workflow for images, video, or audio.',
    );
  const ids = new Set<string>();
  references.forEach((ref, index) => checkReference(add, ref, `references[${index}]`, ids));
  checkReferenceSet(add, references.filter(isRecord), value.prompt);
}

export function videoRequest(value: unknown): GenerationRequest {
  const issues: RequestIssue[] = [];
  const add: Add = (field, message, fix) =>
    void issues.push({ field, message, ...(fix ? { fix } : {}) });
  if (!isRecord(value))
    throw new VideoRequestError([{ field: 'request', message: 'Provide a request object.' }]);
  unknownFields(
    add,
    value,
    'workflow prompt mode output seed count references audio steps detail',
    '',
  );
  if (value.steps !== undefined && !isVideoSteps(value.steps))
    add('steps', 'Choose 10, 15, 20, or 30 video steps.');
  if (value.detail !== undefined && !isVideoDetail(value.detail))
    add('detail', 'Choose standard or full detail.');
  if (!oneOf(value.workflow, ['text-to-video', 'reference-to-video']))
    add('workflow', 'Choose text-to-video or reference-to-video.');
  if (typeof value.prompt !== 'string' || !value.prompt.trim() || value.prompt.length > 12000)
    add('prompt', 'Provide 1–12000 characters of prompt text.');
  if (!oneOf(value.mode, ['sfw', 'nsfw'])) add('mode', 'Check the request settings.');
  checkOutput(add, value.output);
  const count = value.count ?? 1,
    seed = value.seed ?? 'random';
  if (!within(count, 1, 16)) add('count', 'Use a whole number from 1 to 16.');
  if (invalidSeed(seed, extraSeeds(count)))
    add(
      'seed',
      'Use random or a nonnegative integer written as a string.',
      'The starting seed plus quantity minus one must not exceed 9007199254740991.',
    );
  const references = value.references ?? [];
  checkReferences(add, value, references);
  const audio = value.audio ?? { output: 'generated' };
  if (!isRecord(audio)) add('audio', 'Provide output: generated or silent.');
  else {
    unknownFields(add, audio, 'output', 'audio');
    if (!oneOf(audio.output, ['generated', 'silent']))
      add('audio.output', 'Choose generated or silent.');
  }
  if (issues.length) throw new VideoRequestError(issues);
  return checked({ ...value, seed, count, references, audio });
}
