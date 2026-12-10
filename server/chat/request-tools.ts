import { randomUUID } from 'node:crypto';
import type { AgentTool } from '@earendil-works/pi-agent-core';
import { Type, type Static, type TSchema } from 'typebox';
import type { ChatGroup } from '../../shared/contracts/chat.js';
import type { WorkflowId } from '../../shared/studio.js';
import { Value } from 'typebox/value';
import { isVideoWorkflow, usesInputs } from '../../shared/workflows.js';
import { imageRequest, type GenerationRequest } from '../requests/workflows.js';
import { VideoRequestError, type RequestIssue } from '../requests/video.js';
import { errorMessage } from '../core/http.js';
import { optional } from '../../shared/contracts/common.js';
import {
  inputLabels,
  promptBindings,
  promptReferencePattern,
  type LabelInput,
} from '../../shared/reference-labels.js';
import { defaultPreferences } from '../../shared/resolution.js';
import { DEFAULT_VIDEO_DETAIL, DEFAULT_VIDEO_STEPS } from '../../shared/video-settings.js';
import { agentRequest } from './context.js';
import { referenceMode, requestToolSchemas } from './prompts.js';
import { allCards, latest, openGroup, type ChatStore, type StoredChat } from './store.js';
import {
  compileStablePrompt,
  normalizeSourceIds,
  prepareInput,
  ToolInput,
  ToolRequestError,
  type AddIssue,
  type Candidate,
  type RequestToolContext,
  type ToolAsset,
} from './tool-inputs.js';
export { requestToolSchemas } from './prompts.js';

/** The field issues an error carries, or one request-level issue. */
const issuesOf = (error: unknown): RequestIssue[] =>
  error instanceof VideoRequestError
    ? error.issues
    : [{ field: 'request', message: errorMessage(error) }];
/** What `prepareToolRequest` reads itself. Every other setting passes to `imageRequest`,
 * which reports each invalid value under its own field. */
const ToolArguments = Type.Object({
  request_id: optional.string,
  prompt: optional.string,
  inputs: Type.Optional(Type.Array(ToolInput)),
});
type ToolArguments = Static<typeof ToolArguments>;
/** Checks a request tool call's arguments. The tool schema is stricter, so a model call fails
 * here only when it bypassed that schema. */
