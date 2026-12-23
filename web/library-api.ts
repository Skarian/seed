import { useEffect, useMemo, useState } from 'react';
import {
  mutationOptions,
  replaceEqualDeep,
  useInfiniteQuery,
  useIsMutating,
  useMutation,
  useMutationState,
  useQuery,
  useQueryClient,
  type InfiniteData,
  type QueryClient,
} from '@tanstack/react-query';
import type {
  AssetCollection,
  AssetDetails,
  AssetNote,
  AssetOrganization,
  CollectionList,
  LibraryAsset,
  LibraryPage,
  SavedFrame,
} from '../shared/contracts/library.js';
import { api, jobsChanged, read, readAsset } from './api.js';
import { toast } from 'react-hot-toast/headless';
import { plural } from './format.js';
import type { SelectionRequest, DeletionResult } from '../shared/contracts/library.js';
import { useMode } from './store.js';

const keys = { library: ['library'], collections: ['collections'] } as const;

// Library. The query cache is the one store for files, favorites and collections: every
// confirmed change is written into each cached list, and pending changes win over reads.
type Pages = InfiniteData<LibraryPage>;
export type LibraryKind = 'all' | LibraryAsset['kind'];
export type LibraryFilter = {
  kind: LibraryKind;
  agents?: boolean;
  favorites: boolean;
  collection: string;
};
const asset = (id: string, rest = '') => `/assets/${encodeURIComponent(id)}${rest}`;

// A layout can reuse completed rows only when the query appended to this exact list.
export const appendedTo = new WeakMap<LibraryAsset[], WeakRef<LibraryAsset[]>>();
function useUniquePages() {
  return useMemo(() => {
    let pages: LibraryPage[] = [],
      items: LibraryAsset[] = [],
      seen = new Set<string>();
    return (data: Pages) => {
      if (pages === data.pages) return items;
      const append =
        pages.length > 0 &&
        data.pages.length > pages.length &&
        pages.every((p, i) => p === data.pages[i]);
      const previous = items;
      if (!append) {
        seen = new Set();
        items = [];
      } else items = items.slice();
      for (const page of data.pages.slice(append ? pages.length : 0))
        for (const item of page.items)
          if (!seen.has(item.id)) {
            seen.add(item.id);
            items.push(item);
          }
      if (append) appendedTo.set(items, new WeakRef(previous));
      pages = data.pages;
      return items;
    };
  }, []);
}
const pageQuery = (
  mode: string,
  { kind, favorites, collection, agents }: LibraryFilter,
  cursor = '',
) => {
  const query = new URLSearchParams({ mode });
  if (kind !== 'all') query.set('kind', kind);
  if (agents) query.set('agents', 'true');
  if (favorites) query.set('favorites', 'true');
  if (collection) query.set('collection_id', collection);
  if (cursor) query.set('cursor', cursor);
  return `/assets?${query}`;
};
export function useLibraryCount(filter: LibraryFilter) {
  const mode = useMode();
  return useQuery({
    queryKey: ['library-count', mode, filter],
    queryFn: read<{ count: number }>(
      pageQuery(mode, filter).replace('/assets?', '/assets/count?'),
      ['count'],
    ),
    select: (data) => data.count,
  });
}
const readPage = (path: string, signal: AbortSignal) =>
  api<LibraryPage>(path, ['items', 'next_cursor'], { signal });
/** A fresh first page replaces the old one. With more pages loaded, the old first page's other
 *  files stay, since the next page was read from its cursor. */
function mergeFirst(data: Pages, fresh: LibraryPage): Pages {
  const [first, ...rest] = data.pages;
  if (first && replaceEqualDeep(first, fresh) === first) return data;
  // After an insertion, the merged page also holds older rows up to the original cursor.
  if (first && rest.length && fresh.next_cursor) {
    const head = first.items.slice(0, fresh.items.length);
    if (replaceEqualDeep(head, fresh.items) === head) return data;
  }
  if (!first || !rest.length) return { ...data, pages: [fresh] };
  const ids = new Set(fresh.items.map((item) => item.id));
  const kept = first.items.filter((item) => !ids.has(item.id));
  return { ...data, pages: [{ ...first, items: [...fresh.items, ...kept] }, ...rest] };
}
/** Reads a list's first page again and merges it in, unless a change was written or read
 *  meanwhile. */
