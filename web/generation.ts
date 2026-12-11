import { useEffect, useEffectEvent, useRef, useState } from 'react';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import type { Mode } from '../shared/contracts/common.js';
import type {
  GeneratePreferences,
  GenerationRequest,
  InputReference,
  ResolutionSize,
} from '../shared/contracts/generation.js';
import type { JobRecord, JobsPage, Submission } from '../shared/contracts/jobs.js';
import type { PoolSnapshot } from '../shared/contracts/pool.js';
import { patchGeneration } from '../shared/generation.js';
import { isResolutionSize, resolutionFamily, type ResolutionFamily } from '../shared/resolution.js';
import type { WorkflowId } from '../shared/studio.js';
import { isVideoWorkflow } from '../shared/workflows.js';
import { ApiError, api, errorText, keys, readAsset } from './api.js';
import type { InputItem, Inputs } from './inputs.js';
import { newId } from './format.js';
import { content } from './media-files.js';
import { outputPatch, preferencesKey, usePreferences, type Preferences } from './request-form.js';
import { navigate, useSearch } from './router.js';
import { emptyDraft, type GenerationDraft } from './drafts.js';
import { useStore } from './store.js';

// Generate's state beyond the draft: submitting with idempotent retries, the remembered
// resolution, and loading a branch from an earlier request.

/** Whether a worker, or This PC, can take the request now or once it finishes starting. */
export function hasCapacity(pool: PoolSnapshot | undefined, request: GenerationRequest) {
  const { workflow, target = 'auto' } = request;
  const loras = request.loras ?? [];
  const local = pool?.local;
  if (
    target !== 'cloud' &&
    local?.enabled &&
    !local.paused &&
    (!loras.length || workflow !== 'image-to-image') &&
    local.workflows.includes(workflow)
  )
    return true;
  const role = isVideoWorkflow(workflow) ? 'video' : 'image';
  const starting = ['starting', 'preparing'];
  return (
    target !== 'local' &&
    !!pool?.workers.some(
      (worker) =>
        worker.worker_class === role &&
        (workflow !== 'image-to-image' || worker.workflows?.includes(workflow)) &&
        !worker.quit_mode &&
        [...starting, 'ready', 'generating', 'saving'].includes(worker.state) &&
        (starting.includes(worker.state) ||
          loras.every((lora) =>
            worker.installed_loras.some(
              (item) => item.id === lora.id && item.revision === lora.revision,
            ),
          )),
    )
  );
}

/** A sent request the server may have received. Retrying it unchanged resends the same body
 *  with the same key, without uploading again, so a lost reply never creates it twice. */
type Attempt = {
  fingerprint: string;
  draft: GenerationDraft;
  path: string;
  body: object;
  key: string;
};
const local = new Set(['file', 'url', 'upload', 'progress', 'error']);
const encode = encodeURIComponent;

/** Sends `draft` from `scope`. An unanswered attempt of the same draft and inputs is resent as
 *  it was; any other draft is a new request. A refusal ends the attempt, a lost reply keeps it. */
export async function sendAttempt(
  attempts: Map<string, Attempt>,
  scope: string,
  draft: GenerationDraft,
  inputs?: Pick<Inputs, 'items' | 'commit'>,
): Promise<{ jobs: JobRecord[] } | { error: string }> {
  const frozen = structuredClone(draft);
  const items = JSON.stringify(inputs?.items ?? [], (key, value: unknown) =>
    local.has(key) ? undefined : value,
  );
  const fingerprint = JSON.stringify(frozen) + items;
  let attempt = attempts.get(scope);
  if (attempt?.fingerprint !== fingerprint) attempt = undefined;
  try {
    if (!attempt) {
      const { request, sourceJob } = frozen;
      const references = inputs && (await inputs.commit());
      const sent =
        request.workflow === 'image-to-image'
          ? references?.map(({ id, asset_id, kind, role }) => ({ id, asset_id, kind, role }))
          : references;
      const body = { ...request, ...(sent ? { references: sent } : {}) };
      attempt = {
        fingerprint,
        draft: frozen,
        path: sourceJob ? `/jobs/${encode(sourceJob)}/repeat` : '/jobs',
        body: sourceJob ? { request: body } : body,
        key: newId(),
      };
      attempts.set(scope, attempt);
    }
    const { jobs } = await api<Pick<Submission, 'jobs'>>(attempt.path, ['jobs'], {
      body: attempt.body,
      idempotencyKey: attempt.key,
    });
    attempts.delete(scope);
    return { jobs };
  } catch (error) {
    // The server answered and refused: the next try is a new request.
    const refused = error instanceof ApiError && error.status > 0 && error.status < 500;
    if (refused || !attempt) attempts.delete(scope);
    const message = errorText(error, 'Could not submit generation.');
    return {
      error: attempts.has(scope) ? `${message} Retrying will check the same submission.` : message,
    };
  }
}

