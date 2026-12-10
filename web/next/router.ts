import { useMemo, useSyncExternalStore } from 'react';

export type AdminSection = 'credentials' | 'loras' | 'access';
export type Route =
  | { page: 'generate' }
  | { page: 'chat'; chatId?: string }
  | { page: 'library' }
  | { page: 'admin'; section: AdminSection };

// The rebuilt app is served under /next/ until it replaces the current one.
const base = /^\/next(\/|$)/.test(location.pathname) ? '/next' : '';
function parse(pathname: string, search: string): Route {
  const path = pathname.slice(base.length).replace(/\/+$/, '') || '/';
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
export function navigate(to: string, options: { replace?: boolean } = {}) {
  history[options.replace ? 'replaceState' : 'pushState'](null, '', base + to);
  dispatchEvent(new PopStateEvent('popstate'));
}
