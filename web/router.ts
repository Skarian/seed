import { useEffect, useMemo, useRef, useSyncExternalStore } from 'react';

export type AdminSection = 'credentials' | 'loras' | 'access';
export type Route =
  | { page: 'generate' }
  | { page: 'chat'; chatId?: string }
  | { page: 'library' }
  | { page: 'admin'; section: AdminSection };

function parse(pathname: string, search: string): Route {
  const path = pathname.replace(/\/+$/, '') || '/';
  const params = new URLSearchParams(search);
  const chat = /^\/chat(?:\/([^/]+))?$/.exec(path);
  if (chat) {
    const id = chat[1] ? decodeURIComponent(chat[1]) : params.get('chat');
    return id ? { page: 'chat', chatId: id } : { page: 'chat' };
  }
  if (path === '/library') return { page: 'library' };
  if (path === '/admin') {
    const section = params.get('section');
    return {
      page: 'admin',
      section: section === 'loras' || section === 'access' ? section : 'credentials',
    };
  }
  return { page: 'generate' };
}
const onHistory = (change: () => void) => {
  addEventListener('popstate', change);
  return () => removeEventListener('popstate', change);
};
export function useRoute() {
  const href = useSyncExternalStore(onHistory, () => location.pathname + location.search);
  return useMemo(() => {
    const [pathname = '/', search = ''] = href.split('?');
    return parse(pathname, search);
  }, [href]);
}
/** The address's query: for one-off parameters such as a branch into Generate. */
export const useSearch = () => useSyncExternalStore(onHistory, () => location.search);

// Every open overlay (dialog, menu, drawer) has a history entry above its page, so Back closes
// the topmost one and stays on the page. An entry's state lists the overlays open at that point.
const historyKey = 'seedOverlays';
const stack = (): string[] => {
  const state: unknown = history.state;
  const value = state && typeof state === 'object' && historyKey in state ? state[historyKey] : [];
  return Array.isArray(value) ? value.filter((item) => typeof item === 'string') : [];
};
/** Overlays on screen and how to close them. */
const open = new Map<string, () => void>();
let shown: string[] = [];
/** Where a `replace` moved the page while overlays were above it. Its own entry gets the address
 *  once they are gone. */
let moved = '';
// Stepping back is asynchronous, so other history changes wait until it lands.
let leaving = false;
const waiting: (() => void)[] = [];
const settled = (run: () => void) => (leaving ? void waiting.push(run) : run());
const closed = (id?: string) => id !== undefined && !open.has(id);

/** Steps back over entries whose overlay has closed. */
function leaveClosed() {
  if (leaving) return;
  leaving = closed(stack().at(-1));
  if (leaving) history.back();
  else for (const run of waiting.splice(0)) settled(run);
}
function enter(id: string) {
  const ids = stack();
  if (!open.has(id) || ids.includes(id)) return;
  // An overlay that closed as this one opened, such as a menu, hands over its entry.
  const replace = closed(ids.at(-1));
  shown = [...(replace ? ids.slice(0, -1) : ids), id];
  history[replace ? 'replaceState' : 'pushState']({ [historyKey]: shown }, '');
}
function onPopState(event: PopStateEvent) {
  // `navigate` dispatches its own, which closes nothing.
  if (event.isTrusted) {
    const ids = stack();
    leaving = false;
    if (moved) history.replaceState(history.state, '', moved);
    if (!ids.length) moved = '';
    const gone = shown.filter((id) => !ids.includes(id)).reverse();
    shown = ids;
    for (const id of gone) open.get(id)?.();
    leaveClosed();
  }
  // Overlays that stayed open, such as a busy confirmation or the drawer, get a new entry.
  setTimeout(() => {
    for (const id of open.keys()) settled(() => enter(id));
  });
}
/** Starts closing overlays on Back. A reload drops the entries of overlays that were open. */
export function watchHistory() {
  if (stack().length) moved = location.pathname + location.search;
  addEventListener('popstate', onPopState);
  leaveClosed();
}

let overlays = 0;
/** Makes Back call `onClose` while the overlay is mounted and enabled. */
export function useHistoryEntry(onClose: () => void, enabled = true) {
  const callback = useRef(onClose);
  useEffect(() => {
    callback.current = onClose;
  });
  useEffect(() => {
    if (!enabled) return undefined;
    // New each time, so an overlay that reopens is not taken for its closed entry.
    const id = `${Date.now()}-${++overlays}`;
    open.set(id, () => callback.current());
    settled(() => enter(id));
    return () => {
      open.delete(id);
      // Later, so that an overlay opening in the same update can take over the entry.
      queueMicrotask(leaveClosed);
    };
  }, [enabled]);
}

export function navigate(to: string, options: { replace?: boolean } = {}) {
  settled(() => {
    const covered = stack().length > 0;
    if (covered && options.replace) {
      moved = to;
      history.replaceState(history.state, '', to);
    } else {
      // The new page takes over the top overlay's entry, so Back returns to the page below it.
      history[covered || options.replace ? 'replaceState' : 'pushState'](null, '', to);
      shown = [];
      moved = '';
    }
    dispatchEvent(new PopStateEvent('popstate'));
  });
}
