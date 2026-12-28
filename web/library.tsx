import { Confirm, Menu, Popover } from './overlays.js';
import { LibraryGrid, Tile } from './library-grid.js';
import React, { useState } from 'react';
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
import { LoadMore, useLibrarySelection, type SelectionProps } from './library-selection.js';
import { SelectionDialogs, CollectionChoices } from './collections.js';
import { MediaPreview } from './preview.js';
import { useMode, useStore } from './store.js';
import {
  TextInput,
  CheckIcon,
  Button,
  Empty,
  Notice,
  Retry,
  cx,
  icons,
  useMediaQuery,
  toast,
} from './ui.js';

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
  const scope = view.collection[mode] ?? '',
    agents = scope === 'agents',
    favorites = scope === 'favorites';
  const collection = agents || favorites ? '' : scope;
  const filter = { kind: view.kind, agents, favorites, collection };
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

  const kind = { all: 'items', image: 'images', video: 'videos', audio: 'audio' }[filter.kind];
  const loadError = query.isFetchNextPageError
    ? 'Could not load older media. Try again.'
    : 'Could not load Library. Retrying…';
  const { setVisible, setLibrary, collection, title, selected, selecting, toggle } = state;
  return (
    <div className="mx-auto flex h-[var(--viewport-height,100dvh)] w-full max-w-[1600px] flex-col">
      <LibraryHeader
        ready={!!query.data}
        drawerButton={drawerButton}
        state={state}
        filter={filter}
      />

      <div
        aria-label="Library media"
        role="region"
        className={cx(
          'min-h-0 flex-1 overflow-y-auto pb-4',
          selecting && 'max-sm:mb-[calc(64px+env(safe-area-inset-bottom))]',
        )}
      >
        {!query.data ? (
          query.isError ? (
            <Empty
              icon={icons.library}
              title="Couldn’t load your Library"
              action={<Retry onClick={() => void query.refetch()} />}
            />
          ) : (
            <div
              role="status"
              aria-label="Loading Library"
              className="@container sm:px-6 motion-safe:animate-pulse"
            >
              <div className="flex h-11 items-center px-3 sm:px-0">
                <span className="h-3 w-20 rounded bg-line" />
              </div>
              <div className="grid grid-cols-2 gap-0.5 sm:gap-1 max-sm:@min-[458px]:grid-cols-3 sm:@min-[716px]:grid-cols-3 sm:@min-[1075px]:grid-cols-4">
                {Array.from({ length: 16 }, (_, i) => (
                  <div key={i} className="aspect-video bg-line" />
                ))}
              </div>
            </div>
          )
        ) : !items.length ? (
          <Empty
            icon={icons.library}
            title={
              collection || filter.favorites || filter.agents
                ? 'No ' + kind + ' in ' + title
                : filter.kind === 'all'
                  ? 'No media yet'
                  : 'No ' + kind + ' yet'
            }
            action={
              filter.kind !== 'all' && (
                <Button size="sm" onClick={() => setLibrary({ kind: 'all' })}>
                  Clear filter
                </Button>
              )
            }
          >
            {collection
              ? 'Select items in All media and choose Add to collection.'
              : filter.favorites && 'Star items to see them here.'}
          </Empty>
        ) : (
          <div className="sm:px-6">
            <LibraryGrid
              items={items}
              {...(selecting && { selection: state, onVisible: setVisible })}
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
          controls={query.isError && <Notice tone="danger">{loadError}</Notice>}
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
    agentCount = useLibraryCount({ ...baseFilter, agents: true }),
    fav = useLibraryCount({ ...baseFilter, favorites: true });
  const [name, setName] = useState<string>();
  const dest = (id: string) => {
    set({ collection: { ...view.collection, [mode]: id } });
    close();
  };
  const selected = view.collection[mode] ?? '';
  const button = (label: string, id: string, count?: number) => (
    <button
      type="button"
      key={label + id}
      aria-current={selected === id ? 'page' : undefined}
      className="flex min-h-11 w-full items-center gap-2 rounded-md px-3 text-left hover:bg-hover aria-[current=page]:bg-selected"
      onClick={() => dest(id)}
    >
      {id === 'favorites' ? icons.star : !id || id === 'agents' ? icons.library : icons.folder}
      {label}
      <span className="ml-auto text-subtle">{count}</span>
    </button>
  );
  return (
    <nav aria-label="Library scopes">
      {button('All media', '', all.data)}
      {button('Favorites', 'favorites', fav.data)}
      {button('Agents', 'agents', agentCount.data)}
      <div className="mt-4 flex items-center justify-between px-3 text-sm text-muted">
        Collections
        <Button variant="ghost" aria-label="New collection" onClick={() => setName('')}>
          {icons.plus}
        </Button>
      </div>
      {collections.data?.map((c) => button(c.name, c.id, c.count))}
      {name !== undefined && (
        <Confirm
          title="New collection"
          action="Create collection"
          tone="primary"
          disabled={!name.trim()}
          onClose={() => setName(undefined)}
          onConfirm={async () => {
            const c = await create.mutateAsync({ action: 'create', name });
            if ('id' in c && typeof c.id === 'string') dest(c.id);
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
  ready,
  state,
  filter,
  drawerButton,
}: Omit<SelectionProps, 'items'> & { ready: boolean; drawerButton: React.ReactNode }) {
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
    download,
  } = state;
  const phone = useMediaQuery('(max-width:639px)');
  const selectButton = ready && !!total && (
    <Button
      className="peer ml-auto min-h-11"
      variant="ghost"
      disabled={busy}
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
          <strong role="status">{count + ' selected'}</strong>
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
              () => void download().catch(() => toast.error('Could not download items')),
            )}
            {act('Delete', icons.trash, () => setDialog('delete'))}
          </div>
        </div>
      ) : (
        <div className="flex items-center gap-3 max-sm:min-h-11">
          {drawerButton}
          <div className="flex min-w-0 items-baseline gap-3">
            <h1 className="min-w-0 truncate text-2xl font-semibold">{title}</h1>
            {ready && total !== undefined && (
              <span className="shrink-0 text-muted">{plural(total, 'item')}</span>
            )}
          </div>
          {phone && selectButton}
          {collection && (
            <Menu
              trigger={
                <Button className="ml-auto [.peer~&]:ml-0" aria-label="Collection options">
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
      <div className="mt-3 flex min-h-11 items-center justify-between sm:mt-4">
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
