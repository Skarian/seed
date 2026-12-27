import { Type, type Static } from 'typebox';
import { Value } from 'typebox/value';
import { optional } from '../../shared/contracts/common.js';
import { isVideoWorkflow, usesInputs } from '../../shared/workflows.js';
import {
  inputLabels,
  promptBindings,
  promptReferencePattern,
  type LabelInput,
} from '../../shared/reference-labels.js';
import { defaultPreferences, resolutionFamily } from '../../shared/resolution.js';
import { DEFAULT_VIDEO_DETAIL, DEFAULT_VIDEO_STEPS } from '../../shared/video-settings.js';
import { errorMessage } from '../core/http.js';
import { VideoRequestError, type RequestIssue } from '../requests/video.js';
import { imageRequest } from '../requests/workflows.js';
import type { GenerationRequest } from '../../shared/contracts/generation.js';
import { requestToolSchemas } from './prompts.js';
import {
  compileStablePrompt,
  normalizeSourceIds,
  prepareInput,
  ToolInput,
  ToolRequestError,
  type Candidate,
  type InputContext,
  type RequestToolContext,
} from './tool-inputs.js';

/** The field issues an error carries, or one request-level issue. */
export const issuesOf = (error: unknown): RequestIssue[] =>
  error instanceof VideoRequestError
    ? error.issues
    : [{ field: 'request', message: errorMessage(error) }];
/** What `prepareToolRequest` reads itself. It is looser than the workflow's tool schema in
 * prompts.ts so that unknown keys and invalid values come back as field issues with fixes:
 * `checkArguments` reports keys, and `imageRequest` each other setting under its own field. */
const ToolArguments = Type.Object({
  plan: optional.string,
  request_id: optional.string,
  prompt: optional.string,
  inputs: Type.Optional(Type.Array(ToolInput)),
});
type ToolArguments = Static<typeof ToolArguments>;
/** Checks a request tool call's arguments. The tool schema is stricter, so a model call fails
 * here only when it bypassed that schema. */
export function toolArguments(raw: unknown): ToolArguments {
  if (Value.Check(ToolArguments, raw)) {
    const { plan: _plan, ...settings } = raw;
    return settings;
  }
  throw new ToolRequestError(
    Value.Errors(ToolArguments, raw).map((error) => ({
      field:
        error.instancePath
          .slice(1)
          .replace(/\/(\d+)/g, '[$1]')
          .replaceAll('/', '.') || 'request',
      message: error.message,
    })),
  );
}
/** The prompt to save: stable tokens compiled to labels, or existing labels kept on their
 * inputs when only the inputs changed. */
