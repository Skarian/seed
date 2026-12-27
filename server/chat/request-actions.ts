import { Type } from 'typebox';
import { Value } from 'typebox/value';
import { reviewLimit, type ChatCard } from '../../shared/contracts/chat.js';
import { optional } from '../../shared/contracts/common.js';
import { isRecord } from '../core/storage.js';
import { workflowIds, type WorkflowId } from '../../shared/studio.js';
import { isVideoWorkflow, loraRoute } from '../../shared/workflows.js';
import { SeedError } from '../../shared/client-failure.js';
import type { GenerationRequest } from '../../shared/contracts/generation.js';
import type { AgentTool } from '@earendil-works/pi-agent-core';
import type { TSchema } from 'typebox';
import { fullRequest, mentionedRequests } from './context.js';
import { chatToolSchemas, editGuide, referenceMode } from './prompts.js';
import { addCard, allCards, latest, openGroup, type ChatStore, type StoredChat } from './store.js';
import { agentRequest, ToolRequestError, type ToolAsset } from './tool-inputs.js';
import { toolArguments, prepareRequest, requestToolResultError } from './request-tools.js';
/** Compared by stem, so "stirs" still counts as "stirring". */
const stems = (text: string) =>
  (
    text
      .toLowerCase()
      .replace(/<[^>]+>|\[\[[^\]]+\]\]/g, ' ')
      .match(/[a-z0-9]{3,}/g) ?? []
  )
    .filter(
      (w) => !/^(the|and|with|his|her|its|their|from|into|over|both|for|are|has|have)$/.test(w),
    )
    .map((w) => w.slice(0, 5));
