import { randomUUID } from 'node:crypto';
import { Type, type Static } from 'typebox';
import { optional, type Mode } from '../../shared/contracts/common.js';
import { promptBindings, type LabelInput } from '../../shared/reference-labels.js';
import type { WorkflowId } from '../../shared/studio.js';
import type { InputReference } from '../library/media.js';
import { VideoRequestError, type RequestIssue } from '../requests/video.js';
import type { GenerationRequest } from '../requests/workflows.js';
import type { ReferenceMode } from './prompts.js';
export interface ToolAsset {
  handle: string;
  asset_id: string;
  kind: 'image' | 'video' | 'audio';
  duration_seconds?: number;
}
export interface RequestToolContext {
  workflow: WorkflowId;
  mode: Mode;
  assets: ToolAsset[];
  previous?: GenerationRequest;
  referenceMode?: ReferenceMode;
}
export class ToolRequestError extends VideoRequestError {
  name = 'ToolRequestError';
}
/** One input of a request tool call. `imageRequest` later checks its role and framing. */
export const ToolInput = Type.Object({
  asset: optional.string,
  replace_asset: optional.string,
  id: optional.string,
  instance: optional.string,
  role: optional.string,
  framing: optional.string,
  start_seconds: optional.number,
  duration_seconds: optional.number,
  include_audio: optional.boolean,
});
export type ToolInput = Static<typeof ToolInput>;
/** An input as the tool prepares it, before `imageRequest` checks its role and range. */
export type Candidate = LabelInput & {
  id: string;
  framing?: string;
  range?: { start_seconds?: number; duration_seconds?: number };
};
export type AddIssue = (field: string, message: string, fix?: string) => null;

/** Replaces stable [[input]] tokens with the provider's labels for these inputs. */
export function compileStablePrompt(
  prompt: string,
  refs: LabelInput[],
  assets: ToolAsset[] = [],
): string {
  const labels = promptBindings(refs),
    issues: RequestIssue[] = [];
  if (/<(?:Picture|Video|Audio)\s+\d+>/.test(prompt))
    issues.push({
      field: 'prompt',
      message: 'Use supplied [[input_handle]] tokens instead of numbered provider labels.',
    });
  const compiled = prompt.replace(/\[\[([^[\]]+)\]\]/g, (_all, handle: string) => {
    const audioId = handle.endsWith(':audio') ? handle.slice(0, -6) : undefined;
    const audioAlias =
      audioId !== undefined && refs.some((r) => r.id === audioId && r.kind === 'audio')
        ? labels.get(audioId)
        : undefined;
    // A source handle can name the common source of several selected clips, but
    // must never silently select one clip or merge their soundtrack channels.
    const sourceIds = new Set(
      assets
        .filter((asset) => asset.handle === handle && asset.kind === 'video')
        .map((asset) => asset.asset_id),
    );
    const clips =
      audioId === undefined && sourceIds.size === 1
        ? refs.filter((ref) => ref.kind === 'video' && sourceIds.has(ref.asset_id))
        : [];
    const clipLabels = clips.map((ref) => labels.get(ref.id ?? ref.asset_id));
    const sourceGroup =
      clips.length > 1 && clipLabels.every(Boolean)
        ? `the source video shared by ${clipLabels.slice(0, -1).join(', ')} and ${clipLabels.at(-1)}`
        : undefined;
    const label = labels.get(handle) ?? audioAlias ?? sourceGroup;
    if (!label) {
      const valid = [...labels.keys()].map((id) => `[[${id}]]`).join(', ');
      const disabledSoundtrack =
        audioId !== undefined &&
        refs.some((r) => r.id === audioId && r.kind === 'video' && !r.include_audio);
      issues.push({
        field: 'prompt',
        message: `Input token [[${handle}]] is not available in this request.`,
        fix: [
          valid
            ? `Available prompt tokens: ${valid}.`
            : 'This request has no available input tokens.',
          disabledSoundtrack
            ? 'That video soundtrack is excluded. Set include_audio true only if the user wants to use it; otherwise remove its soundtrack token.'
            : 'Use the input instance tokens above. Describe a shared source in plain words, such as "the source video", without a token.',
        ].join(' '),
      });
    }
    return label ?? _all;
  });
  if (!issues.length && (compiled.includes('[[') || compiled.includes(']]')))
    issues.push({
      field: 'prompt',
      message: 'An input token is incomplete. Use [[input_handle]].',
    });
  if (issues.length) throw new ToolRequestError(issues);
  return compiled;
}
/** The supplied asset an input uses: its new or replacement source, or the source of the
 * existing input it names. */