export async function refreshFirstPage(
  client: QueryClient,
  queryKey: readonly unknown[],
  path: string,
  signal: AbortSignal,
) {
  if (client.isFetching({ queryKey })) return;
  // Nothing loaded yet, after a failed first read: read it again in full.
  if (!client.getQueryData(queryKey)) {
    void client.refetchQueries({ queryKey });
    return;
  }
  const readAt = client.getQueryState(queryKey)?.dataUpdatedAt;
  const fresh = await readPage(path, signal).catch(() => undefined);
  // A change written or read meanwhile is newer than this page.
  const state = client.getQueryState(queryKey);
  if (!fresh || signal.aborted || state?.dataUpdatedAt !== readAt) return;
  if (client.isFetching({ queryKey })) return;
  const previous = client.getQueryData<Pages>(queryKey);
  if (!previous) return;
  const merged = mergeFirst(previous, fresh);
  if (merged === previous) return;
  client.setQueryData<Pages>(queryKey, merged);
  void client.invalidateQueries({ queryKey: ['library-count'] });
}
/** Newest first, 50 a page. Every 3 s only the first page is read again and merged, so a long
 *  scrolled list costs one request a poll. */
export function useLibrary(filter: LibraryFilter, indexAll = false) {
  const mode = useMode();
  const client = useQueryClient();
  const { kind, favorites, collection, agents } = filter;
  const unique = useUniquePages();
  const query = useInfiniteQuery({
    queryKey: [...keys.library, mode, kind, favorites, collection, agents],
    queryFn: ({ signal, pageParam }) =>
      readPage(
        pageQuery(mode, filter, pageParam) + (indexAll && pageParam ? '&limit=1000' : ''),
        signal,
      ),
    initialPageParam: '',
    getNextPageParam: (page) => page.next_cursor ?? undefined,
    select: unique,
    structuralSharing: false,
    refetchOnWindowFocus: false,
  });
  const { fetchNextPage, hasNextPage, isFetching, isFetchNextPageError } = query;
  useEffect(() => {
    if (!indexAll || !hasNextPage || isFetching || isFetchNextPageError) return undefined;
    const idle = window.setTimeout(() => void fetchNextPage(), 100);
    return () => window.clearTimeout(idle);
  }, [indexAll, hasNextPage, isFetching, isFetchNextPageError, fetchNextPage]);
  useEffect(() => {
    const queryKey = [...keys.library, mode, kind, favorites, collection, agents];
    const path = pageQuery(mode, { kind, favorites, collection, agents });
    const controller = new AbortController();
    const poll = () => {
      if (!document.hidden) void refreshFirstPage(client, queryKey, path, controller.signal);
    };
    const timer = setInterval(poll, 3000);
    return () => {
      controller.abort();
      clearInterval(timer);
    };
  }, [client, mode, kind, favorites, collection, agents]);
  const hiding = useMutationState({
    filters: { mutationKey: ['delete-selection'], status: 'pending' },
    select: (m) => m.state.variables,
  });
  const data = useMemo(() => {
    const sets = hiding.flatMap((v) =>
      v && typeof v === 'object' && 'ids' in v && v.ids instanceof Set ? [v.ids] : [],
    );
    return sets.length
      ? query.data?.filter((item) => !sets.some((ids) => ids.has(item.id)))
      : query.data;
  }, [query.data, hiding]);
  return { ...query, data };
}
/** Rewrites matching files in every cached list. `keep` says whether the list, by its key
 *  `[library, mode, kind, favorites, collection, agents]`, still includes it. */
async function editLibrary(
  client: QueryClient,
  target: string | Set<string>,
  keep: (key: readonly unknown[]) => boolean,
  patch: Partial<LibraryAsset> = {},
) {
  const ids = typeof target === 'string' ? new Set([target]) : target;
  await client.cancelQueries({ queryKey: keys.library });
  for (const [key, data] of client.getQueriesData<Pages>({ queryKey: keys.library }))
    if (data)
      client.setQueryData<Pages>(key, {
        ...data,
        pages: data.pages.map((page) => ({
          ...page,
          items: page.items.flatMap((item) =>
            !ids.has(item.id) ? [item] : keep(key) ? [{ ...item, ...patch }] : [],
          ),
        })),
      });
  void client.invalidateQueries({ queryKey: keys.library });
  void client.invalidateQueries({ queryKey: ['library-count'] });
}
/** Writes a confirmed change into the file's details, cancelling a read that would undo it. */
async function writeAsset(client: QueryClient, id: string, change: Partial<AssetDetails>) {
  await client.cancelQueries({ queryKey: ['asset', id] });
  client.setQueryData<AssetDetails>(['asset', id], (old) => old && { ...old, ...change });
  void client.invalidateQueries({ queryKey: ['asset', id] });
}