/** Submissions per `mode:workflow` scope: progress and errors show only in their own scope. */
export function useSubmission() {
  const client = useQueryClient();
  const attempts = useRef(new Map<string, Attempt>());
  const [state, setState] = useState<{ scope: string; error?: string }>();
  const busy = useRef(false);
  async function submit(scope: string, draft: GenerationDraft, inputs?: Inputs) {
    if (busy.current) return undefined;
    busy.current = true;
    setState({ scope });
    try {
      const sent = await sendAttempt(attempts.current, scope, draft, inputs);
      if ('error' in sent) {
        setState({ scope, error: sent.error });
        return undefined;
      }
      const { jobs } = sent;
      setState(undefined);
      await client.cancelQueries({ queryKey: keys.jobs });
      client.setQueryData<JobsPage>(keys.jobs, (page) => ({
        next_cursor: page?.next_cursor ?? null,
        items: [
          ...jobs,
          ...(page?.items.filter((job) => !jobs.some((item) => item.id === job.id)) ?? []),
        ],
      }));
      void client.invalidateQueries({ queryKey: keys.studio });
      return jobs;
    } finally {
      busy.current = false;
    }
  }
  return {
    submit,
    busy: !!state && !state.error,
    error: (scope: string) => (state?.scope === scope ? state.error : undefined),
    /** The draft of an unfinished attempt, to restore when its scope opens again. */
    pending: (scope: string) => attempts.current.get(scope)?.draft,
    /** An edit makes the next submission a new request. */
    edited: (scope: string) => {
      attempts.current.delete(scope);
      if (state?.scope === scope && state.error) setState(undefined);
    },
  };
}

type SaveState = 'saving' | 'saved' | 'error';
/** Sizes chosen but not yet confirmed: they win over any read that lands meanwhile. */
const intents: Partial<GeneratePreferences> = {};
const remembered = (data?: Preferences) => data && { ...data.preferences, ...intents };

/** Saves a chosen size for its family. Saves run one at a time and the newest choice wins. */
function useRemember() {
  const client = useQueryClient();
  const [status, setStatus] = useState<Partial<Record<ResolutionFamily, SaveState>>>({});
  const mark = (family: ResolutionFamily, value: SaveState) =>
    setStatus((current) => ({ ...current, [family]: value }));
  const save = useMutation({
    scope: { id: 'generate-preferences' },
    mutationFn: ({ family, size }: { family: ResolutionFamily; size: ResolutionSize }) =>
      api<Preferences>('/generate-preferences', ['preferences'], {
        method: 'PATCH',
        body: { [family]: size },
      }),
    onSuccess: async (data, { family, size }) => {
      if (intents[family] !== size) return;
      delete intents[family];
      await client.cancelQueries({ queryKey: preferencesKey });
      client.setQueryData(preferencesKey, data);
      mark(family, 'saved');
    },
    onError: (_error, { family, size }) => {
      if (intents[family] === size) mark(family, 'error');
    },
  });
  return {
    status,
    remember: (family: ResolutionFamily, size: ResolutionSize) => {
      Object.assign(intents, { [family]: size });
      mark(family, 'saving');
      save.mutate({ family, size });
    },
  };
}

/** The remembered size to put in the draft now, if any. `touched` is the scope the user last
 *  changed the form in. */
export function sizeToApply(hold: {
  scope: string;
  touched: string;
  draft: GenerationDraft;
  pending?: GenerationDraft;
  wanted?: ResolutionSize;
  candidates: boolean;
}) {
  const { scope, touched, draft, pending, wanted, candidates } = hold;
  const { workflow, output } = draft.request;
  const supported = isResolutionSize(workflow, output.size, candidates);
  const apply = !!scope && touched !== scope && !draft.sourceJob && !pending && supported;
  return apply && wanted !== output.size ? wanted : undefined;
}

const { changeDraft, replaceDraft } = useStore.getState();
/** The remembered resolution. When a workflow opens it applies the remembered size, unless the
 *  user has touched the form since, the draft is a branch or an attempt is pending, so it never
 *  overwrites a size the user is choosing. Until then the Resolution select waits. */