/** A thing the user says is not there, which the prompt asked for (and a new one drops). */
function absentThing(said: string, before: string, after = '') {
  const [, thing] =
    /\b(?:there(?:'s|’s| is| are|s) no|(?:can'?t|can’t|don'?t|don’t) see (?:the|a|any|his|her|their)?|where(?:'s|’s|s| is| are| did) (?:the|his|her|their)?|missing (?:the|a|his|her|their)?)\s*((?:\w+\s?){1,3})/i.exec(
      said,
    ) ?? [];
  const had = new Set(stems(before)),
    has = new Set(stems(after));
  return thing?.match(/\w+/g)?.find((word) => stems(word).some((s) => had.has(s) && !has.has(s)));
}
/** Settings a new request took from defaults because the call left them out. */
function defaulted(request: GenerationRequest, args: object) {
  const values = {
    batch_size: request.count,
    aspect_ratio: request.output.aspect,
    duration_seconds: request.output.duration_seconds,
    audio_output: request.audio?.output,
  };
  return Object.entries(values)
    .filter(([key, value]) => value !== undefined && !Object.hasOwn(args, key))
    .map(([key, value]) => `${key} ${value}`);
}
/** A LoRA does nothing without its trigger words. A prompt with no room for them still runs. */
function addTriggers(store: ChatStore, request: GenerationRequest) {
  if (request.workflow !== 'text-to-image') return;
  const triggers = store
    .eligibleLoras(request.mode, request.workflow)
    .filter((l) => request.loras?.some((selection) => selection.id === l.id))
    .flatMap((l) => (l.trigger_words ?? []).slice(0, 1))
    .filter((word) => !request.prompt.toLowerCase().includes(word.toLowerCase()));
  const prompt = [...triggers, request.prompt].join(', ');
  if (prompt.length <= 5000) request.prompt = prompt;
}
function changeGuard(runId: string) {
  /** Requests whose dropped thing was already questioned, once each. */
  const doubted = new Set<string>();
  /** Requests already sent back once because the prompt had not changed. */
  const repeated = new Set<string>();
  /** Mentioned requests a create was already pointed back to, once each. */
  const redirected = new Set<string>();
  return function confirmChange(
    current: StoredChat,
    workflow: WorkflowId,
    source: ChatCard | undefined,
    args: ReturnType<typeof toolArguments>,
    request: GenerationRequest,
  ) {
    const before = source && latest(source).request.prompt;
    const messages = current.messages.filter((m) => m.id !== runId && m.role !== 'event');
    const said = messages
      .slice(messages.map((m) => m.role).lastIndexOf('assistant') + 1)
      .map((m) => m.text)
      .join('\n');
    const chosen =
      !source &&
      mentionedRequests(current, said).find(
        (c) => c.workflow === workflow && !redirected.has(c.id) && latest(c).run_id !== runId,
      );
    if (chosen) {
      redirected.add(chosen.id);
      throw new ToolRequestError([
        {
          field: 'request',
          message: `Not saved yet. The user's message is attached to request ${chosen.id}. Is this a changed version of it, or something else?`,
          fix: 'If it is a changed version, call edit_request with that request_id, which keeps its settings and leaves the original as it is. If the user asked for something else, such as a brand new request or a different subject, call create_request again with the same arguments.',
        },
      ]);
    }
    // "There's no cat in it" means the picture lacks the cat the prompt asked for.
    const absent =
      source && before && args.prompt !== undefined && !doubted.has(source.id)
        ? absentThing(said, before, request.prompt)
        : undefined;
    if (source && absent) {
      doubted.add(source.id);
      throw new ToolRequestError([
        {
          field: 'prompt',
          message: `Not saved yet. The user says "${absent}" is not in the result. The current prompt asks for it, so they want it, but your new prompt drops it.`,
          fix: `Keep "${absent}" and make it easier to draw: its own sentence, early in the prompt, near the main subject, in full view, at its normal size.`,
        },
      ]);
    }
    if (
      source &&
      !repeated.has(source.id) &&
      request.prompt === before &&
      Object.keys(args).every((key) => key === 'request_id' || key === 'prompt')
    ) {
      repeated.add(source.id);
      throw new ToolRequestError([
        {
          field: 'prompt',
          message: 'This is the same prompt as before, so the result would have the same problem.',
          fix: 'Rewrite the part the user is unhappy with: say it more plainly, earlier in the prompt and with a definite place, and remove what competes with it. To change only settings, leave prompt out.',
        },
      ]);
    }
  };
}
type Operation = 'create' | 'edit';
/** Checks and saves the requests that one turn's calls make. A saved card is recorded at once. */
export function requestSaver(
  store: ChatStore,
  turn: { id: string; epoch: number; runId: string; failures?: Map<string, string> },
  assets: ToolAsset[],
) {
  const confirmChange = changeGuard(turn.runId);
  /** The card an edit names. A started card, or one outside the open
   *  review, is the base of a new one, so it is not returned as the card to amend. */
  const edited = (
    current: StoredChat,
    operation: Operation,
    workflow: WorkflowId,
    requestId?: string,
  ) => {
    if (current.epoch !== turn.epoch) throw new SeedError('This run is no longer active.');
    const group = openGroup(current);
    const checkRoom = () => {
      const limit = reviewLimit(group);
      if (limit) throw new SeedError(limit);
    };
    if (operation === 'create') {
      checkRoom();
      return {};
    }
    const cards = allCards(current),
      named = cards.find((c) => c.id === requestId);
    if (!named)
      throw new SeedError(
        `Request not found. Use one of these request_id values: ${cards.map((c) => c.id).join(', ') || 'none'}. A failed create has no request_id.`,
      );
    if (named.workflow !== workflow)
      throw new SeedError(
        `This request is ${named.workflow}. It can only be edited in that workflow.`,
      );
    const revision = latest(named);
    const starting = revision.decision === 'approved' && !revision.start_error;
    if (!group?.cards.includes(named) || starting) {
      checkRoom();
      return { base: named };
    }
    return { card: named };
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
  const save = (operation: Operation, workflow: WorkflowId, raw: unknown) => {
    const args = toolArguments(raw);
    const current = store.get(turn.id),
      { card, base } = edited(current, operation, workflow, args.request_id);
    const previous = previousOf(card, base);
    const request = prepareRequest(
      {
        workflow,
        mode: current.mode,
        assets,
        previous,
        referenceMode: referenceMode(),
      },
      args,
    );
    const before = previous?.prompt;
    const prior = operation === 'create' && allCards(current).at(-1);
    if (prior && !Object.hasOwn(args, 'loras')) {
      const route = loraRoute(request),
        catalog = store.eligibleLoras(request.mode, workflow);
      request.loras = latest(prior).request.loras?.filter(({ id, revision }) =>
        catalog.some(
          (entry) => entry.route === route && entry.id === id && entry.revision === revision,
        ),
      );
    }
    confirmChange(current, workflow, card ?? base, args, request);

    store.checkRequest(current, request, 'Input is not attached to this chat.');
    if (args.prompt !== undefined && request.prompt !== before) addTriggers(store, request);
    if (card) store.amend(current, card, request);
    const saved =
      card ??
      addCard(current, 'assembling', {
        workflow,
        ...(base ? { based_on: { card_id: base.id, revision: latest(base).number } } : {}),
        revisions: [store.revision(current, request, 1)],
      });
    latest(saved).run_id = turn.runId;
    store.save(current);
    const unset = operation === 'create' ? defaulted(request, args) : [];
    return {
      ok: true,
      saved: true,
      kind: `${isVideoWorkflow(workflow) ? 'video' : 'image'} (${workflow})`,
      ...(unset.length
        ? {
            defaults_used: unset.join(', '),
            check:
              'If the user asked for a different value for any of these, fix it now with edit_request. Describe the request to the user only as saved here.',
          }
        : {}),
      request_id: saved.id,
      revision: latest(saved).number,
      // Only what the app changed: the call itself has the rest.
      ...(args.prompt !== undefined && agentRequest(request, assets).prompt !== args.prompt
        ? { prompt: agentRequest(request, assets).prompt }
        : {}),
      ...(args.inputs ? { input_ids: request.references?.map((ref) => ref.id) } : {}),
    };
  };
  return (call: string, operation: Operation, workflow: WorkflowId, raw: unknown) => {
    try {
      return save(operation, workflow, raw);
    } catch (error) {
      const message = JSON.stringify(requestToolResultError(error, operation));
      turn.failures?.set(call, message);
      throw new SeedError(message, { cause: error });
    }
  };
}
/** What each call must say before the workflow's own tool checks the rest. */
const CallTarget = Type.Object({
  workflow: Type.Optional(Type.Enum(workflowIds)),
  request_id: optional.string,
  prompt: optional.string,
  reply: optional.string,
});
const RequestId = Type.Object({ request_id: Type.String() }, { additionalProperties: false });
/** What the agent has read, besides what this turn's messages show it. */
export type Known = {
  /** The latest revision it read or wrote of each request. */
  revisions: Map<string, number>;
  editGuide: boolean;
};
/** The pictures of an edit. Without a list they are the ones a new prompt names, the source first.
 *  A single picture is always the source. */
function editInputs(given: unknown, prompt = ''): unknown[] {
  const listed: unknown[] = Array.isArray(given) ? given : [];
  const named = [...new Set(Array.from(prompt.matchAll(/\[\[([^[\]]+)\]\]/g), (m) => m[1]))];
  const inputs = listed.length
    ? listed
    : named.map((asset, index) => ({ asset, role: index ? 'reference' : 'source' }));
  const [only, second] = inputs;
  return isRecord(only) && !second ? [{ ...only, role: 'source' }] : inputs;
}
/** The tools of one turn. They are the same in every turn, so the provider can reuse its work. */
export function turnTools(
  store: ChatStore,
  turn: {
    id: string;
    epoch: number;
    runId: string;
    failures?: Map<string, string>;
  },
  assets: ToolAsset[],
  options: { known: Known; readInput: AgentTool<TSchema, object> },
) {
  const save = requestSaver(store, turn, assets);
  const { mode } = store.get(turn.id);
  const { known } = options;
  // A call cannot use what an earlier call of the same reply returned: the model wrote both first.
  let unread: Array<() => void> = [];
  /** The closing message of each call that saved, or an empty text. */
  const saved = new Map<string, string>();
  const schemas = chatToolSchemas(
    mode,
    workflowIds.some((workflow) => store.eligibleLoras(mode, workflow).length > 0),
  );
  const said = (text: string) =>
    Promise.resolve({ content: [{ type: 'text' as const, text }], details: {} });
  const readGuide = () => {
    unread.push(() => (known.editGuide = true));
    return editGuide(store.paths);
  };
  const card = (id?: string) => allCards(store.get(turn.id)).find((c) => c.id === id);
  const read = (request: ChatCard) => {
    unread.push(() => known.revisions.set(request.id, latest(request).number));
    return JSON.stringify(fullRequest(request, assets));
  };
  /** A call without a closing message still saves, and the agent then writes its reply. An edit
   *  often repeats the workflow, which its request already has. */
  const prepareCreate = (raw: unknown): Record<string, unknown> => ({
    reply: '',
    ...(isRecord(raw) ? raw : {}),
  });
  const prepareEdit = (raw: unknown) => {
    const { workflow: _workflow, ...args } = prepareCreate(raw);
    return args;
  };
  const run = (operation: Operation, call: string, raw: unknown) => {
    const { workflow, reply, ...target } = Value.Check(CallTarget, raw) ? raw : {};
    const base = operation === 'edit' ? card(target.request_id) : undefined;
    const active = base?.workflow ?? workflow ?? 'text-to-image';
    if (target.prompt !== undefined) {
      const missing = [
        ...(base && known.revisions.get(base.id) !== latest(base).number
          ? ['You have not read the current version of this request. It is: ' + read(base)]
          : []),
        ...(active === 'image-to-image' && !known.editGuide ? [readGuide()] : []),
      ];
      if (missing.length)
        return said(
          `Not saved yet. Read this, then send the call again with a prompt that follows it.\n\n${missing.join('\n\n')}`,
        );
    }
    const { reply: _reply, workflow: _workflow, ...settings } = isRecord(raw) ? raw : {};
    if (active === 'image-to-image') {
      // The result has the shape of its source.
      delete settings.aspect_ratio;
      const inputs = editInputs(
        settings.inputs,
        operation === 'create' ? target.prompt : undefined,
      );
      if (inputs.length) settings.inputs = inputs;
    }
    const result = save(call, operation, active, settings);
    known.revisions.set(result.request_id, result.revision);
    saved.set(call, reply?.trim() ?? '');
    return { content: [{ type: 'text' as const, text: JSON.stringify(result) }], details: result };
  };
  const tools: AgentTool<TSchema, object>[] = [
    {
      name: 'create_request',
      label: 'Create request',
      description: 'Prepare one new request for user review. Does not generate media.',
      parameters: schemas.create,
      prepareArguments: prepareCreate,
      execute: (call: string, raw: unknown) =>
        Promise.resolve().then(() => run('create', call, raw)),
    },
    {
      name: 'edit_request',
      label: 'Edit request',
      description:
        'Change a request, in its own workflow. Copy request_id from the current state. Send only changed fields; all omitted fields stay unchanged. A started request, or one outside the current review, stays as it is: the change becomes a new request based on it, with a new seed unless you set one.',
      parameters: schemas.edit,
      prepareArguments: prepareEdit,
      execute: (call: string, raw: unknown) => Promise.resolve().then(() => run('edit', call, raw)),
    },
    {
      name: 'read_request',
      label: 'Read request',
      description:
        'Read the current prompt and settings of a request that is not in full_requests. Copy its id from the requests list.',
      parameters: RequestId,
      execute: (_call: string, raw: unknown) => {
        const found = Value.Check(RequestId, raw) ? card(raw.request_id) : undefined;
        return found ? said(read(found)) : Promise.reject(new SeedError('Request not found.'));
      },
    },
    {
      name: 'load_edit_guide',
      label: 'Load editing guide',
      description:
        'Load the prompt guide for image-to-image. Call it once, before writing the first image-to-image prompt, unless the guide is already in this conversation.',
      parameters: Type.Object({}, { additionalProperties: false }),
      execute: () => said(known.editGuide ? 'Already in this conversation.' : readGuide()),
    },
    options.readInput,
  ];
  return {
    tools,
    /** Before each model call: it now reads what the last calls returned. */
    nextStep() {
      for (const learn of unread) learn();
      unread = [];
    },
    /** The closing message, when every one of these calls saved. */
    closing: (calls: string[]) =>
      calls.every((call) => saved.has(call))
        ? calls.flatMap((call) => saved.get(call) || []).at(-1)
        : undefined,
  };
}
