import { create } from 'zustand';
import type { ChatSummary } from '../shared/contracts/chat.js';
import { Mode } from '../shared/contracts/common.js';
import type { GenerationRequest } from '../shared/contracts/generation.js';
import type { WorkerClass } from '../shared/contracts/pool.js';
import type { WorkflowId } from '../shared/studio.js';
import {
  changeDraft,
  restoreDrafts,
  type GenerationDraft,
  type GenerationDrafts,
} from './drafts.js';
import type { LibraryKind } from './library-api.js';
import { navigate } from './router.js';

const modeKey = 'seed.alternate';
const drawerKey = 'seed.drawer';
const initial = readAlternate();
/** A mode switch is made from the sidebar, so the reloaded page reopens the phone drawer once. */
export const reopenDrawer = (() => {
  try {
    const open = sessionStorage.getItem(drawerKey) === 'open';
    sessionStorage.removeItem(drawerKey);
    return open;
  } catch {
    return false;
  }
})();
export const currentMode: Mode = initial
  ? (Mode.enum.find((value) => value !== 'sfw') ?? 'sfw')
  : 'sfw';
export const storageKey = (key: string) => (currentMode === 'sfw' ? key : key + '.' + currentMode);
const draftsKey = storageKey('seed.drafts.v3');
export const modeUrl = (url: string) =>
  currentMode === 'sfw' ? url : url + (url.includes('?') ? '&' : '?') + 'mode=' + currentMode;

function readAlternate() {
  try {
    return sessionStorage.getItem(modeKey) === 'true';
  } catch {
    return false;
  }
}
if (typeof window !== 'undefined')
  window.addEventListener('pageshow', (event) => {
    if (event.persisted && readAlternate() !== initial) location.reload();
  });
function readDrafts() {
  try {
    return restoreDrafts(JSON.parse(localStorage.getItem(draftsKey) ?? '{}'));
  } catch {
    return restoreDrafts({});
  }
}

type WorkersDialog = {
  open: boolean;
  tab: 'workers' | 'add';
  workerClass: WorkerClass;
  workerId?: string;
};

/** Library filters live only for this page session. */
type LibraryView = {
  kind: LibraryKind;
  favorites: boolean;
  collection: Partial<Record<Mode, string>>;
};
type Asset = { id: string; name: string };

type State = {
  /** Per tab: sessionStorage, so a new tab always starts in the standard mode. */
  alternate: boolean;
  setAlternate: (alternate: boolean) => void;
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
  attachment: { source: Asset | File; chatId?: string } | null;
  editing: Asset | null;
  editImage: (asset: Asset | null) => void;
  /** A sidebar chat being renamed or deleted. Its dialog renders outside the phone drawer. */
  chatDialog: { kind: 'rename' | 'delete'; chat: ChatSummary } | null;
  setChatDialog: (chatDialog: State['chatDialog']) => void;
};

export const useStore = create<State>()((set, get) => {
  const replaceDraft = (workflow: WorkflowId, draft: GenerationDraft) =>
    set((state) => ({ drafts: { ...state.drafts, [workflow]: draft } }));
  return {
    alternate: initial,
    setAlternate: (alternate) => {
      // A new document discards pending callbacks, streams, dialogs and query caches together.
      try {
        sessionStorage.setItem(modeKey, String(alternate));
        sessionStorage.setItem(drawerKey, 'open');
      } catch {
        return;
      }
      history.replaceState(
        null,
        '',
        location.pathname.startsWith('/chat') ? '/chat' : location.pathname,
      );
      location.reload();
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
    changeDraft: (workflow, patch) =>
      replaceDraft(workflow, changeDraft(get().drafts[workflow], patch)),
    replaceDraft,
    library: { kind: 'all', favorites: false, collection: {} },
    setLibrary: (patch) => set((state) => ({ library: { ...state.library, ...patch } })),
    attachment: null,
    editing: null,
    editImage: (editing) => {
      set({ editing, activityOpen: false });
      if (editing) navigate('/');
    },
    chatDialog: null,
    setChatDialog: (chatDialog) => set({ chatDialog }),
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

export const useMode = (): Mode => currentMode;
