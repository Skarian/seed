import { Confirm, Menu, Popover } from './overlays.js';
import { LibraryGrid, Tile } from './library-grid.js';
import React, { useState, useRef, useEffect } from 'react';
import {
  useCollections,
  useChangeCollection,
  useLibraryCount,
  useBrowse,
  useLibrary,
  type LibraryFilter,
  type LibraryKind,
} from './library-api.js';
import { plural } from './format.js';
import { content } from './media-files.js';
import { useLibrarySelection, type SelectionProps } from './library-selection.js';
import { SelectionDialogs, CollectionChoices } from './collections.js';
import { MediaPreview } from './preview.js';
import { useMode, useStore } from './store.js';
import {
  TextInput,
  CheckIcon,
  Button,
  Empty,
  ErrorText,
  Loading,
  Notice,
  cx,
  icons,
  useMediaQuery,
  toast,
} from './ui.js';

type Library = ReturnType<typeof useLibrary>;
const kinds: Array<[LibraryKind, string]> = [
  ['all', 'All'],
  ['image', 'Images'],
  ['video', 'Videos'],
  ['audio', 'Audio'],
];
const overlay =
  'grid size-6 place-items-center rounded-full border-2 border-white bg-black/30 text-white backdrop-blur-sm transition hover:bg-black/70 disabled:opacity-40';

export function Library({ drawerButton }: { drawerButton: React.ReactNode }) {
  const mode = useMode(),
    view = useStore((s) => s.library);
  const filter = {
    kind: view.kind,
    favorites: !view.collection[mode] && view.favorites,
    collection: view.collection[mode] ?? '',
  };
  return (
    <LibraryView drawerButton={drawerButton} key={JSON.stringify([mode, filter])} filter={filter} />
  );
}
function LibraryView({
  filter,
  drawerButton,
}: {
  filter: LibraryFilter;
  drawerButton: React.ReactNode;
}) {
  const state = useLibrarySelection(filter);
  const query = useLibrary(filter, (state.total ?? 0) >= 500),
    items = query.data ?? [],
    browse = useBrowse(items, query, JSON.stringify(filter)),
    { asset } = browse;

  const { setVisible, setLibrary, collection, title, selected, selecting, toggle } = state;
  return (
    <div className="mx-auto flex h-[var(--viewport-height,100dvh)] w-full max-w-[1600px] flex-col">
      <LibraryHeader drawerButton={drawerButton} state={state} items={items} filter={filter} />

      <div
        aria-label="Library media"
        role="region"
        className={cx(
          'min-h-0 flex-1 overflow-y-auto pb-4',
          selecting && 'max-sm:mb-[calc(64px+env(safe-area-inset-bottom))]',
        )}
      >
        {query.isError && (
          <Notice className="m-4" tone="danger">
            Could not load Library.
          </Notice>
        )}
        {!query.data ? (
          !query.isError && <Loading className="p-4">Loading Library...</Loading>
        ) : !items.length ? (
          <Empty
            title={
              filter.kind === 'all'
                ? !filter.collection && !filter.favorites
                  ? 'No media yet'
                  : 'No items in ' + title
                : `No ${kinds.find((k) => k[0] === filter.kind)?.[1].toLowerCase()} in ${title}`
            }
            action={
              filter.kind !== 'all' && (
                <Button onClick={() => setLibrary({ kind: 'all' })}>Clear filter</Button>
              )
            }
          >
            {collection && 'Select items in All media and choose Add to collection.'}
          </Empty>
        ) : (
          <div className="sm:px-6">
            <LibraryGrid
              items={items}
              selection={selecting ? state : undefined}
              onVisible={selecting ? setVisible : undefined}
            >
              {(item) => (
                <Tile
                  asset={item}
                  label={item.name}
                  pressed={selecting ? selected.has(item.id) : undefined}
                  onHold={() => toggle(item.id)}
                  onClick={(e) =>
                    selecting || e.metaKey || e.ctrlKey || e.shiftKey
                      ? toggle(item.id, e.shiftKey)
                      : browse.open(item)
                  }
                >
                  {item.favorite && (
                    <span className="pointer-events-none absolute bottom-1 left-1 p-1 text-[#e9b949] drop-shadow-md">
                      {icons.starred}
                    </span>
                  )}
                  <button
                    type="button"
                    aria-label={'Select ' + item.name}
                    className={cx(
                      overlay,
                      'absolute left-1 top-1 opacity-0 group-hover:opacity-100 focus:opacity-100 pointer-coarse:hidden',
                      selecting && 'opacity-100',
                      selected.has(item.id) && 'bg-accent! hover:bg-accent!',
                    )}
                    onClick={(e) => toggle(item.id, e.shiftKey)}
                  >
                    {selected.has(item.id) && <CheckIcon />}
                  </button>
                </Tile>
              )}
            </LibraryGrid>
          </div>
        )}
        <LoadMore query={query} />
      </div>
      <SelectionDialogs state={state} items={items} filter={filter} />
      {asset && (
        <MediaPreview
          label={asset.kind === 'image' ? 'Saved image' : 'Saved media'}
          media={{ ...asset, url: content(asset.id) }}
          controls={
            query.isError && (
              <Notice tone="danger">
                {query.isFetchNextPageError
                  ? 'Could not load older media. Try again.'
                  : 'Could not load Library. Retrying…'}
              </Notice>
            )
          }
          nav={{
            noun: 'file',
            index: browse.index,
            total: items.length,
            more: query.hasNextPage,
            loading: query.isFetchingNextPage,
            go: (index) => void browse.go(index),
          }}
          onClose={browse.close}
        />
      )}
    </div>
  );
}

