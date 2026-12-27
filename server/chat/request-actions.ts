import { Type } from 'typebox';
import { Value } from 'typebox/value';
import { reviewLimit, type ChatCard } from '../../shared/contracts/chat.js';
import { optional } from '../../shared/contracts/common.js';
import { workflowIds, type WorkflowId } from '../../shared/studio.js';
import { isVideoWorkflow, loraRoute } from '../../shared/workflows.js';
import { inputLabels } from '../../shared/reference-labels.js';
import { SeedError } from '../../shared/client-failure.js';
import type { GenerationRequest } from '../../shared/contracts/generation.js';
import type { AgentTool } from '@earendil-works/pi-agent-core';
import type { TSchema } from 'typebox';
import { loraCatalog, mentionedRequests } from './context.js';
import {
  editSchema,
  referenceMode,
  requestToolSchemas,
  workflowGuide,
  workflowSection,
} from './prompts.js';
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
/** The create_request and edit_request tools of one turn, for whichever workflow is active.
 *  A saved card is recorded at once. */
export function requestTools(
  store: ChatStore,
  turn: { id: string; epoch: number; runId: string; failures?: Map<string, string> },
  assets: ToolAsset[],
) {
  const initial = store.get(turn.id),
    snapshots = new Map(allCards(initial).map((c) => [c.id, latest(c).number]));
  const confirmChange = changeGuard(turn.runId);
  const built = new Map<WorkflowId, ReturnType<typeof workflowTools>>();
  function workflowTools(workflow: WorkflowId) {
    const schemas = requestToolSchemas(
      workflow,
      initial.mode,
      store.eligibleLoras(initial.mode, workflow).length > 0,
    );
    /** The card an edit names. A started card, or one outside the open
     *  review, is the base of a new one, so it is not returned as the card to amend. */
    const edited = (current: StoredChat, operation: 'create' | 'edit', requestId?: string) => {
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
      if (snapshots.get(named.id) !== revision.number)
        throw new SeedError(
          'Request changed after this agent started. Read the current request before editing; no changes were saved.',
        );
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
    const save = (operation: 'create' | 'edit', raw: unknown) => {
      const args = toolArguments(raw);
      const current = store.get(turn.id),
        { card, base } = edited(current, operation, args.request_id);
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
      // A LoRA does nothing without its trigger words. A prompt with no room for them still runs.
      if (workflow === 'text-to-image' && args.prompt !== undefined && request.prompt !== before) {
        const triggers = store
          .eligibleLoras(request.mode, workflow)
          .filter((l) => request.loras?.some((selection) => selection.id === l.id))
          .flatMap((l) => (l.trigger_words ?? []).slice(0, 1))
          .filter((word) => !request.prompt.toLowerCase().includes(word.toLowerCase()));
        const prompt = [...triggers, request.prompt].join(', ');
        if (prompt.length <= 5000) request.prompt = prompt;
      }
      if (card) store.amend(current, card, request);
      const saved =
        card ??
        addCard(current, 'assembling', {
          workflow,
          ...(base ? { based_on: { card_id: base.id, revision: latest(base).number } } : {}),
          revisions: [store.revision(current, request, 1)],
        });
      latest(saved).run_id = turn.runId;
      snapshots.set(saved.id, latest(saved).number);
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
      execute: (call: string, raw: unknown) => {
        try {
          const result = save(operation, raw);
          return Promise.resolve({
            content: [{ type: 'text' as const, text: JSON.stringify(result) }],
            details: result,
          });
        } catch (error) {
          const message = JSON.stringify(requestToolResultError(error, operation));
          turn.failures?.set(call, message);
          return Promise.reject(new SeedError(message, { cause: error }));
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
const EditTarget = Type.Object({ request_id: optional.string, prompt: optional.string });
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
  turn: {
    id: string;
    epoch: number;
    runId: string;
    failures?: Map<string, string>;
  },
  assets: ToolAsset[],
  options: { workflow?: WorkflowId; readInput: AgentTool<TSchema, object> },
) {
  let active = options.workflow;
  const forWorkflow = requestTools(store, turn, assets);
  const { mode } = store.get(turn.id);
  const loaded = new Set([options.workflow]);
  const guideText = (workflow: WorkflowId) => {
    loaded.add(workflow);
    active = workflow;
    const loras = JSON.stringify(loraCatalog(store.eligibleLoras(mode, workflow)));
    return `${workflowSection(workflow, workflowGuide(store.paths, workflow).content)}\n\navailable_loras: ${loras}`;
  };
  // Calls can share a reply with use_workflow. Offer both tools and check the active workflow at execution.
  const use = {
    name: 'use_workflow',
    label: 'Use workflow',
    description:
      "Load a workflow's guide and make it active, so create_request works in it. Call it alone, before preparing a new request in a workflow that is not active, and read its result first: it lists that workflow's request settings.",
    parameters: UseWorkflow,
    execute: (_call: string, raw: unknown) => {
      if (!Value.Check(UseWorkflow, raw))
        return Promise.reject(new SeedError('Choose a workflow.'));
      const { workflow } = raw;
      const text = guideText(workflow);
      return Promise.resolve({ content: [{ type: 'text' as const, text }], details: { workflow } });
    },
  };
  const create = (): AgentTool<TSchema, object> => {
    const name = 'create_request';
    const tool = () => active && forWorkflow(active).find((t) => t.name === name);
    const idle = { name, label: name, description: 'Call use_workflow first.' };
    return {
      ...(tool() || { ...idle, parameters: Type.Object({}) }),
      execute: (call: string, raw: unknown) =>
        tool()?.execute(call, raw) ??
        Promise.reject(new SeedError('No workflow is active. Call use_workflow first.')),
    };
  };
  // An edit runs in its own request's workflow, whichever one is active.
  const edit: AgentTool<TSchema, object> = {
    name: 'edit_request',
    label: 'Edit request',
    description:
      'Change a request, in its own workflow. Copy request_id from context. Send only changed fields; all omitted fields stay unchanged. A started request, or one outside the current review, stays as it is: the change becomes a new request based on it, with a new seed unless you set one.',
    parameters: editSchema(mode),
    execute: (call: string, raw: unknown) => {
      const { request_id: id, prompt } = Value.Check(EditTarget, raw) ? raw : {};
      const card = allCards(store.get(turn.id)).find((c) => c.id === id);
      const workflow = card?.workflow ?? active ?? 'text-to-image';
      if (card && prompt !== undefined && !loaded.has(workflow)) {
        const text = `Not saved yet. This request is ${workflow}. Its guide and current settings follow. Rewrite its current prompt with only the requested change, then call edit_request again.\n\ncurrent_request: ${JSON.stringify(agentRequest(latest(card).request, assets))}\n\n${guideText(workflow)}`;
        return Promise.resolve({
          content: [{ type: 'text' as const, text }],
          details: { workflow },
        });
      }
      const tool = forWorkflow(workflow).find((t) => t.name === 'edit_request');
      return tool?.execute(call, raw) ?? Promise.reject(new SeedError('Request not found.'));
    },
  };
  return (): AgentTool<TSchema, object>[] => [
    use,
    create(),
    edit,
    ...(active === 'reference-to-video' && assets.some((a) => a.kind === 'video')
      ? [options.readInput]
      : []),
  ];
}
