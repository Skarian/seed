import React, { useRef, useState, useEffect, useCallback } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { toast } from 'react-hot-toast/headless';
import { api } from './api.js';
import {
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
export function useLibrarySelection(filter: LibraryFilter) {
  const mode = useMode(),
    setLibrary = useStore((s) => s.setLibrary),
    collections = useCollections(),
    change = useChangeCollection();
  const collection = collections.data?.find((c) => c.id === filter.collection),
    title = collection?.name ?? (filter.favorites ? 'Favorites' : 'Library');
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
    [visible, setVisible] = useState<string[]>([]),
    [checked, setChecked] = useState<string[]>([]);
  const token = useRef<string>(undefined),
    anchor = useRef(''),
    sequence = useRef(Promise.resolve()),
    epoch = useRef(0);
  const base = {
    mode,
    kind: filter.kind === 'all' ? undefined : filter.kind,
    favorites: filter.favorites,
    collection_id: filter.collection || undefined,
  };
  const send = (action: SelectionRequest['action'], extra: Partial<SelectionRequest> = {}) =>
    requestSelection({ ...base, action, visible, token: token.current, ...extra });
  const clear = useCallback(() => {
    epoch.current++;
    const previous = token.current;
    token.current = undefined;
    anchor.current = '';
    setResult(undefined);
    setSelecting(false);
    setDialog('');
    setChecked([]);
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
  useEffect(() => {
    if (!result) return undefined;
    let active = true;
    void requestSelection({ mode, token: result.token, action: 'read', visible }).then(
      (r) => {
        if (active) setChecked(r.selected);
      },
      () => {},
    );
    return () => {
      active = false;
    };
  }, [mode, result, visible]);
  useEffect(() => {
    const key = (e: KeyboardEvent) => {
      if (
        e.key === 'Escape' &&
        !dialog &&
        !busy &&
        !document.querySelector('[role=dialog],[role=alertdialog]')
      )
        clear();
    };
    window.addEventListener('keydown', key, true);
    return () => window.removeEventListener('keydown', key, true);
  }, [dialog, busy, clear]);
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
  const { changeItems, visit } = useSelectionActions(
    mode,
    send,
    token,
    sequence,
    setResult,
    setBusy,
    clear,
  );
  return {
    total,
    collections,
    change,
    setLibrary,
    mode,
    collection,
    title,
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
    changeItems,
    visit,
    send,
    token: result?.token,
  };
}
export type SelectionProps = {
  state: ReturnType<typeof useLibrarySelection>;
  items: LibraryAsset[];
  filter: LibraryFilter;
};
async function processFile(id: string, deleting: boolean) {
  if (!deleting) {
    const a = document.createElement('a');
    a.href = content(id);
    a.download = id;
    a.click();
    return true;
  }
  try {
    await api<object>(`/assets/${encodeURIComponent(id)}`, [], { method: 'DELETE' });
    return true;
  } catch {
    return false;
  }
}
type Send = (
  action: SelectionRequest['action'],
  extra?: Partial<SelectionRequest>,
) => Promise<SelectionResult>;
function useSelectionActions(
  mode: SelectionRequest['mode'],
  send: Send,
  token: React.RefObject<string | undefined>,
  pending: React.RefObject<Promise<void>>,
  setResult: (r: SelectionResult) => void,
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
    if (!token.current) return;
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
              Added {plural(r.count, 'item')} to {label}{' '}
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
  const visit = async (deleting: boolean) => {
    await pending.current;
    if (!token.current) return;
    setBusy(true);
    let after = '',
      failures = 0;
    try {
      for (;;) {
        const r = await send('page', { after });
        if (!r.ids.length) break;
        const done: string[] = [];
        for (const id of r.ids) {
          if (await processFile(id, deleting)) done.push(id);
          else failures++;
        }
        if (deleting && done.length) await send('forget', { visible: done });
        after = r.ids.at(-1) ?? '';
      }
      if (deleting) {
        if (failures) {
          const r = await send('read');
          setResult(r);
          toast.error(`${failures} items could not be deleted`);
        } else clear();
        await refresh();
      }
    } finally {
      setBusy(false);
    }
  };
  return { changeItems, visit };
}
