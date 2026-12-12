import { randomUUID } from 'node:crypto';
import { Type, type Static } from 'typebox';
import { Value } from 'typebox/value';
import type { ChatCard, ChatGroup } from '../../shared/contracts/chat.js';
import { optional } from '../../shared/contracts/common.js';
import { workflowIds, type WorkflowId } from '../../shared/studio.js';
import { isVideoWorkflow, loraRoute, usesInputs } from '../../shared/workflows.js';
import {
  inputLabels,
  promptBindings,
  promptReferencePattern,
  type LabelInput,
} from '../../shared/reference-labels.js';
import { defaultPreferences } from '../../shared/resolution.js';
import { DEFAULT_VIDEO_DETAIL, DEFAULT_VIDEO_STEPS } from '../../shared/video-settings.js';
import { errorMessage } from '../core/http.js';
import { VideoRequestError, type RequestIssue } from '../requests/video.js';
import { imageRequest } from '../requests/workflows.js';
import type { GenerationRequest } from '../../shared/contracts/generation.js';
import type { AgentTool } from '@earendil-works/pi-agent-core';
import type { TSchema } from 'typebox';
import { agentRequest, loraCatalog } from './context.js';
import { referenceMode, requestToolSchemas, workflowGuide, workflowSection } from './prompts.js';
import { allCards, latest, openGroup, type ChatStore, type StoredChat } from './store.js';
import {
  compileStablePrompt,
  normalizeSourceIds,
  prepareInput,
  ToolInput,
  ToolRequestError,
  type Candidate,
  type InputContext,
  type RequestToolContext,
  type ToolAsset,
} from './tool-inputs.js';

/** The field issues an error carries, or one request-level issue. */
const issuesOf = (error: unknown): RequestIssue[] =>
  error instanceof VideoRequestError
    ? error.issues
    : [{ field: 'request', message: errorMessage(error) }];