export const assetQuery = (id: string | undefined) => ({
  queryKey: ['asset', id],
  queryFn: ({ signal }: { signal: AbortSignal }) => readAsset(id ?? '', signal),
  enabled: !!id,
});
export const useAsset = (id: string | undefined) => useQuery(assetQuery(id));

export function useDeleteSelection() {
  const client = useQueryClient();
  return useMutation({
    mutationKey: ['delete-selection'],
    mutationFn: ({
      token,
      mode,
    }: {
      token: string;
      mode: SelectionRequest['mode'];
      ids: Set<string>;
    }) =>
      api<DeletionResult>('/assets/selection', ['count', 'inUse', 'failed'], {
        body: { mode, token, action: 'delete', visible: [] },
      }),
    onSuccess: async ({ count, inUse, failed }, { ids: selected }) => {
      const deleted = new Set(selected);
      for (const id of [...inUse, ...failed]) deleted.delete(id);
      await editLibrary(client, deleted, () => false);
      void client.invalidateQueries({ queryKey: keys.collections });
      void client.invalidateQueries({ queryKey: ['asset'] });
      void jobsChanged(client);
      const message = 'Deleted ' + plural(count, 'item');
      const prefix = count ? message + '. ' : '';
      const skipped = failed.length + inUse.length;
      if (failed.length) toast.error(`${prefix}${skipped} couldn't be deleted.`);
      else if (inUse.length === 1) toast.error(prefix + '1 is in use and was kept.');
      else if (inUse.length) toast.error(`${prefix}${skipped} are in use and were kept.`);
      else if (count) toast.success(message);
    },
    onError: () => {
      toast.error("Couldn't delete these items.");
      void client.invalidateQueries({ queryKey: keys.library });
    },
  });
}
export function useDeleteAsset() {
  const client = useQueryClient();
  return useMutation({
    mutationFn: (id: string) => api<object>(asset(id), [], { method: 'DELETE' }),
    onSuccess: async (_, id) => {
      await editLibrary(client, id, () => false);
      void client.invalidateQueries({ queryKey: keys.collections });
      void jobsChanged(client);
    },
  });
}

/** True while a favorite or collection change for this file is saving; one at a time. */
export const useOrganizing = (id: string) => useIsMutating({ mutationKey: ['organize', id] }) > 0;
/** Pending values for a file's favorite or collection changes, oldest first. */
const usePending = (id: string, what: 'favorite' | 'collection') =>
  useMutationState({
    filters: { mutationKey: ['organize', id, what], status: 'pending' },
    select: (mutation): unknown => mutation.state.variables,
  });
/** The newest favorite value still saving, if any. */
export const usePendingFavorite = (id: string) =>
  usePending(id, 'favorite')
    .filter((value) => typeof value === 'boolean')
    .at(-1);
type CollectionToggle = { collection: string; included: boolean };
const isToggle = (value: unknown): value is CollectionToggle =>
  !!value && typeof value === 'object' && 'collection' in value && 'included' in value;
/** Collection changes still saving, oldest first. */
export const usePendingCollections = (id: string) => usePending(id, 'collection').filter(isToggle);
/** Saves a file's favorite, then writes it into every cached copy of the file. */
export const favoriteMutation = (client: QueryClient, id: string) =>
  mutationOptions({
    mutationKey: ['organize', id, 'favorite'],
    mutationFn: (favorite: boolean) =>
      api<{ favorite: boolean }>(asset(id, '/favorite'), ['favorite'], {
        method: 'PUT',
        body: { favorite },
      }),
    onSuccess: async ({ favorite }) => {
      await writeAsset(client, id, { favorite });
      await editLibrary(client, id, (key) => favorite || key[3] !== true, { favorite });
    },
  });
