import { Button, ErrorText, CheckIcon, cx } from './ui.js';
import React, { useRef, useState, useEffect, useCallback } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { toast } from 'react-hot-toast/headless';
import { api } from './api.js';
import {
  type useLibrary,
  useDeleteSelection,
  useLibraryCount,
  useCollections,
  useChangeCollection,
  type LibraryFilter,
} from './library-api.js';
import type {
  SelectionRequest,
  SelectionResult,
  LibraryAsset,
} from '../shared/contracts/library.js';
import { useMode, useStore } from './store.js';
import { useHistoryEntry } from './router.js';
import { plural } from './format.js';
import { content } from './media-files.js';
function dayBounds(date: string) {
  const start = new Date(date);
  start.setHours(0, 0, 0, 0);
  const end = new Date(start);
  end.setDate(end.getDate() + 1);
  return { start: start.toISOString(), end: end.toISOString() };
}
const requestSelection = (body: SelectionRequest) =>
  api<SelectionResult>('/assets/selection', ['token', 'count', 'selected', 'collections', 'ids'], {
    body,
  });
function useVisibleSelection(
  result: SelectionResult | undefined,
  visible: string[],
  dates: string[],
  setChecked: (ids: string[]) => void,
  setDayStates: (days: SelectionResult['days']) => void,
  scope: Pick<SelectionRequest, 'mode' | 'kind' | 'favorites' | 'agents' | 'collection_id'>,
) {
  useEffect(() => {
    if (!result) return undefined;
    let active = true;
    void requestSelection({
      ...scope,
      token: result.token,
      action: 'read',
      visible,
      days: dates.map((date) => ({ date, ...dayBounds(date) })),
    }).then(
      (r) => {
        if (active) {
          setChecked(r.selected);
          setDayStates(r.days);
        }
      },
      () => {},
    );
    return () => {
      active = false;
    };
  }, [result, visible, dates, scope, setChecked, setDayStates]);
}
export function useLibrarySelection(filter: LibraryFilter) {
  const mode = useMode(),
    setLibrary = useStore((s) => s.setLibrary),
    collections = useCollections(),
    change = useChangeCollection();
  const collection = collections.data?.find((c) => c.id === filter.collection),
    title =
      collection?.name ?? (filter.agents ? 'Agents' : filter.favorites ? 'Favorites' : 'Library');
  useEffect(() => {
    if (filter.collection && collections.data && !collection)
      setLibrary({ collection: { ...useStore.getState().library.collection, [mode]: '' } });
  }, [filter.collection, collections.data, collection, mode, setLibrary]);
  const total = useLibraryCount(filter).data;
  const [selecting, setSelecting] = useState(false),
    [dialog, setDialog] = useState(''),
    [name, setName] = useState(''),
    [search, setSearch] = useState(''),
    [busy, setBusy] = useState(false);
  const [result, setResult] = useState<SelectionResult>(),
    [{ ids: visible, dates }, setVisible] = useState<{ ids: string[]; dates: string[] }>({
      ids: [],
      dates: [],
    }),
    [dayStates, setDayStates] = useState<SelectionResult['days']>(),
    [checked, setChecked] = useState<string[]>([]);
  const token = useRef<string>(undefined),
    anchor = useRef(''),
    sequence = useRef(Promise.resolve()),
    epoch = useRef(0);
  const base = React.useMemo(
    () => ({
      mode,
      kind: filter.kind === 'all' ? undefined : filter.kind,
      favorites: filter.favorites,
      agents: filter.agents,
      collection_id: filter.collection || undefined,
    }),
    [mode, filter.kind, filter.collection, filter.favorites, filter.agents],
  );
  const send = useCallback(
    (action: SelectionRequest['action'], extra: Partial<SelectionRequest> = {}) =>
      requestSelection({ ...base, action, visible, token: token.current, ...extra }),
    [base, visible],
  );
  const clear = useCallback(() => {
    epoch.current++;
    const previous = token.current;
    token.current = undefined;
    anchor.current = '';
    setResult(undefined);
    setSelecting(false);
    setDialog('');
    setChecked([]);
    setDayStates(undefined);
    if (previous)
      void requestSelection({ mode, token: previous, action: 'clear', visible: [] }).catch(
        () => {},
      );
  }, [mode]);
  useEffect(
    () => () => {
      epoch.current++;
      const previous = token.current;
      if (previous)
        void requestSelection({ mode, token: previous, action: 'clear', visible: [] }).catch(
          () => {},
        );
    },
    [mode],
  );
  useVisibleSelection(result, visible, dates, setChecked, setDayStates, base);
  useEffect(() => {
    const key = (e: KeyboardEvent) => {
      if (
        e.key === 'Escape' &&
        !dialog &&
        !busy &&
        !document.querySelector('[role=dialog],[role=alertdialog],[role=menu]')
      )
        clear();
    };
    window.addEventListener('keydown', key, true);
    return () => window.removeEventListener('keydown', key, true);
  }, [dialog, busy, clear]);
  useHistoryEntry(() => !busy && clear(), selecting);
  const update = (action: SelectionRequest['action'], extra: Partial<SelectionRequest> = {}) => {
    if (busy) return;
    setSelecting(true);
    const version = epoch.current;
    sequence.current = sequence.current
      .then(async () => {
        if (version !== epoch.current) return;
        const r = await send(action, extra);
        if (version !== epoch.current) {
          await requestSelection({ mode, token: r.token, action: 'clear', visible: [] });
          return;
        }
        token.current = r.token;
        setResult(r);
        setChecked(r.selected);
      })
      .catch(() => toast.error('Could not update selection'))
      .then(() => {});
  };
  const toggle = (id: string, range = false) => {
    if (range && anchor.current) update('range', { id, anchor: anchor.current });
    else {
      anchor.current = id;
      update('toggle', { id });
    }
  };
  const actions = useSelectionActions(mode, send, token, sequence, setBusy, clear);
  return {
    total,
    collections,
    change,
    setLibrary,
    mode,
    collection,
    title,
    dayStates,
    allFavorite: !!result?.count && result.allFavorite,
    selected: new Set(checked),
    setVisible,
    selecting,
    setSelecting,
    dialog,
    setDialog,
    name,
    setName,
    search,
    setSearch,
    busy,
    count: result?.count ?? 0,
    clear,
    toggle,
    day: (date: string) => update('day', dayBounds(date)),
    update,
    ...actions,
    send,
    token: result?.token,
  };
}
export type SelectionProps = {
  state: ReturnType<typeof useLibrarySelection>;
  items: LibraryAsset[];
  filter: LibraryFilter;
};
type Send = (
  action: SelectionRequest['action'],
  extra?: Partial<SelectionRequest>,
) => Promise<SelectionResult>;
function useSelectionActions(
  mode: SelectionRequest['mode'],
  send: Send,
  tokenRef: React.RefObject<string | undefined>,
  pending: React.RefObject<Promise<void>>,
  setBusy: (value: boolean) => void,
  clear: () => void,
) {
  const client = useQueryClient();
  const refresh = () =>
    Promise.all(
      ['library', 'asset', 'collections', 'library-count', 'studio', 'jobs'].map((key) =>
        client.invalidateQueries({ queryKey: [key] }),
      ),
    );
  const changeItems = async (
    action: 'favorite' | 'add' | 'remove',
    id?: string,
    label?: string,
  ) => {
    await pending.current;
    if (!tokenRef.current) return;
    setBusy(true);
    try {
      const r = await send(action, { collection: id });
      clear();
      await refresh();
      if (r.undo) {
        const undo = r.undo;
        toast(
          (t) => (
            <>
              {action === 'add' ? 'Added' : 'Removed'} {plural(r.count, 'item')}{' '}
              {action === 'add' ? 'to' : 'from'} {label}{' '}
              <button
                type="button"
                onClick={() => {
                  toast.dismiss(t.id);
                  void requestSelection({
                    mode,
                    token: undo,
                    action: 'undo',
                    collection: id,
                    visible: [],
                  })
                    .then(refresh)
                    .catch(() => toast.error('Could not undo collection change'));
                }}
              >
                Undo
              </button>
            </>
          ),
          { duration: 6000 },
        );
      }
    } catch {
      toast.error('Could not update selected items');
    } finally {
      setBusy(false);
    }
  };
  const download = async () => {
    await pending.current;
    if (!tokenRef.current) return;
    setBusy(true);
    let after = '';
    try {
      for (;;) {
        const r = await send('page', { after });
        if (!r.ids.length) break;
        for (const id of r.ids) {
          const a = document.createElement('a');
          a.href = content(id);
          a.download = id;
          a.click();
          after = id;
        }
      }
    } finally {
      setBusy(false);
    }
  };
  const remove = useDeleteSelection();
  return {
    changeItems,
    download,
    previewDelete: async () => {
      await pending.current;
      return send('preview', { visible: [] });
    },
    deleteItems: async (ids: string[]) => {
      const current = tokenRef.current;
      if (!current) return;
      tokenRef.current = undefined;
      clear();
      await remove.mutateAsync({ mode, token: current, ids: new Set(ids) });
    },
  };
}

