import React, { useEffect, useRef, useState } from 'react';
import type { LibraryAsset } from '../shared/contracts/library.js';
import { useLibrary, type LibraryFilter, type LibraryKind } from './library-api.js';
import { content, thumbnail } from './media-files.js';
import { DeleteAsset, AssetCollections, CollectionManager, Filters } from './collections.js';
import { FavoriteButton } from './organize.js';

import { MediaPreview } from './preview.js';
import { useMode, useStore } from './store.js';
import { Button, Empty, ErrorText, Loading, Notice, Spinner, cx, icons } from './ui.js';

type Library = ReturnType<typeof useLibrary>;
const kinds: Array<[LibraryKind, string]> = [
  ['all', 'All media'],
  ['image', 'Images'],
  ['video', 'Videos'],
  ['audio', 'Audio'],
];
export function LibraryGrid({
  items,
  children,
  compact,
}: {
  items: LibraryAsset[];
  children: (asset: LibraryAsset) => React.ReactNode;
  compact?: boolean;
}) {
  const root = useRef<HTMLDivElement>(null);
  const [windowRows, setWindowRows] = useState({ row: 0, rows: 50, columns: 1, pitch: 0 });
  const large = items.length > 100;
  useEffect(() => {
    const element = root.current;
    if (!element) return undefined;
    const scroller = element.closest<HTMLElement>('.overflow-y-auto');
    const viewport = scroller ?? window;
    const measure = () => {
      const tile = element.firstElementChild?.getBoundingClientRect();
      if (!tile?.width) return;
      const gap = parseFloat(getComputedStyle(element).columnGap);
      const pitch = tile.width + gap;
      const columns = Math.round((element.clientWidth + gap) / pitch);
      const row = Math.max(
        0,
        Math.floor(
          ((scroller?.getBoundingClientRect().top ?? 0) - element.getBoundingClientRect().top) /
            pitch,
        ) - 2,
      );
      const rows = Math.ceil((scroller?.clientHeight ?? innerHeight) / pitch) + 5;
      setWindowRows((old) =>
        old.row === row && old.rows === rows && old.columns === columns && old.pitch === pitch
          ? old
          : { row, rows, columns, pitch },
      );
    };
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(element);
    if (scroller) observer.observe(scroller);
    window.addEventListener('resize', measure);
    if (large) viewport.addEventListener('scroll', measure, { passive: true });
    return () => {
      observer.disconnect();
      window.removeEventListener('resize', measure);
      viewport.removeEventListener('scroll', measure);
    };
  }, [large]);
  const { row, rows, columns, pitch } = windowRows;
  const totalRows = Math.ceil(items.length / columns);
  const firstRow = large ? Math.min(row, Math.max(0, totalRows - rows)) : 0;
  const lastRow = large ? Math.min(totalRows, firstRow + rows) : totalRows;
  return (
    <div
      ref={root}
      className={cx(
        'grid grid-cols-[repeat(auto-fill,minmax(150px,1fr))] gap-1.5',
        compact
          ? 'sm:grid-cols-[repeat(auto-fill,minmax(140px,1fr))]'
          : 'sm:grid-cols-[repeat(auto-fill,minmax(190px,1fr))]',
      )}
      style={{ paddingTop: firstRow * pitch, paddingBottom: (totalRows - lastRow) * pitch }}
    >
      {items.slice(firstRow * columns, lastRow * columns).map(children)}
    </div>
  );
}
const overlay =
  'grid size-8 place-items-center rounded-full bg-black/45 text-white backdrop-blur-sm transition hover:bg-black/70 disabled:opacity-40';