export function useResolution(scope: string, draft: GenerationDraft, pending?: GenerationDraft) {
  const prefs = usePreferences();
  const saver = useRemember();
  const { workflow } = draft.request;
  const family = resolutionFamily(workflow);
  const wanted = remembered(prefs.data)?.[family];
  const [touched, setTouched] = useState('');
  const { refetch } = prefs;
  const restore = useEffectEvent(() => {
    if (pending) replaceDraft(workflow, pending);
  });
  useEffect(() => {
    if (!scope) return;
    void refetch();
    restore();
  }, [scope, refetch]);
  const candidates = prefs.data?.candidates === true;
  const change = !!sizeToApply({ scope, touched, draft, pending, wanted, candidates });
  const applySize = useEffectEvent(() => {
    if (wanted) changeDraft(workflow, outputPatch(draft.request, { size: wanted }));
  });
  useEffect(() => {
    if (change) applySize();
  }, [change]);
  return {
    family,
    wanted,
    status: saver.status[family],
    failed: prefs.isError,
    refetch: () => void refetch(),
    ready: (!!prefs.data || prefs.isError) && !change,
    /** Any input marks the form touched. */
    touch: () => setTouched(scope),
    choose: (size: ResolutionSize) => {
      setTouched(scope);
      saver.remember(family, size);
    },
    retry: () => wanted && saver.remember(family, wanted),
    /** An empty draft with the remembered size, as Reset form and Edit image start from. */
    fresh: (id: WorkflowId): GenerationDraft => {
      const { request } = emptyDraft(id);
      const size = remembered(prefs.data)?.[resolutionFamily(id)];
      setTouched('');
      return { request: size ? patchGeneration(request, outputPatch(request, { size })) : request };
    },
  };
}

/** A request's saved inputs as input items, read from the Library. */
export const referenceItems = (references: InputReference[] = []) =>
  Promise.all(
    references.map(async ({ range, ...ref }): Promise<InputItem> => {
      const asset = await readAsset(ref.asset_id).catch(() => undefined);
      const { name = 'No longer available', mime_type, duration, width, height } = asset ?? {};
      const start = range?.start_seconds ?? 0;
      const end = start + (range?.duration_seconds ?? 0);
      const type = mime_type ?? `${ref.kind}/*`;
      const url = content(ref.asset_id);
      return { ...ref, name, type, url, start, end, duration, width, height, upload: 'ready' };
    }),
  );

/** Loads `?fromJob=&seed=new|same&outputs=` as a draft and its inputs, checking that the
 *  request belongs to this mode and every output comes from the same submission. */
async function loadBranch(search: string, mode: Mode) {
  const query = new URLSearchParams(search);
  const id = query.get('fromJob') ?? '';
  const read = (job: string, message: string) =>
    api<JobRecord>(`/jobs/${encode(job)}`, ['request', 'submission_id']).catch(() => {
      throw new Error(message);
    });
  const job = await read(id, 'Original request is no longer available.');
  if (job.request.mode !== mode) throw new Error('This request is not available here.');
  const items = await referenceItems(job.request.references);
  const ids = query.get('outputs')?.split(',') ?? [id];
  const outputs = await Promise.all(
    ids.map((output) => read(output, 'An original output is no longer available.')),
  );
  if (outputs.some((output) => output.submission_id !== job.submission_id))
    throw new Error('Choose outputs from one request.');
  const same = query.get('seed') !== 'new';
  const request: GenerationRequest = {
    ...job.request,
    count: outputs.length,
    seed: same ? job.seed : 'random',
    resolved_seeds: same ? outputs.map((output) => output.seed) : undefined,
  };
  return {
    draft: { sourceJob: job.id, request },
    items,
    missing: items.some((item) => item.name === 'No longer available'),
  };
}

type Problem = { mode: Mode; workflow?: WorkflowId; message: string };
export type Branch = Awaited<ReturnType<typeof loadBranch>>;
/** Loads a branch from `?fromJob=` while Generate shows, then rewrites the address. */
export function useBranch(active: boolean, mode: Mode, onLoad: (branch: Branch) => void) {
  const search = useSearch();
  const [problem, setProblem] = useState<Problem>();
  const from = active && new URLSearchParams(search).has('fromJob') ? search : '';
  const load = useEffectEvent(onLoad);
  useEffect(() => {
    let live = !!from;
    const failed = (error: unknown) => live && setProblem({ mode, message: errorText(error) });
    if (live)
      void loadBranch(from, mode).then((branch) => {
        if (!live) return;
        load(branch);
        const { workflow } = branch.draft.request;
        const message =
          'An original input is no longer available. Remove or replace it before generating.';
        setProblem(branch.missing ? { mode, workflow, message } : undefined);
        navigate('/', { replace: true });
      }, failed);
    return () => {
      live = false;
    };
  }, [from, mode]);
  return problem;
}