export const useSetFavorite = (id: string) => useMutation(favoriteMutation(useQueryClient(), id));
/** Adds a file to a collection or takes it out, then writes that into every cached copy. */
export const collectionMutation = (client: QueryClient, id: string) =>
  mutationOptions({
    mutationKey: ['organize', id, 'collection'],
    mutationFn: (input: CollectionToggle) =>
      api<AssetOrganization>(
        asset(id, `/collections/${encodeURIComponent(input.collection)}`),
        ['collection_ids'],
        { method: 'PUT', body: { included: input.included } },
      ),
    onSuccess: async (organization, input) => {
      await writeAsset(client, id, organization);
      void client.invalidateQueries({ queryKey: keys.collections });
      await editLibrary(client, id, (key) => input.included || key[4] !== input.collection);
    },
  });
export const useSetCollection = (id: string) =>
  useMutation(collectionMutation(useQueryClient(), id));

export const useCollections = () => {
  const mode = useMode();
  return useQuery({
    queryKey: [...keys.collections, mode],
    queryFn: read<CollectionList>(`/collections?mode=${mode}`, ['items']),
    select: (data) => data.items,
    refetchOnWindowFocus: 'always',
  });
};
export type CollectionChange =
  | { action: 'create'; name: string }
  | { action: 'rename'; id: string; name: string }
  | { action: 'delete'; id: string };
export function useChangeCollection() {
  const client = useQueryClient();
  const mode = useMode();
  return useMutation({
    mutationFn: (change: CollectionChange) => {
      const path = (id: string) => `/collections/${encodeURIComponent(id)}`;
      if (change.action === 'create')
        return api<AssetCollection>('/collections', ['id'], { body: { name: change.name, mode } });
      if (change.action === 'rename')
        return api<object>(path(change.id), [], { method: 'PATCH', body: { name: change.name } });
      return api<object>(path(change.id), [], { method: 'DELETE' });
    },
    onSuccess: (_, change) => {
      void client.invalidateQueries({ queryKey: keys.collections });
      if (change.action === 'delete') void client.invalidateQueries({ queryKey: keys.library });
    },
  });
}

export const noteQuery = (id: string) => ({
  queryKey: ['note', id],
  queryFn: read<AssetNote>(`/notes/${encodeURIComponent(id)}`, ['note', 'revision']),
  staleTime: 0,
});
export const useNote = (id: string) => useQuery(noteQuery(id));
/** Saves against the revision that was read; the server refuses a note changed elsewhere. */
export function useSaveNote() {
  const client = useQueryClient();
  return useMutation({
    mutationFn: (input: { id: string } & AssetNote) =>
      api<AssetNote>(`/notes/${encodeURIComponent(input.id)}`, ['note', 'revision'], {
        method: 'PUT',
        body: { note: input.note, revision: input.revision },
      }),
    onSuccess: (saved, input) => client.setQueryData(['note', input.id], saved),
  });
}

export function useSaveFrame(id: string) {
  const client = useQueryClient();
  return useMutation({
    mutationFn: (seconds: number) =>
      api<SavedFrame>(asset(id, '/frames'), ['id', 'url'], {
        body: { time_seconds: seconds },
      }),
    onSuccess: () => {
      void client.invalidateQueries({ queryKey: keys.library });
      void client.invalidateQueries({ queryKey: ['library-count'] });
    },
  });
}

/** Browses the visible list by identity: polling never changes the file on screen, a file
 *  that leaves the list hands over to its neighbour, and stepping past the end loads more. */
export function useBrowse(
  items: LibraryAsset[],
  query: ReturnType<typeof useLibrary>,
  scope: string,
) {
  const [selected, setSelected] = useState<{ id: string; index: number; scope: string } | null>(
    null,
  );
  const live = selected?.scope === scope ? selected : null;
  const found = live ? items.findIndex((item) => item.id === live.id) : -1;
  const index = found >= 0 ? found : Math.min(live?.index ?? 0, items.length - 1);
  const current = live ? items[index] : undefined;
  // Adopt the neighbour, or close, while rendering: the next poll then follows the new file.
  if (selected && !current) setSelected(null);
  else if (current && selected && (current.id !== selected.id || index !== selected.index))
    setSelected({ id: current.id, index, scope });
  const go = async (next: number) => {
    const item =
      items[next] ??
      (next === items.length ? (await query.fetchNextPage()).data?.[next] : undefined);
    if (item) setSelected({ id: item.id, index: next, scope });
  };
  return {
    asset: current,
    index,
    open: (item: LibraryAsset) => setSelected({ id: item.id, index: items.indexOf(item), scope }),
    go,
    close: () => setSelected(null),
  };
}