const baseFilter: LibraryFilter = { kind: 'all', favorites: false, collection: '' };
export function LibraryNav({ close }: { close: () => void }) {
  const mode = useMode(),
    view = useStore((s) => s.library),
    set = useStore((s) => s.setLibrary);
  const collections = useCollections(),
    create = useChangeCollection();
  const all = useLibraryCount(baseFilter),
    fav = useLibraryCount({ ...baseFilter, favorites: true });
  const [name, setName] = useState<string>();
  const dest = (collection: string, favorites: boolean) => {
    set({ collection: { ...view.collection, [mode]: collection }, favorites });
    close();
  };
  const button = (label: string, id: string, favorites: boolean, count: number | undefined) => (
    <button
      type="button"
      key={label + id}
      aria-current={
        (view.collection[mode] ?? '') === id && view.favorites === favorites ? 'page' : undefined
      }
      className="flex min-h-11 w-full items-center gap-2 rounded-md px-3 text-left hover:bg-hover aria-[current=page]:bg-selected"
      onClick={() => dest(id, favorites)}
    >
      {id ? icons.folder : favorites ? icons.star : icons.library}
      {label}
      <span className="ml-auto text-subtle">{count}</span>
    </button>
  );
  return (
    <nav aria-label="Library scopes">
      {button('All media', '', false, all.data)}
      {button('Favorites', '', true, fav.data)}
      <div className="mt-4 flex items-center justify-between px-3 text-sm text-muted">
        Collections
        <Button variant="ghost" aria-label="New collection" onClick={() => setName('')}>
          {icons.plus}
        </Button>
      </div>
      {collections.data?.map((c) => button(c.name, c.id, false, c.count))}
      {name !== undefined && (
        <Confirm
          title="New collection"
          action="Create collection"
          tone="primary"
          disabled={!name.trim()}
          onClose={() => setName(undefined)}
          onConfirm={async () => {
            const c = await create.mutateAsync({ action: 'create', name });
            if ('id' in c && typeof c.id === 'string') dest(c.id, false);
          }}
        >
          <TextInput
            aria-label="Collection name"
            value={name}
            onChange={(e) => setName(e.target.value)}
          />
        </Confirm>
      )}
    </nav>
  );
}