/** What `prepareToolRequest` reads itself. It is looser than the workflow's tool schema in
 * prompts.ts so that unknown keys and invalid values come back as field issues with fixes:
 * `checkArguments` reports keys, and `imageRequest` each other setting under its own field. */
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
/** A new request's settings before a tool call's own apply. */
function newRequest({ workflow, mode }: RequestToolContext) {
  const video = isVideoWorkflow(workflow);
  const output = {
    aspect: workflow === 'image-to-image' ? 'source' : '16:9',
    size: video ? defaultPreferences.video : defaultPreferences.image,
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
export const prepareToolRequest = (context: RequestToolContext, raw: unknown) =>
  prepareRequest(context, toolArguments(raw));
function prepareRequest(context: RequestToolContext, args: ToolArguments): GenerationRequest {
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
/** The create_request and edit_request tools of one turn, for whichever workflow is active.
 *  A saved card is recorded at once. */
export function requestTools(
  store: ChatStore,
  turn: { id: string; epoch: number; runId: string },
  assets: ToolAsset[],
) {
  const initial = store.get(turn.id),
    snapshots = new Map(allCards(initial).map((c) => [c.id, latest(c).number]));
  const built = new Map<WorkflowId, ReturnType<typeof workflowTools>>();
  function workflowTools(workflow: WorkflowId) {
    const schemas = requestToolSchemas(
      workflow,
      initial.mode,
      store.eligibleLoras(initial.mode, workflow).length > 0,
    );
    /** The open review and the card an edit names. A started card, or one outside the open
     *  review, is the base of a new one, so it is not returned as the card to amend. */
    const edited = (current: StoredChat, operation: 'create' | 'edit', requestId?: string) => {
      if (current.epoch !== turn.epoch) throw Error('This run is no longer active.');
      const group = openGroup(current);
      if (operation === 'create') return { group };
      const cards = allCards(current),
        named = cards.find((c) => c.id === requestId);
      if (!named)
        throw Error(
          `Request not found. Use one of these request_id values: ${cards.map((c) => c.id).join(', ') || 'none'}. A failed create has no request_id.`,
        );
      if (named.workflow !== workflow)
        throw Error(
          `This request is ${named.workflow}. Call use_workflow with ${named.workflow} to edit it, or create a new request in ${workflow}.`,
        );
      const revision = latest(named);
      const starting = revision.decision === 'approved' && !revision.start_error;
      if (!group?.cards.includes(named) || starting) return { group, base: named };
      if (snapshots.get(named.id) !== revision.number)
        throw Error(
          'Request changed after this agent started. Read the current request before editing; no changes were saved.',
        );
      return { group, card: named };
    };
    /** The request a change starts from. One made from another request gets a new seed, unless
     *  the change sets one. */
    const previousOf = (card?: ChatCard, base?: ChatCard) => {
      if (card) return latest(card).request;
      if (!base) return undefined;
      const request = structuredClone(latest(base).request);
      delete request.resolved_seeds;
      return { ...request, seed: 'random' as const };
    };
    const save = (operation: 'create' | 'edit', raw: unknown) => {
      const current = store.get(turn.id),
        args = toolArguments(raw),
        { group, card, base } = edited(current, operation, args.request_id);
      const request = prepareRequest(
        {
          workflow,
          mode: current.mode,
          assets,
          previous: previousOf(card, base),
          referenceMode: referenceMode(),
        },
        args,
      );
      const prior = operation === 'create' && allCards(current).at(-1);
      if (prior && !Object.hasOwn(args, 'loras') && workflow !== 'image-to-image') {
        const route = loraRoute(request),
          catalog = store.eligibleLoras(request.mode, workflow);
        request.loras = latest(prior).request.loras?.filter(({ id, revision }) =>
          catalog.some(
            (entry) => entry.route === route && entry.id === id && entry.revision === revision,
          ),
        );
      }
      store.checkRequest(current, request, 'Input is not attached to this chat.');
      const open: ChatGroup = group ?? {
        id: randomUUID(),
        after_message_id: current.messages.filter((m) => m.role === 'user').at(-1)?.id ?? null,
        state: 'assembling',
        cards: [],
      };
      if (!group) current.groups.push(open);
      if (card) store.amend(current, card, request);
      else if (open.cards.length >= 16) throw Error('A review supports at most 16 requests.');
      const saved = card ?? {
        id: randomUUID(),
        workflow,
        ...(base ? { based_on: { card_id: base.id, revision: latest(base).number } } : {}),
        revisions: [store.revision(current, request, 1)],
      };
      if (!card) open.cards.push(saved);
      latest(saved).run_id = turn.runId;
      snapshots.set(saved.id, latest(saved).number);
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
          : 'Change a request. Copy request_id from context. Send only changed fields; all omitted fields stay unchanged. A started request, or one outside the current review, stays as it is: the change becomes a new request based on it, with a new seed unless you set one.',
      parameters: schemas[operation],
      execute: (_call: string, raw: unknown) => {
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
  return (workflow: WorkflowId) => {
    const tools = built.get(workflow) ?? workflowTools(workflow);
    built.set(workflow, tools);
    return tools;
  };
}
const UseWorkflow = Type.Object(
  {
    workflow: Type.Enum(workflowIds, {
      description: `The workflow id to make active: one of ${workflowIds.join(', ')}.`,
    }),
  },
  { additionalProperties: false },
);
/** The tools of one turn: use_workflow, and the active workflow's request tools. Reading video
 *  inputs belongs to Reference to video. */
export function turnTools(
  store: ChatStore,
  turn: { id: string; epoch: number; runId: string },
  assets: ToolAsset[],
  options: { workflow?: WorkflowId; readInput?: AgentTool<TSchema, object> },
) {
  let active = options.workflow;
  const forWorkflow = requestTools(store, turn, assets);
  const { mode } = store.get(turn.id);
  // use_workflow makes a workflow active: its guide and LoRAs go to the agent. A model often
  // calls it together with create_request, and a reply's calls run with the tools it was sent,
  // so the request tools are always offered and save in the workflow active when they run. Their
  // schema is the active workflow's; before one is active, any arguments reach that check.
  const use = {
    name: 'use_workflow',
    label: 'Use workflow',
    description:
      "Load a workflow's guide and make it active, so create_request and edit_request work in it. Call it alone, before preparing or editing a request in a workflow that is not active, and read its result first: it lists that workflow's request settings.",
    parameters: UseWorkflow,
    execute: (_call: string, raw: unknown) => {
      if (!Value.Check(UseWorkflow, raw)) return Promise.reject(new Error('Choose a workflow.'));
      const { workflow } = raw;
      active = workflow;
      const loras = JSON.stringify(loraCatalog(store.eligibleLoras(mode, workflow)));
      const guide = workflowGuide(store.paths, workflow).content;
      const text = `${workflowSection(workflow, guide)}\n\navailable_loras: ${loras}`;
      return Promise.resolve({ content: [{ type: 'text' as const, text }], details: { workflow } });
    },
  };
  const request = (name: string): AgentTool<TSchema, object> => {
    const of = (workflow?: WorkflowId) =>
      workflow && forWorkflow(workflow).find((t) => t.name === name);
    const idle = { name, label: name, description: 'Call use_workflow first.' };
    return {
      ...(of(active) || { ...idle, parameters: Type.Object({}) }),
      execute: (call: string, raw: unknown) =>
        of(active)?.execute(call, raw) ??
        Promise.reject(new Error('No workflow is active. Call use_workflow first.')),
    };
  };
  return (): AgentTool<TSchema, object>[] => [
    use,
    request('create_request'),
    request('edit_request'),
    ...(active === 'reference-to-video' && options.readInput ? [options.readInput] : []),
  ];
}