export function DayCheck({
  state,
  label,
  date,
}: {
  state: SelectionProps['state'];
  label: string;
  date: string;
}) {
  const pressed = state.dayStates?.[date] ?? false;
  return (
    <button
      type="button"
      aria-label={`Select ${label}`}
      aria-pressed={pressed}
      className="grid size-11 place-items-center"
      onClick={() => state.day(date)}
    >
      <span
        className={cx(
          'grid size-5 place-items-center rounded-full border border-current',
          pressed && 'bg-accent text-white',
        )}
      >
        {pressed === 'mixed' ? (
          <span className="h-0.5 w-2.5 bg-current" />
        ) : (
          pressed && <CheckIcon />
        )}
      </span>
    </button>
  );
}

type Library = ReturnType<typeof useLibrary>;
/** Loads the next page when it scrolls into view; a button for keyboards and failures. */
export function LoadMore({ query, disabled }: { query: Library; disabled?: boolean }) {
  const ref = useRef<HTMLDivElement>(null);
  const { hasNextPage, isFetchingNextPage, isFetchNextPageError, fetchNextPage } = query;
  const idle = hasNextPage && !isFetchingNextPage && !isFetchNextPageError && !disabled;
  useEffect(() => {
    const element = ref.current;
    if (!element || !idle) return undefined;
    const observer = new IntersectionObserver(
      (seen) => seen.some((entry) => entry.isIntersecting) && void fetchNextPage(),
      { root: element.closest('.overflow-y-auto'), rootMargin: '1400px 0px' },
    );
    observer.observe(element);
    return () => observer.disconnect();
  }, [idle, fetchNextPage]);
  if (!hasNextPage) return null;
  return (
    <div ref={ref} className="mt-6 grid justify-items-center gap-2">
      <ErrorText>{isFetchNextPageError && 'Could not load older media. Try again.'}</ErrorText>
      <Button disabled={isFetchingNextPage || disabled} onClick={() => void fetchNextPage()}>
        {isFetchingNextPage ? 'Loading…' : 'Load more'}
      </Button>
    </div>
  );
}