function LibraryHeader({
  state,
  filter,
  drawerButton,
}: SelectionProps & { drawerButton: React.ReactNode }) {
  const {
    update,
    total,
    setLibrary,
    collection,
    title,

    selecting,
    setSelecting,
    setDialog,
    setName,
    setSearch,
    busy,
    count,
    clear,
    changeItems,
    visit,
  } = state;
  const phone = useMediaQuery('(max-width:639px)');
  const selectButton = (
    <Button
      className="ml-auto min-h-11"
      variant="ghost"
      disabled={busy || total === undefined}
      onClick={() => {
        setSelecting(true);
        if (selecting) update('all');
      }}
    >
      {selecting ? (phone ? 'Select all' : 'Select all ' + (total ?? '')) : 'Select'}
    </Button>
  );
  const act = (label: string, icon: React.ReactNode, fn: () => void) => (
    <Button
      disabled={!count || busy}
      variant="ghost"
      className={cx('min-h-11 max-sm:flex-col max-sm:gap-0', label === 'Delete' && 'text-danger!')}
      onClick={fn}
    >
      {icon}
      {label}
    </Button>
  );
  return (
    <header className="relative z-20 shrink-0 border-b border-line bg-canvas px-3 pb-3 pt-4 sm:px-6 sm:pt-6">
      {selecting ? (
        <div className="flex flex-wrap items-center gap-2">
          <Button disabled={busy} variant="ghost" aria-label="Clear selection" onClick={clear}>
            {icons.close}
          </Button>
          <strong role="status">{state.progress ?? count + ' selected'}</strong>
          {phone && selectButton}
          <div className="ml-auto flex items-center justify-around bg-canvas max-sm:fixed max-sm:inset-x-0 max-sm:bottom-0 max-sm:min-h-[calc(64px+env(safe-area-inset-bottom))] max-sm:border-t max-sm:border-line max-sm:pb-[env(safe-area-inset-bottom)]">
            {act(
              state.allFavorite ? 'Unfavorite' : 'Favorite',
              state.allFavorite ? icons.starred : icons.star,
              () => void changeItems('favorite'),
            )}
            {phone ? (
              act('Add to', icons.collect, () => {
                setSearch('');
                setDialog('add');
              })
            ) : (
              <Popover
                label="Add to collection"
                trigger={act('Add to collection', icons.collect, () => setSearch(''))}
              >
                <CollectionChoices state={state} />
              </Popover>
            )}
            {collection &&
              !phone &&
              act(
                'Remove from ' + title,
                icons.collect,
                () => void changeItems('remove', collection.id, title),
              )}
            {act(
              'Download',
              icons.download,
              () => void visit(false).catch(() => toast.error('Could not download items')),
            )}
            {act('Delete', icons.trash, () => setDialog('delete'))}
          </div>
        </div>
      ) : (
        <div className="flex items-center gap-3">
          {drawerButton}
          <h1 className="text-2xl font-semibold">{title}</h1>
          {total !== undefined && <span className="text-muted">{plural(total, 'item')}</span>}
          {phone && selectButton}
          {collection && (
            <Menu
              trigger={
                <Button className="ml-auto" aria-label="Collection options">
                  {icons.more}
                </Button>
              }
              items={[
                {
                  label: 'Rename',
                  onSelect: () => {
                    setName(title);
                    setDialog('rename');
                  },
                },
                { label: 'Delete collection', danger: true, onSelect: () => setDialog('drop') },
              ]}
            />
          )}
        </div>
      )}
      <div className="mt-3 flex items-center justify-between sm:mt-4">
        <div
          role="group"
          aria-label="Media type"
          className="flex rounded-md border border-line bg-surface p-0.5 max-sm:w-full"
        >
          {kinds.map(([kind, label]) => (
            <button
              type="button"
              key={kind}
              aria-pressed={filter.kind === kind}
              className="rounded-md px-3 py-1 max-sm:flex-1 aria-pressed:bg-selected pointer-coarse:min-h-11"
              onClick={() => setLibrary({ kind })}
            >
              {label}
            </button>
          ))}
        </div>
        {!phone && selectButton}
      </div>
    </header>
  );
}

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
