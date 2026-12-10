import { create } from 'zustand';
import type { Mode } from '../../shared/contracts/common.js';
import type {
  GenerationRequest,
  LoraSelection,
  ResolutionSize,
} from '../../shared/contracts/generation.js';
import type { WorkerClass } from '../../shared/contracts/pool.js';
import { patchGeneration } from '../../shared/generation.js';
import { defaultPreferences } from '../../shared/resolution.js';
import type { WorkflowId } from '../../shared/studio.js';
import {
  DEFAULT_VIDEO_DETAIL,
  DEFAULT_VIDEO_STEPS,
  isVideoDetail,
  isVideoSteps,
} from '../../shared/video-settings.js';
import { isVideoWorkflow } from '../../shared/workflows.js';
import type { LibraryKind } from './library-api.js';
import { navigate } from './router.js';

// Same keys and shapes as the current app, so a tab's mode and saved drafts carry over.
const modeKey = 'seed.spicy';
const draftsKey = 'seed.drafts.v3';

function readSpicy() {
  try {
    return sessionStorage.getItem(modeKey) === 'true';
  } catch {
    return false;
  }
}
/** One Generate draft per workflow, shared by both modes. `sourceJob` marks a branch. */
export type GenerationDraft = { request: GenerationRequest; sourceJob?: string };
type GenerationDrafts = Record<WorkflowId, GenerationDraft>;

export function emptyDraft(workflow: WorkflowId): GenerationDraft {
  const base = { mode: 'sfw' as const, prompt: '', seed: 'random', count: 1 };
  if (workflow === 'image-to-image') {
    const output = { aspect: 'source' as const, size: defaultPreferences.image };
    return { request: { ...base, workflow, references: [], output } };
  }
  const video = isVideoWorkflow(workflow);
  const request: GenerationRequest = {
    ...base,
    workflow,
    loras: [],
    output: { aspect: '16:9', size: video ? defaultPreferences.video : defaultPreferences.image },
  };
  if (video) {
    request.output.duration_seconds = 5;
    Object.assign(request, {
      steps: DEFAULT_VIDEO_STEPS,
      detail: DEFAULT_VIDEO_DETAIL,
      audio: { output: 'generated' },
    });
  }
  return { request };
}

const record = (value: unknown): Record<string, unknown> =>
  value && typeof value === 'object' ? Object.fromEntries(Object.entries(value)) : {};
const text = (value: unknown, fallback: string) => (typeof value === 'string' ? value : fallback);
/** Unknown saved sizes are kept so the form can flag them rather than silently change them. */
const isSize = (value: unknown): value is ResolutionSize => typeof value === 'string';
const isLora = (value: unknown): value is LoraSelection => {
  const lora = record(value);
  return typeof lora.id === 'string' && typeof lora.revision === 'string';
};
/** A saved draft, normalised without losing the prompt. */
function restoreDraft(workflow: WorkflowId, saved: unknown): GenerationDraft {
  const entry = record(saved);
  const old = record(entry.request);
  const output = record(old.output);
  const fresh = emptyDraft(workflow).request;
  const count = Number(old.count);
  const duration = Number(output.duration_seconds);
  const between = (value: number, min: number, max: number) =>
    Number.isInteger(value) && value >= min && value <= max;
  const list = (value: unknown): unknown[] => (Array.isArray(value) ? value : []);
  const seeds = list(old.resolved_seeds).filter((seed) => typeof seed === 'string');
  const patch: Partial<GenerationRequest> = {
    prompt: text(old.prompt, ''),
    note: text(old.note, ''),
    target: old.target === 'local' || old.target === 'cloud' ? old.target : 'auto',
    count: between(count, 1, 16) ? count : 1,
    seed: text(old.seed, 'random'),
    output: {
      ...fresh.output,
      size: isSize(output.size) ? output.size : fresh.output.size,
      aspect: output.aspect === '9:16' ? '9:16' : '16:9',
    },
  };
  if (fresh.loras) patch.loras = list(old.loras).filter(isLora);
  if (isVideoWorkflow(workflow)) {
    if (patch.output) patch.output.duration_seconds = between(duration, 5, 15) ? duration : 5;
    patch.steps = isVideoSteps(old.steps) ? old.steps : DEFAULT_VIDEO_STEPS;
    patch.detail = isVideoDetail(old.detail) ? old.detail : DEFAULT_VIDEO_DETAIL;
    patch.audio = { output: record(old.audio).output === 'silent' ? 'silent' : 'generated' };
  }
  if (seeds.length === patch.count && seeds.length === list(old.resolved_seeds).length)
    patch.resolved_seeds = seeds;
  const sourceJob = typeof entry.sourceJob === 'string' ? entry.sourceJob : undefined;
  return { request: patchGeneration(fresh, patch), sourceJob };
}
function readDrafts() {
  let saved: Record<string, unknown> = {};
  try {
    saved = record(JSON.parse(localStorage.getItem(draftsKey) ?? '{}'));
  } catch {
    /* Start from empty drafts. */
  }
  const draft = (id: WorkflowId) => restoreDraft(id, saved[id]);
  return {
    'text-to-image': draft('text-to-image'),
    'image-to-image': draft('image-to-image'),
    'text-to-video': draft('text-to-video'),
    'reference-to-video': draft('reference-to-video'),
  };
}

