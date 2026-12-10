import {
  useInfiniteQuery,
  useIsMutating,
  useMutation,
  useMutationState,
  useQuery,
  useQueryClient,
  type InfiniteData,
  type QueryClient,
} from '@tanstack/react-query';
import type { AssetCollection, AssetOrganization, LibraryAsset } from '../../shared/studio.js';
import { api, jobsChanged } from './api.js';
import { useMode } from './store.js';

const keys = { library: ['library'], collections: ['collections'] } as const;

// Library. The query cache is the one store for files, favorites and collections: every
// confirmed change is written into each cached list, and pending changes win over reads.
type LibraryPage = { items: LibraryAsset[]; next_cursor: string | null };
type Pages = InfiniteData<LibraryPage>;
export type LibraryKind = 'all' | LibraryAsset['kind'];
export type LibraryFilter = { kind: LibraryKind; favorites: boolean; collection: string };
/** `GET /assets/:id`: the file's metadata and organization. Not declared in shared/. */
export type AssetDetails = Partial<AssetOrganization> & {
  kind: LibraryAsset['kind'];
  name: string;
  mime_type?: string;
  width?: number;
  height?: number;
  duration?: number;
  size?: number;
  has_audio?: boolean;
  fps?: number;
  executor?: 'local' | 'cloud';
  execution_profile?: string;
  state?: 'uploading' | 'verifying' | 'ready' | 'error';
  error?: string;
};
export type AssetNote = { note: string; revision: number };
const asset = (id: string, rest = '') => `/assets/${encodeURIComponent(id)}${rest}`;

const unique = (data: Pages) => {
  const seen = new Set<string>();
  return data.pages
    .flatMap((page) => page.items)
    .filter((item) => !seen.has(item.id) && !!seen.add(item.id));
};
/** Newest first, 50 a page, polled every 3 s; a poll refreshes every loaded page. */
export function useLibrary({ kind, favorites, collection }: LibraryFilter) {
  const mode = useMode();
  return useInfiniteQuery({
    queryKey: [...keys.library, mode, kind, favorites, collection],
    queryFn: ({ signal, pageParam }) => {
      const query = new URLSearchParams({ mode });
      if (kind !== 'all') query.set('kind', kind);
      if (favorites) query.set('favorites', 'true');
      if (collection) query.set('collection_id', collection);
      if (pageParam) query.set('cursor', pageParam);
      return api<LibraryPage>(`/assets?${query}`, ['items', 'next_cursor'], { signal });
    },
    initialPageParam: '',
    getNextPageParam: (page) => page.next_cursor ?? undefined,
    select: unique,
    refetchInterval: 3000,
  });
}
/** Rewrites one file in every cached list. `keep` says whether the list, by its key
 *  `[library, mode, kind, favorites, collection]`, still includes it. */
async function editLibrary(
  client: QueryClient,
  id: string,
  keep: (key: readonly unknown[]) => boolean,
  patch: Partial<LibraryAsset> = {},
) {
  await client.cancelQueries({ queryKey: keys.library });
  for (const [key, data] of client.getQueriesData<Pages>({ queryKey: keys.library }))
    if (data)
      client.setQueryData<Pages>(key, {
        ...data,
        pages: data.pages.map((page) => ({
          ...page,
          items: page.items.flatMap((item) =>
            item.id !== id ? [item] : keep(key) ? [{ ...item, ...patch }] : [],
          ),
        })),
      });
  void client.invalidateQueries({ queryKey: keys.library });
}

export const useAsset = (id: string | undefined) =>
  useQuery({
    queryKey: ['asset', id],
    queryFn: ({ signal }) => api<AssetDetails>(asset(id ?? ''), ['kind', 'name'], { signal }),
    enabled: !!id,
  });

export function useDeleteAsset() {
  const client = useQueryClient();
  return useMutation({
    mutationFn: (id: string) => api<object>(asset(id), [], { method: 'DELETE' }),
    onSuccess: async (_, id) => {
      await editLibrary(client, id, () => false);
      void client.invalidateQueries({ queryKey: keys.collections });
      jobsChanged(client);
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
export function useSetFavorite(id: string) {
  const client = useQueryClient();
  return useMutation({
    mutationKey: ['organize', id, 'favorite'],
    mutationFn: (favorite: boolean) =>
      api<{ favorite: boolean }>(asset(id, '/favorite'), ['favorite'], {
        method: 'PUT',
        body: { favorite },
      }),
    onSuccess: async ({ favorite }) => {
      client.setQueryData<AssetDetails>(['asset', id], (old) => old && { ...old, favorite });
      await editLibrary(client, id, (key) => favorite || key[3] !== true, { favorite });
    },
  });
}
export function useSetCollection(id: string) {
  const client = useQueryClient();
  return useMutation({
    mutationKey: ['organize', id, 'collection'],
    mutationFn: (input: CollectionToggle) =>
      api<AssetOrganization>(
        asset(id, `/collections/${encodeURIComponent(input.collection)}`),
        ['collection_ids'],
        { method: 'PUT', body: { included: input.included } },
      ),
    onSuccess: async (organization, input) => {
      client.setQueryData<AssetDetails>(['asset', id], (old) => old && { ...old, ...organization });
      void client.invalidateQueries({ queryKey: keys.collections });
      await editLibrary(client, id, (key) => input.included || key[4] !== input.collection);
    },
  });
}

export const useCollections = () => {
  const mode = useMode();
  return useQuery({
    queryKey: [...keys.collections, mode],
    queryFn: ({ signal }) =>
      api<{ items: AssetCollection[] }>(`/collections?mode=${mode}`, ['items'], { signal }),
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
  queryFn: ({ signal }: { signal: AbortSignal }) =>
    api<AssetNote>(`/notes/${encodeURIComponent(id)}`, ['note', 'revision'], { signal }),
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
      api<{ id: string; url: string }>(asset(id, '/frames'), ['id', 'url'], {
        body: { time_seconds: seconds },
      }),
    onSuccess: () => void client.invalidateQueries({ queryKey: keys.library }),
  });
}