/** One square tile: the media itself, with its loading and failure states. */
export function Tile(props: {
  asset: LibraryAsset;
  label: string;
  onClick: () => void;
  pressed?: boolean;
  disabled?: boolean;
  children?: React.ReactNode;
}) {
  const { asset } = props;
  const [state, setState] = useState<'loading' | 'ready' | 'error'>('loading');
  const [attempt, setAttempt] = useState(0);
  const media = { key: attempt, src: content(asset.id), onError: () => setState('error') };
  const ready = () => setState('ready');
  return (
    <div
      className={cx(
        'group relative aspect-square overflow-hidden rounded-md bg-sunken',
        props.pressed && 'ring-[3px] ring-accent ring-offset-2 ring-offset-canvas',
      )}
    >
      <button
        type="button"
        aria-label={state === 'error' ? `Retry loading ${props.label}` : props.label}
        aria-pressed={props.pressed}
        disabled={props.disabled}
        className="block size-full disabled:opacity-35"
        onClick={() => {
          if (state !== 'error') props.onClick();
          else {
            setState('loading');
            setAttempt((value) => value + 1);
          }
        }}
      >
        {asset.kind === 'image' ? (
          <img
            {...media}
            src={thumbnail(asset.id)}
            alt=""
            loading="lazy"
            decoding="async"
            onLoad={ready}
            className="size-full object-cover"
          />
        ) : asset.kind === 'video' ? (
          <video
            {...media}
            src={`${media.src}#t=0.1`}
            muted
            playsInline
            preload="metadata"
            onLoadedData={ready}
            className="size-full object-cover"
          />
        ) : (
          <span className="grid size-full place-items-center bg-panel text-subtle">
            <audio {...media} preload="metadata" onLoadedMetadata={ready} />
            <span className="scale-150">{icons.audio}</span>
          </span>
        )}
        {state === 'loading' && (
          <span className="absolute inset-0 grid place-items-center text-subtle">
            <Spinner label={`Loading ${asset.kind}…`} />
          </span>
        )}
        {state === 'error' && (
          <span className="absolute inset-0 grid place-items-center bg-sunken p-3 text-center text-sm text-muted">
            Media unavailable. Click to retry.
          </span>
        )}
        {asset.kind === 'video' && state === 'ready' && (
          <span className="absolute bottom-1.5 left-1.5 grid size-6 place-items-center rounded-full bg-black/50 text-white [&_svg]:size-3">
            {icons.play}
          </span>
        )}
        {props.pressed && (
          <span className="absolute right-1.5 top-1.5 grid size-6 place-items-center rounded-full bg-accent text-on-accent">
            ✓
          </span>
        )}
      </button>
      {props.children}
    </div>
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

function emptyText(filter: LibraryFilter) {
  if (filter.favorites)
    return filter.collection
      ? 'No favorites in this collection.'
      : 'No favorites yet. Use the star on a file to save it here.';
  return filter.collection
    ? 'This collection has no matching files. Add files using the collection button on a file or in its preview.'
    : 'No saved files yet.';
}

/** Browses the visible list by identity: polling never changes the file on screen, a file
 *  that leaves the list hands over to its neighbour, and stepping past the end loads more. */
function useBrowse(items: LibraryAsset[], query: Library, scope: string) {
  const [selected, setSelected] = useState<{ id: string; index: number; scope: string } | null>(
    null,
  );
  const live = selected?.scope === scope ? selected : null;
  const found = live ? items.findIndex((item) => item.id === live.id) : -1;
  const index = found >= 0 ? found : Math.min(live?.index ?? 0, items.length - 1);
  const asset = live ? items[index] : undefined;
  // Adopt the neighbour, or close, while rendering: the next poll then follows the new file.
  if (selected && !asset) setSelected(null);
  else if (asset && selected && (asset.id !== selected.id || index !== selected.index))
    setSelected({ id: asset.id, index, scope });
  const go = async (next: number) => {
    const item =
      items[next] ??
      (next === items.length ? (await query.fetchNextPage()).data?.[next] : undefined);
    if (item) setSelected({ id: item.id, index: next, scope });
  };
  return {
    asset,
    index,
    open: (item: LibraryAsset) => setSelected({ id: item.id, index: items.indexOf(item), scope }),
    go,
    close: () => setSelected(null),
  };
}

export function Library() {
  const mode = useMode();
  const view = useStore((state) => state.library);
  const setLibrary = useStore((state) => state.setLibrary);
  const filter: LibraryFilter = {
    kind: view.kind,
    favorites: view.favorites,
    collection: view.collection[mode] ?? '',
  };
  const query = useLibrary(filter);
  const items = query.data ?? [];
  const browse = useBrowse(items, query, JSON.stringify([mode, filter]));

  const [deleting, setDeleting] = useState<LibraryAsset>();
  const [organizing, setOrganizing] = useState<string>();
  const [managing, setManaging] = useState(false);
  const change = (patch: Partial<LibraryFilter>) => {
    const { collection, ...rest } = patch;
    const current = useStore.getState().library;
    setLibrary(
      collection === undefined
        ? rest
        : { ...rest, collection: { ...current.collection, [mode]: collection } },
    );
  };
  const { asset } = browse;
  return (
    <div className="mx-auto w-full max-w-[1600px] px-4 pb-16 pt-4 sm:px-8 wide:pt-10">
      <header className="mb-5 wide:mb-7">
        <div className="max-wide:sr-only">
          <h1 className="text-2xl font-semibold tracking-[-0.025em]">Library</h1>
          <p className="mt-1 text-muted">Everything you have made, newest first.</p>
        </div>
        <div className="flex flex-wrap items-center justify-between gap-3 wide:mt-6">
          <div
            role="group"
            aria-label="Media type"
            className="inline-flex rounded-md border border-line bg-surface p-0.5"
          >
            {kinds.map(([kind, label]) => (
              <button
                key={kind}
                type="button"
                aria-pressed={view.kind === kind}
                onClick={() => setLibrary({ kind })}
                className="h-7 rounded-[6px] px-3 text-sm font-medium text-muted transition-colors hover:text-fg aria-pressed:bg-selected aria-pressed:text-fg"
              >
                {label}
              </button>
            ))}
          </div>
          <Filters favorites={filter.favorites} collection={filter.collection} onChange={change}>
            <Button
              variant="ghost"
              aria-label="Manage collections"
              onClick={() => setManaging(true)}
            >
              {icons.collect} <span className="max-sm:hidden">Manage</span>
            </Button>
          </Filters>
        </div>
      </header>
      {query.isError && !query.isFetchNextPageError && (
        <Notice className="mb-4">Could not load Library. Retrying…</Notice>
      )}
      {!query.data ? (
        <Loading className="justify-center py-20">Loading Library…</Loading>
      ) : !items.length ? (
        <Empty icon={icons.library} title={emptyText(filter)} />
      ) : (
        <LibraryGrid items={items}>
          {(item) => (
            <Tile key={item.id} asset={item} label={item.name} onClick={() => browse.open(item)}>
              <FavoriteButton
                id={item.id}
                name={item.name}
                saved={item.favorite}
                className={cx(
                  overlay,
                  'absolute left-1.5 top-1.5 opacity-0 group-focus-within:opacity-100 group-hover:opacity-100 aria-pressed:opacity-100 pointer-coarse:opacity-100',
                )}
              />
              <div className="absolute right-1.5 top-1.5 flex gap-1 opacity-0 transition-opacity group-focus-within:opacity-100 group-hover:opacity-100 pointer-coarse:opacity-100">
                <button
                  type="button"
                  aria-label={`Add ${item.name} to collection`}
                  title="Add to collection"
                  className={overlay}
                  onClick={() => setOrganizing(item.id)}
                >
                  {icons.collect}
                </button>
                <button
                  type="button"
                  aria-label={`Delete ${item.name}`}
                  title="Delete"
                  className={overlay}
                  onClick={() => setDeleting(item)}
                >
                  {icons.trash}
                </button>
              </div>
            </Tile>
          )}
        </LibraryGrid>
      )}
      <LoadMore query={query} />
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
      {deleting && <DeleteAsset asset={deleting} onClose={() => setDeleting(undefined)} />}
      {organizing && <AssetCollections id={organizing} onClose={() => setOrganizing(undefined)} />}
      {managing && <CollectionManager onClose={() => setManaging(false)} />}
    </div>
  );
}