function toolArguments(raw: unknown): ToolArguments {
  if (Value.Check(ToolArguments, raw)) return raw;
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
          message: `${label} no longer has the same input.`,
          fix: 'Update the prompt together with the changed inputs.',
        },
      ]);
    return next;
  });
}
/** The unvalidated request: the edited one, or defaults, with the tool's settings applied. */
function candidate(context: RequestToolContext, args: Record<string, unknown>) {
  const video = isVideoWorkflow(context.workflow),
    previous = context.previous && structuredClone(context.previous),
    has = (key: string) => Object.hasOwn(args, key);
  const request: Record<string, unknown> = {
    ...(previous ?? {
      mode: context.mode,
      count: 1,
      seed: 'random',
      ...(video
        ? {
            steps: DEFAULT_VIDEO_STEPS,
            detail: DEFAULT_VIDEO_DETAIL,
            audio: { output: 'generated' },
            references: [],
          }
        : {}),
    }),
    workflow: context.workflow,
    ...Object.fromEntries(
      ['steps', 'detail', 'loras', 'seed', 'note', 'mode'].filter(has).map((k) => [k, args[k]]),
    ),
    ...(has('batch_size') ? { count: args.batch_size } : {}),
    output: {
      ...(previous?.output ?? {
        aspect: context.workflow === 'image-to-image' ? 'source' : '16:9',
        size: video ? defaultPreferences.video : defaultPreferences.image,
        ...(video ? { duration_seconds: 5, format: 'video' } : {}),
      }),
      ...(has('aspect_ratio') ? { aspect: args.aspect_ratio } : {}),
      ...(has('duration_seconds') ? { duration_seconds: args.duration_seconds } : {}),
    },
    ...(has('audio_output') ? { audio: { output: args.audio_output } } : {}),
  };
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
/** Reports unknown settings, and a create or edit call without what it needs. */
function checkArguments(context: RequestToolContext, args: ToolArguments, add: AddIssue) {
  const allowed = Object.keys(requestToolSchemas(context.workflow, context.mode).edit.properties);
  for (const key of Object.keys(args))
    if (!allowed.includes(key))
      add(
        key,
        'Unknown setting.',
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
export function prepareToolRequest(context: RequestToolContext, raw: unknown): GenerationRequest {
  const args = toolArguments(raw),
    settings: Record<string, unknown> = args,
    issues: RequestIssue[] = [];
  const add: AddIssue = (field, message, fix) => {
    issues.push({ field, message, ...(fix ? { fix } : {}) });
    return null;
  };
  checkArguments(context, args, add);
  const used = new Set<string>();
  const prepared = args.inputs
    ?.map((input, index) =>
      prepareInput(context, input, `inputs[${index}]`, index === 0, used, add),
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
/** What a request tool reports after saving. */
export type SavedRequest = {
  ok: true;
  saved: true;
  request_id: string;
  revision: number;
  request: ReturnType<typeof agentRequest>;
  reference_labels: Record<string, string>;
};
/** The create_request and edit_request tools of one turn. A saved card is recorded at once. */
export function requestTools(
  store: ChatStore,
  turn: { id: string; epoch: number; runId: string },
  workflow: WorkflowId,
  assets: ToolAsset[],
  target?: string,
): AgentTool<TSchema, SavedRequest>[] {
  const initial = store.get(turn.id),
    snapshots = new Map(allCards(initial).map((c) => [c.id, latest(c).number]));
  const schemas = requestToolSchemas(
    workflow,
    initial.mode,
    store.eligibleLoras(initial.mode, workflow).length > 0,
  );
  let feedback = target;
  /** The open review and the card a call edits: the named card, or the feedback card. */
  const edited = (current: StoredChat, operation: 'create' | 'edit', requestId?: string) => {
    if (current.epoch !== turn.epoch || current.workflow !== workflow)
      throw Error('This run is no longer active.');
    const group = openGroup(current);
    if (group && group.workflow !== workflow)
      throw Error('Resolve the current review before changing workflows.');
    const editId = operation === 'edit' ? requestId : feedback;
    const card = group?.cards.find((c) => c.id === editId);
    if ((operation === 'edit' || editId !== undefined) && !card)
      throw Error(
        'Request not found. Use a request_id listed in current review. A failed create has no request_id.',
      );
    if (card && snapshots.get(card.id) !== latest(card).number)
      throw Error(
        'Request changed after this agent started. Read the current request before editing; no changes were saved.',
      );
    return { group, card };
  };
  const save = (operation: 'create' | 'edit', raw: unknown): SavedRequest => {
    const current = store.get(turn.id),
      args = toolArguments(raw),
      { group, card } = edited(current, operation, args.request_id);
    const request = prepareToolRequest(
      {
        workflow,
        mode: current.mode,
        assets,
        previous: card && latest(card).request,
        referenceMode: referenceMode(),
      },
      args,
    );
    store.checkRequest(current, request, 'Input is not attached to this chat.');
    const open: ChatGroup = group ?? {
      id: randomUUID(),
      after_message_id: current.messages.filter((m) => m.role === 'user').at(-1)?.id ?? null,
      workflow,
      state: 'assembling',
      cards: [],
    };
    if (!group) current.groups.push(open);
    if (card) store.amend(current, card, request);
    else if (open.cards.length >= 16) throw Error('A review supports at most 16 requests.');
    const saved = card ?? {
      id: randomUUID(),
      workflow,
      revisions: [store.revision(current, request, 1)],
    };
    if (!card) open.cards.push(saved);
    latest(saved).run_id = turn.runId;
    snapshots.set(saved.id, latest(saved).number);
    if (feedback === saved.id) feedback = undefined;
    delete open.submission_error;
    store.save(current);
    return {
      ok: true,
      saved: true,
      request_id: saved.id,
      revision: latest(saved).number,
      request: agentRequest(request, assets),
      reference_labels: Object.fromEntries(inputLabels(request.references ?? [])),
    };
  };
  return (['create', 'edit'] as const).map((operation) => ({
    name: operation + '_request',
    label: operation === 'create' ? 'Create request' : 'Edit request',
    description:
      operation === 'create'
        ? 'Prepare one new request for user review. Does not generate media.'
        : 'Change an existing request. Copy request_id from context. Send only changed fields; all omitted fields stay unchanged.',
    parameters: schemas[operation],
    execute: (_call, raw) => {
      try {
        const result = save(operation, raw);
        return Promise.resolve({
          content: [{ type: 'text' as const, text: JSON.stringify(result) }],
          details: result,
        });
      } catch (error) {
        const message = JSON.stringify(requestToolResultError(error, operation));
        return Promise.reject(new Error(message, { cause: error }));
      }
    },
  }));
}
