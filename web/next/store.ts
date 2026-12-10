import { create } from 'zustand';
import type { ChatMode } from '../../shared/chat.js';
import type { GenerationRequest } from '../../shared/generation.js';
import type { WorkerClass } from '../../shared/pool.js';
import type { WorkflowId } from '../../shared/studio.js';
import {
  generationDraftReducer,
  restoreGenerationDrafts,
  type DraftAction,
  type GenerationDraft,
  type GenerationDrafts,
} from '../generation-draft.js';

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
function readDrafts() {
  try {
    const saved: unknown = JSON.parse(localStorage.getItem(draftsKey) ?? '{}');
    return restoreGenerationDrafts(
      saved && typeof saved === 'object' ? Object.fromEntries(Object.entries(saved)) : {},
    );
  } catch {
    return restoreGenerationDrafts();
  }
}

type WorkersDialog = {
  open: boolean;
  tab: 'workers' | 'add';
  workerClass: WorkerClass;
  workerId?: string;
};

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
  /** Offer id to quantity. Cleared when the worker class changes. */
  selection: Record<string, number>;
  select: (offerId: string, quantity: number) => void;
  drafts: GenerationDrafts;
  draftsUnsaved: boolean;
  changeDraft: (workflow: WorkflowId, patch: Partial<GenerationRequest>) => void;
  replaceDraft: (workflow: WorkflowId, draft: GenerationDraft) => void;
  resetDraft: (workflow: WorkflowId) => void;
};

export const useStore = create<State>()((set) => {
  const draft = (action: DraftAction) =>
    set((state) => ({ drafts: generationDraftReducer(state.drafts, action) }));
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
    changeDraft: (workflow, patch) => draft({ type: 'change', workflow, patch }),
    replaceDraft: (workflow, value) => draft({ type: 'replace', workflow, draft: value }),
    resetDraft: (workflow) => draft({ type: 'reset', workflow }),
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

export const useMode = (): ChatMode => useStore((state) => (state.spicy ? 'nsfw' : 'sfw'));