type WorkersDialog = {
  open: boolean;
  tab: 'workers' | 'add';
  workerClass: WorkerClass;
  workerId?: string;
};

/** Library filters: the collection is kept per mode, the rest is shared. Not persisted. */
type LibraryView = {
  kind: LibraryKind;
  favorites: boolean;
  collection: Partial<Record<Mode, string>>;
};
type Asset = { id: string; name: string };

type State = {
  /** Per tab: sessionStorage, so a new tab always starts in the standard mode. */
  spicy: boolean;
  setSpicy: (spicy: boolean) => void;
  activityOpen: boolean;
  setActivityOpen: (open: boolean) => void;
  workers: WorkersDialog;
  /** Workers tab, or Add workers when a class is given without a worker. Closes Activity. */
  openWorkers: (workerClass?: WorkerClass, workerId?: string) => void;
  /** Add workers for a class with a fresh selection. */
  findAnother: (workerClass: WorkerClass) => void;
  setWorkers: (patch: Partial<WorkersDialog>) => void;
  /** Set when the dialog sent the user to Admin for a key; opening workers clears it. */
  returnToWorkers: boolean;
  openCredentials: () => void;
  /** Offer id to quantity. Cleared when the worker class changes. */
  selection: Record<string, number>;
  select: (offerId: string, quantity: number) => void;
  drafts: GenerationDrafts;
  draftsUnsaved: boolean;
  /** Changing the count or seed drops the seeds a branch carried over. */
  changeDraft: (workflow: WorkflowId, patch: Partial<GenerationRequest>) => void;
  replaceDraft: (workflow: WorkflowId, draft: GenerationDraft) => void;
  library: LibraryView;
  setLibrary: (patch: Partial<LibraryView>) => void;
  /** An image to edit: Generate opens Image to image with it and then clears it. */
  editing: Asset | null;
  editImage: (asset: Asset | null) => void;
};

export const useStore = create<State>()((set, get) => {
  const replaceDraft = (workflow: WorkflowId, draft: GenerationDraft) =>
    set((state) => ({ drafts: { ...state.drafts, [workflow]: draft } }));
  return {
    spicy: readSpicy(),
    setSpicy: (spicy) => {
      set({ spicy, activityOpen: false });
      try {
        sessionStorage.setItem(modeKey, String(spicy));
      } catch {
        /* Keep working in memory. */
      }
    },
    activityOpen: false,
    setActivityOpen: (activityOpen) => set({ activityOpen }),
    workers: { open: false, tab: 'workers', workerClass: 'image' },
    openWorkers: (workerClass, workerId) =>
      set((state) => ({
        activityOpen: false,
        returnToWorkers: false,
        workers: {
          open: true,
          tab: workerClass && !workerId ? 'add' : 'workers',
          workerClass: workerClass ?? state.workers.workerClass,
          workerId,
        },
        selection: workerClass && workerClass !== state.workers.workerClass ? {} : state.selection,
      })),
    findAnother: (workerClass) =>
      set({ activityOpen: false, workers: { open: true, tab: 'add', workerClass }, selection: {} }),
    setWorkers: (patch) =>
      set((state) => ({
        workers: { ...state.workers, ...patch },
        selection:
          patch.workerClass && patch.workerClass !== state.workers.workerClass
            ? {}
            : state.selection,
      })),
    returnToWorkers: false,
    openCredentials: () => {
      set((state) => ({ returnToWorkers: true, workers: { ...state.workers, open: false } }));
      navigate('/admin?section=credentials');
    },
    selection: {},
    select: (offerId, quantity) =>
      set((state) => {
        const selection = { ...state.selection };
        if (quantity > 0) selection[offerId] = quantity;
        else delete selection[offerId];
        return { selection };
      }),
    drafts: readDrafts(),
    draftsUnsaved: false,
    changeDraft: (workflow, patch) => {
      const draft = get().drafts[workflow];
      const request = patchGeneration(draft.request, patch);
      if (patch.seed !== undefined || patch.count !== undefined) delete request.resolved_seeds;
      replaceDraft(workflow, { ...draft, request });
    },
    replaceDraft,
    library: { kind: 'all', favorites: false, collection: {} },
    setLibrary: (patch) => set((state) => ({ library: { ...state.library, ...patch } })),
    editing: null,
    editImage: (editing) => {
      set({ editing, activityOpen: false });
      if (editing) navigate('/');
    },
  };
});

useStore.subscribe((state, previous) => {
  if (state.drafts === previous.drafts) return;
  let unsaved = false;
  try {
    localStorage.setItem(draftsKey, JSON.stringify(state.drafts));
  } catch {
    unsaved = true;
  }
  if (unsaved !== state.draftsUnsaved) useStore.setState({ draftsUnsaved: unsaved });
});

export const useMode = (): Mode => useStore((state) => (state.spicy ? 'nsfw' : 'sfw'));