function sourceOf(
  context: RequestToolContext,
  input: ToolInput,
  named: InputReference | undefined,
  field: string,
  add: AddIssue,
) {
  if (
    input.replace_asset !== undefined &&
    (!named || input.asset !== undefined || input.instance !== undefined)
  )
    return add(
      field + '.replace_asset',
      'Replacement needs an existing id and cannot be combined with asset or instance.',
      'Use {id: existing_id, replace_asset: new_asset_handle}.',
    );
  const source = input.replace_asset ?? input.asset;
  const sources = context.assets.filter((a) =>
    source === undefined
      ? a.asset_id === named?.asset_id
      : a.handle === source || a.asset_id === source,
  );
  const asset =
    source === undefined && named
      ? (sources.find((a) => a.handle === named.id) ?? sources[0])
      : sources.length === 1
        ? sources[0]
        : undefined;
  if (!asset)
    return add(
      field + '.asset',
      source === undefined && !named
        ? 'Missing asset handle.'
        : 'Unknown or ambiguous asset handle.',
      `Copy a supplied asset handle: ${context.assets.map((a) => a.handle).join(', ')}.`,
    );
  if (named && input.asset !== undefined && asset.asset_id !== named.asset_id)
    return add(
      field + '.asset',
      'This asset differs from the existing input source.',
      'To reorder, list existing ids in the new order, e.g. [{id: "input2"}, {id: "input1"}]. To replace a source deliberately, use id with replace_asset.',
    );
  return asset;
}
/** Finds an input's asset and the existing input it continues, if any. */
function identify(context: RequestToolContext, raw: ToolInput, field: string, add: AddIssue) {
  const previous = context.previous?.references ?? [];
  if (raw.instance !== undefined && !/^[-\w]{1,100}$/.test(raw.instance))
    add(field + '.instance', 'Use a name of 1–100 letters, digits, underscores, or hyphens.');
  if (raw.instance !== undefined && raw.id !== undefined)
    add(
      field + '.instance',
      'Do not combine instance with id.',
      'Use id alone for an existing input; instance names a new input.',
    );
  // On creation an exact known source identity is unambiguous even if
  // the model placed it in id. Existing-request edits keep id semantics.
  const input =
    !context.previous &&
    raw.asset === undefined &&
    raw.id !== undefined &&
    context.assets.filter((a) => a.handle === raw.id || a.asset_id === raw.id).length === 1
      ? { ...raw, asset: raw.id, id: undefined }
      : raw;
  const named = input.id === undefined ? undefined : previous.find((r) => r.id === input.id);
  if (input.id !== undefined && !named)
    add(field + '.id', 'Unknown input id.', 'Copy an existing input id; omit id for a new input.');
  const asset = sourceOf(context, input, named, field, add);
  if (!asset) return null;
  if (named || input.id !== undefined || input.instance !== undefined || !context.previous)
    return { input, prior: named, asset };
  // An unnamed new input continues the only existing input that uses its source.
  const [match, other] = previous.filter((r) => r.asset_id === asset.asset_id);
  if (other)
    return add(
      field + '.asset',
      'This source belongs to multiple existing inputs.',
      'Copy the id of the clip or role to keep; use a distinct instance name only to add another input.',
    );
  return { input, prior: match, asset };
}
/** A new input, or the existing one it continues, moved to a replacement source if given. */
function startInput(
  prior: InputReference | undefined,
  asset: ToolAsset,
  id: string,
  first: boolean,
  editing: boolean,
): Candidate {
  if (!prior)
    return {
      id: /^[-\w]{1,100}$/.test(id) ? id : randomUUID(),
      asset_id: asset.asset_id,
      kind: asset.kind,
      role: editing && first ? 'source' : 'reference',
    };
  if (asset.asset_id === prior.asset_id) return structuredClone(prior);
  return {
    id: prior.id,
    asset_id: asset.asset_id,
    kind: asset.kind,
    role: 'reference',
    ...(asset.kind === 'image' && prior.framing ? { framing: prior.framing } : {}),
  };
}
/** Checks a video or audio input's role and clip range. */
function clipInput(
  ref: Candidate,
  input: ToolInput,
  asset: ToolAsset,
  field: string,
  add: AddIssue,
) {
  if (ref.role !== 'reference')
    add(
      field + '.role',
      `${asset.kind === 'video' ? 'Video' : 'Audio'} inputs must use role reference.`,
      'Only images can be first_frame or last_frame. General references may be combined with first/last image guides. Keep their roles explicit.',
    );
  if (input.framing !== undefined) add(field + '.framing', 'Framing applies only to images.');
  if (asset.kind === 'audio' && input.include_audio !== undefined) {
    if (!input.include_audio)
      add(
        field + '.include_audio',
        'A standalone audio input cannot have include_audio false.',
        'Remove that input from the list to exclude it; omit include_audio to keep it.',
      );
    delete ref.include_audio;
  }
  const range = (ref.range = {
    start_seconds: input.start_seconds ?? ref.range?.start_seconds,
    duration_seconds: input.duration_seconds ?? ref.range?.duration_seconds,
  });
  if (range.start_seconds === undefined)
    add(field + '.start_seconds', 'Provide the input clip start time as a number.');
  if (range.duration_seconds === undefined)
    add(field + '.duration_seconds', 'Provide the input clip duration, from 2 to 15 seconds.');
  // A missing time or source duration makes this comparison false.
  if (
    (range.start_seconds ?? NaN) + (range.duration_seconds ?? NaN) >
    (asset.duration_seconds ?? Infinity) + 0.001
  )
    add(
      field + '.duration_seconds',
      `The selected clip exceeds this source's ${asset.duration_seconds} second duration.`,
      'Shorten the clip or choose an earlier start.',
    );
  return ref;
}
/** Resolves one input against the supplied assets and the edited request's inputs. */
export function prepareInput(
  context: RequestToolContext,
  raw: ToolInput,
  field: string,
  first: boolean,
  used: Set<string>,
  add: AddIssue,
): Candidate | null {
  const found = identify(context, raw, field, add);
  if (!found) return null;
  const { input, prior, asset } = found;
  const id = prior?.id ?? input.instance ?? asset.handle;
  if (!prior && context.previous?.references?.some((r) => r.id === id))
    add(
      field + '.' + (input.instance === undefined ? 'asset' : 'instance'),
      'This name belongs to an existing input.',
      'Use its id to keep or edit that input, or give the new input a distinct instance name.',
    );
  if (used.has(id))
    add(
      field + '.asset',
      'This input handle is already used.',
      'Give each new input a distinct instance name, such as clipA and clipB.',
    );
  used.add(id);
  const ref = startInput(prior, asset, id, first, context.workflow === 'image-to-image');
  if (input.role !== undefined) ref.role = input.role;
  if (input.framing !== undefined) ref.framing = input.framing;
  if (input.include_audio !== undefined) ref.include_audio = input.include_audio;
  if (asset.kind !== 'image') return clipInput(ref, input, asset, field, add);
  for (const key of ['start_seconds', 'duration_seconds', 'include_audio'] as const)
    if (input[key] !== undefined)
      add(field + '.' + key, 'This setting does not apply to an image.');
  return ref;
}
/** A persisted source ID is also an unambiguous identity when this request uses that source once. */
export const normalizeSourceIds = (prompt: string, refs: Candidate[]) =>
  prompt.replace(/\[\[([^[\]]+)\]\]/g, (token, identity: string) => {
    const soundtrack = identity.endsWith(':audio'),
      key = soundtrack ? identity.slice(0, -6) : identity;
    const [match, other] = refs.filter((r) => r.asset_id === key);
    return refs.some((r) => r.id === key) || !match || other
      ? token
      : `[[${match.id}${soundtrack ? ':audio' : ''}]]`;
  });