function promptFor(context: RequestToolContext, args: ToolArguments, refs: Candidate[]) {
  const prompt = args.prompt ?? context.previous?.prompt ?? '';
  if (
    context.referenceMode === 'stable' &&
    usesInputs(context.workflow) &&
    args.prompt !== undefined
  )
    return compileStablePrompt(normalizeSourceIds(prompt, refs), refs, context.assets);
  if (!usesInputs(context.workflow) && /\[\[|<(?:Picture|Video|Audio)\s+\d+>/.test(prompt))
    throw new ToolRequestError([
      {
        field: 'prompt',
        message: `${context.workflow} takes no inputs, so it cannot use an existing picture, video or audio.`,
        fix: 'To change an existing request, use edit_request with its request_id. To start from an existing picture, send the same create_request with workflow image-to-image and inputs [{"asset": its handle, "role": "source"}], or with workflow reference-to-video for a video.',
      },
    ]);
  if (!context.previous || args.prompt !== undefined || args.inputs === undefined) return prompt;
  const before = promptBindings(context.previous.references ?? []),
    after = promptBindings(refs),
    byLabel = new Map([...before].map(([id, label]) => [label, after.get(id)]));
  return prompt.replace(promptReferencePattern, (label) => {
    const next = byLabel.get(label);
    if (!next)
      throw new ToolRequestError([
        {
          field: 'prompt',
          message: 'A prompt label no longer has the same input.',
          fix: 'Update the prompt together with the changed inputs.',
        },
      ]);
    return next;
  });
}
/** A new request's settings before a tool call's own apply. */
function newRequest({ workflow, mode }: RequestToolContext) {
  const video = isVideoWorkflow(workflow);
  const output = {
    aspect: workflow === 'image-to-image' ? 'source' : '16:9',
    size: defaultPreferences[resolutionFamily(workflow)],
    ...(video ? { duration_seconds: 5, format: 'video' } : {}),
  };
  const settings = { mode, count: video ? 3 : 5, seed: 'random', output };
  if (!video) return settings;
  return {
    ...settings,
    steps: DEFAULT_VIDEO_STEPS,
    detail: DEFAULT_VIDEO_DETAIL,
    audio: { output: 'generated' },
    references: [],
  };
}
/** The previous request, or a new one, with a tool call's flat settings applied. */
function candidate(context: RequestToolContext, args: Record<string, unknown>) {
  const has = (key: string) => Object.hasOwn(args, key);
  const base = context.previous ? structuredClone(context.previous) : newRequest(context);
  const request: Record<string, unknown> = { ...base, workflow: context.workflow };
  const output: Record<string, unknown> = { ...base.output };
  for (const key of ['steps', 'detail', 'loras', 'seed', 'note', 'mode'])
    if (has(key)) request[key] = args[key];
  if (has('batch_size')) request.count = args.batch_size;
  if (has('aspect_ratio')) output.aspect = args.aspect_ratio;
  if (has('duration_seconds')) output.duration_seconds = args.duration_seconds;
  if (has('audio_output')) request.audio = { output: args.audio_output };
  request.output = output;
  // Resolved output seeds belong to the source job, not a changed batch or starting seed.
  if (has('seed') || has('batch_size')) delete request.resolved_seeds;
  return request;
}
const toolField = (field: string) =>
  field
    .replace(/^references/, 'inputs')
    .replace('.range.', '.')
    .replace(/\.asset_id$/, '.asset')
    .replace(/^output\.aspect$/, 'aspect_ratio')
    .replace(/^output\.size$/, 'size')
    .replace(/^output\.duration_seconds$/, 'duration_seconds')
    .replace(/^output\.format$/, 'output_format')
    .replace(/^audio\.output$/, 'audio_output')
    .replace(/^count$/, 'batch_size');
/** Adds a request's validation issues under tool field names, unless an issue already explains them. */
function addRequestIssues(error: unknown, refs: LabelInput[], issues: RequestIssue[]) {
  for (const issue of issuesOf(error)) {
    const field = toolField(issue.field);
    if (
      issues.some((i) => i.field === field) ||
      ((field === 'prompt' || field === 'inputs') &&
        issues.some((i) => i.field.startsWith('inputs[')))
    )
      continue;
    const mapping = [...inputLabels(refs)].map(([id, label]) => `${label} = ${id}`).join('; ');
    issues.push({
      ...issue,
      field,
      ...(field !== 'prompt'
        ? {}
        : mapping
          ? { fix: 'Valid prompt labels for these inputs: ' + mapping + '.' }
          : {
              fix: 'These inputs have no numbered prompt labels. Describe frame guides without a numbered label.',
            }),
    });
  }
}
function checkArguments(
  context: RequestToolContext,
  args: ToolArguments,
  add: InputContext['add'],
) {
  const allowed = Object.keys(requestToolSchemas(context.workflow, context.mode).edit.properties);
  for (const key of Object.keys(args))
    if (!allowed.includes(key))
      add(
        key === 'size' ? 'size' : 'request',
        `Unknown setting for ${context.workflow}.`,
        'Remove this field. Use flat setting names from the tool schema.',
      );
  if (args.request_id !== undefined && !context.previous)
    add(
      'request_id',
      'No existing request was supplied for this edit.',
      'Use create_request for a new card.',
    );
  if (!context.previous && args.prompt === undefined)
    add('prompt', 'Provide the generation prompt.');
  if (context.previous && Object.keys(args).every((k) => k === 'request_id'))
    add('request', 'No changes were supplied.', 'Send at least one changed setting.');
}
/** Build and validate the entire candidate before callers save anything. Does not mutate context. */
export const prepareToolRequest = (context: RequestToolContext, raw: unknown) =>
  prepareRequest(context, toolArguments(raw));
export function prepareRequest(
  context: RequestToolContext,
  args: ToolArguments,
): GenerationRequest {
  const settings: Record<string, unknown> = args,
    issues: RequestIssue[] = [];
  const add: InputContext['add'] = (field, message, fix) => {
    issues.push({ field, message, ...(fix ? { fix } : {}) });
    return null;
  };
  checkArguments(context, args, add);
  const used = new Set<string>();
  const prepared = args.inputs
    ?.map((input, index) =>
      prepareInput(
        { ...context, add: (key, message, fix) => add(`inputs[${index}].${key}`, message, fix) },
        input,
        index === 0,
        used,
      ),
    )
    .filter((ref) => ref !== null);
  const request = candidate(context, settings);
  const refs: Candidate[] = prepared ?? context.previous?.references ?? [];
  if (prepared) request.references = prepared;
  let prompt = args.prompt ?? context.previous?.prompt ?? '';
  if (!issues.length)
    try {
      prompt = promptFor(context, args, refs);
    } catch (error) {
      if (!(error instanceof ToolRequestError)) throw error;
      issues.push(...error.issues);
    }
  try {
    const validated = imageRequest({ ...request, prompt });
    if (!issues.length) return validated;
  } catch (error) {
    addRequestIssues(error, refs, issues);
  }
  throw new ToolRequestError(issues);
}
export function requestToolResultError(error: unknown, operation: 'create' | 'edit') {
  return {
    ok: false,
    saved: false,
    errors: issuesOf(error),
    next_action:
      operation === 'create'
        ? 'Correct these fields and retry create_request. No request was created.'
        : 'Correct these fields and retry edit_request. The request is unchanged.',
  };
}
