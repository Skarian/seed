import { DayCheck, type SelectionProps } from './library-selection.js';
import { api } from './api.js';
import { flushSync } from 'react-dom';
import React, { useState, useMemo, useRef, useEffect } from 'react';
import type { LibraryAsset } from '../shared/contracts/library.js';
import { appendedTo } from './library-api.js';
import { thumbnail } from './media-files.js';
import { useLongPress } from './long-press.js';
import { CheckIcon, Spinner, cx, icons } from './ui.js';
const JumpPreviews = React.createContext<
  { ids: Set<string>; images: Record<string, string> | undefined } | undefined
>(undefined);
type GridRow = {
  top: number;
  height: number;
  title: string;
  tiles: Array<{ asset: LibraryAsset; ratio: number }>;
};

function dayLabel(date: Date, today: Date) {
  const key = date.toDateString();
  const yesterday = new Date(today);
  yesterday.setDate(today.getDate() - 1);
  const label = new Intl.DateTimeFormat(undefined, {
    weekday: 'short',
    month: 'short',
    day: 'numeric',
  });
  return key === today.toDateString()
    ? 'Today'
    : key === yesterday.toDateString()
      ? 'Yesterday'
      : label.format(date);
}
function rowAt(result: GridRow[], start: number) {
  let low = 0,
    high = result.length;
  while (low < high) {
    const mid = Math.floor((low + high) / 2);
    if ((result[mid]?.top ?? 0) < start) low = mid + 1;
    else high = mid;
  }
  return Math.max(0, low - 1);
}
export const fitRow = (width: number, gap: number, count: number, sum: number) =>
  (width - gap * (count - 1)) / sum;
function useRowLayout(width: number, compact: boolean, target: number, gap: number) {
  const [today] = useState(() => new Date());
  return useMemo(() => {
    const initial = { top: 0, day: '', resume: 0, result: Array<GridRow>() };
    let last = { items: Array<LibraryAsset>(), cache: initial };
    return (assets: LibraryAsset[]) => {
      const cache = appendedTo.get(assets)?.deref() === last.items ? last.cache : initial;
      const result = cache.result.slice();
      let { top, day, resume } = cache;
      let sum = 0,
        title = '';
      let checkpoint = cache;
      let tiles: (typeof result)[number]['tiles'] = [];
      const flush = (fill = false) => {
        if (!tiles.length) return;
        const fit = fitRow(width, gap, tiles.length, sum);
        const height = fill ? fit : Math.min(fit, target);
        checkpoint = { top, day: title ? '' : day, resume, result };
        resume += tiles.length;
        result.push({ top, height, title, tiles });
        top += height + gap + (title ? 44 : 0);
        sum = 0;
        tiles = [];
        title = '';
      };
      if (width)
        for (const asset of assets.slice(cache.resume)) {
          const date = new Date(asset.created_at);
          const key = date.toDateString();
          if (!compact && key !== day) {
            flush();
            day = key;
            title = dayLabel(date, today);
          }
          const ratio = (asset.width ?? 1) / (asset.height ?? 1);
          if (tiles.length && (tiles.length + 1) * 44 + tiles.length * gap > width) flush(true);
          tiles.push({ asset, ratio });
          sum += ratio;
          if (sum * target + gap * (tiles.length - 1) >= width) flush(true);
        }
      flush();
      last = { items: assets, cache: { ...checkpoint, result: result.slice(0, -1) } };
      return { result, top };
    };
  }, [compact, target, gap, width, today]);
}
function useJumpPreviews(rows: GridRow[]) {
  const [batch, setBatch] = useState<React.ContextType<typeof JumpPreviews>>();
  const last = useRef(0);
  const prepareJump = React.useCallback(
    (top: number, height: number) => {
      const jump = ++last.current,
        ids = new Set<string>();
      for (let i = rowAt(rows, top); i < rows.length; i++) {
        const row = rows[i];
        if (!row || row.top >= top + height) break;
        if (row.top + row.height + 44 > top)
          for (const t of row.tiles)
            if (t.asset.kind !== 'audio' && ids.size < 96) ids.add(t.asset.id);
      }
      if (!ids.size) {
        setBatch(undefined);
        return;
      }
      setBatch({ ids, images: undefined });
      void api<{ images: Record<string, string> }>('/assets/previews', ['images'], {
        body: { ids: [...ids] },
      }).then(
        (r) => {
          if (last.current === jump) flushSync(() => setBatch({ ids, images: r.images }));
        },
        () => {
          if (last.current === jump) setBatch(undefined);
        },
      );
    },
    [rows],
  );
  return { batch, prepareJump };
}
export function LibraryGrid({
  items,
  children,
  compact,
  selection,
  onVisible,
}: {
  items: LibraryAsset[];
  children: (asset: LibraryAsset) => React.ReactNode;
  compact?: boolean;
  onVisible?: (view: { ids: string[]; dates: string[] }) => void;
  selection?: SelectionProps['state'];
}) {
  const root = useRef<HTMLDivElement>(null);
  const [frame, setFrame] = useState({ width: 0, top: 0, height: 0, phone: false });
  const gap = frame.phone ? 2 : 4;
  const target = frame.phone ? 128 : compact ? 144 : 200;
  const layout = useRowLayout(frame.width, !!compact, target, gap);
  const { result, top } = useMemo(() => layout(items), [layout, items]);
  const { batch, prepareJump } = useJumpPreviews(result);
  const jumpTo = React.useEffectEvent(prepareJump);
  useEffect(() => {
    const element = root.current;
    if (!element) return undefined;
    const scroller = element.closest<HTMLElement>('.overflow-y-auto');
    const viewport = scroller ?? window;
    const measure = () => {
      const next = {
        width: element.clientWidth,
        top: (scroller?.getBoundingClientRect().top ?? 0) - element.getBoundingClientRect().top,
        height: scroller?.clientHeight ?? innerHeight,
        phone: innerWidth < 640,
      };
      setFrame((old) =>
        old.width === next.width &&
        old.top === next.top &&
        old.height === next.height &&
        old.phone === next.phone
          ? old
          : next,
      );
    };
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(element);
    if (scroller) observer.observe(scroller);
    window.addEventListener('resize', measure);
    let offset = scrollY;
    const scroll = () => {
      const current = scroller?.scrollTop ?? scrollY;
      if (Math.abs(current - offset) > (scroller?.clientHeight ?? innerHeight))
        flushSync(() => {
          jumpTo(
            (scroller?.getBoundingClientRect().top ?? 0) - element.getBoundingClientRect().top,
            scroller?.clientHeight ?? innerHeight,
          );
          measure();
        });
      else measure();
      offset = current;
    };
    viewport.addEventListener('scroll', scroll, { passive: true });
    return () => {
      observer.disconnect();
      window.removeEventListener('resize', measure);
      viewport.removeEventListener('scroll', scroll);
    };
  }, []);
  // Mount the destination first. Offscreen requests compete with the visible batch.
  const margin =
    batch && !batch.images ? 0 : Math.max(target * 2, frame.height * (frame.phone ? 2.5 : 1));
  const start = frame.top - margin;
  const first = items.length > 100 ? rowAt(result, start) : 0;
  let end = first;
  while (end < result.length && (result[end]?.top ?? 0) < frame.top + frame.height + margin) end++;
  if (items.length <= 100) end = result.length;
  const windowRows = useMemo(() => result.slice(first, end), [result, first, end]);
  useEffect(() => {
    onVisible?.({
      ids: windowRows.flatMap((row) => row.tiles.map((t) => t.asset.id)),
      dates: windowRows.flatMap((row) =>
        row.title && row.tiles[0] ? [row.tiles[0].asset.created_at] : [],
      ),
    });
  }, [windowRows, onVisible]);

  return (
    <JumpPreviews.Provider value={batch}>
      <div
        ref={root}
        data-library-count={items.length}
        className="relative"
        style={{ height: top }}
      >
        {windowRows.map((row) => {
          const date = row.tiles[0]?.asset.created_at ?? '';
          let visualLeft = 0,
            hitLeft = 0;
          return (
            <div
              key={row.tiles[0]?.asset.id}
              className="absolute inset-x-0"
              style={{ top: row.top }}
            >
              {row.title && (
                <h2 className="flex h-11 items-center px-3 text-sm font-semibold text-muted sm:px-0">
                  {row.title}
                  {selection && <DayCheck state={selection} label={row.title} date={date} />}
                </h2>
              )}
              <div className="flex" style={{ gap, height: row.height }}>
                {row.tiles.map(({ asset, ratio }, index) => {
                  const visual = row.height * ratio,
                    remaining = row.tiles.length - index - 1;
                  const hit = Math.max(
                    44,
                    Math.min(
                      frame.width - hitLeft - remaining * (44 + gap),
                      visualLeft + visual - hitLeft,
                    ),
                  );
                  const offset = hitLeft - visualLeft;
                  hitLeft += hit + gap;
                  visualLeft += visual + gap;
                  const style = {
                    width: visual,
                    '--media-w': visual + 'px',
                    '--hit-w': hit + 'px',
                    '--hit-x': offset + 'px',
                  };
                  return (
                    <div key={asset.id} className="min-w-0 [&>*]:size-full" style={style}>
                      {children(asset)}
                    </div>
                  );
                })}
              </div>
            </div>
          );
        })}
      </div>
    </JumpPreviews.Provider>
  );
}
function thumbnailSource(
  id: string,
  batch: React.ContextType<typeof JumpPreviews>,
  ready: boolean,
) {
  if (!ready && batch?.ids.has(id) && !batch.images) return undefined;
  return batch?.images?.[id] ?? thumbnail(id);
}
/** One Library tile: the media itself, with its loading and failure states. */
export function Tile(props: {
  asset: LibraryAsset;
  label: string;
  onClick: (event: React.MouseEvent) => void;
  onHold?: () => void;
  pressed?: boolean;
  disabled?: boolean;
  children?: React.ReactNode;
}) {
  const { asset } = props;
  const batch = React.useContext(JumpPreviews);

  const press = useLongPress(480, () => props.onHold?.());
  const [state, setState] = useState<'loading' | 'ready' | 'retry' | 'error'>(
    asset.kind === 'audio' ? 'ready' : 'loading',
  );
  const [attempt, setAttempt] = useState(0);
  const source = attempt
    ? thumbnail(asset.id)
    : thumbnailSource(asset.id, batch, state === 'ready');
  const failed = () => setState(attempt < 2 ? 'retry' : 'error');
  useEffect(() => {
    if (state !== 'retry') return undefined;
    const retry = () => {
      setAttempt(attempt + 1);
      setState('loading');
    };
    const timer = setTimeout(retry, 250 * 3 ** attempt);
    return () => clearTimeout(timer);
  }, [state, attempt]);
  return (
    <div
      style={{ backgroundColor: asset.dominant_color }}
      className={cx(
        'group relative bg-sunken',
        props.pressed &&
          'after:pointer-events-none after:absolute after:inset-0 after:border-[3px] after:border-accent-ink after:bg-accent-ink/10',
      )}
    >
      <button
        type="button"
        aria-label={state === 'error' ? `Retry loading ${props.label}` : props.label}
        aria-pressed={props.pressed}
        disabled={props.disabled}
        className="absolute inset-y-0 left-0 block size-full disabled:opacity-35 pointer-coarse:left-[var(--hit-x)] pointer-coarse:w-[var(--hit-w)]"
        {...press.handlers}
        onPointerDown={(event) => {
          press.reset();
          if (props.onHold && event.pointerType !== 'mouse')
            press.start(event.clientX, event.clientY);
        }}
        onClick={(event) => {
          if (state !== 'error') props.onClick(event);
          else {
            setState('loading');
            setAttempt(0);
          }
        }}
      >
        <span className="pointer-events-none absolute inset-y-0 left-0 block w-full overflow-hidden pointer-coarse:left-[calc(0px-var(--hit-x))] pointer-coarse:w-[var(--media-w)]">
          {asset.kind !== 'audio' ? (
            <img
              key={attempt}
              data-kind={asset.kind}
              onError={failed}
              {...{ elementtiming: 'library-thumbnail' }}
              data-decoded={state === 'ready'}
              src={source}
              alt=""
              decoding="async"
              onLoad={(event) => {
                const img = event.currentTarget;
                const src = img.src;
                const ready = () => setState('ready');
                void img.decode().then(ready, () => {
                  if (img.isConnected && img.src === src) failed();
                });
              }}
              className="size-full object-cover"
            />
          ) : (
            <span className="grid size-full place-items-center bg-panel text-subtle">
              <span className="scale-150">{icons.audio}</span>
            </span>
          )}
          {(state === 'loading' || state === 'retry') && !asset.dominant_color && (
            <span className="absolute inset-0 grid place-items-center text-subtle">
              <Spinner label={`Loading ${asset.kind}…`} />
            </span>
          )}
          {state === 'error' && (
            <span className="absolute inset-0 grid place-items-center bg-sunken p-3 text-center text-sm text-danger">
              Media unavailable. Click to retry.
            </span>
          )}
          {(asset.kind === 'video' || asset.duration !== undefined) && (
            <span className="absolute bottom-1.5 right-1.5 flex items-center gap-1 rounded bg-black/60 px-1 text-xs font-medium text-white [&_svg]:size-3">
              {asset.kind === 'video' && icons.play}
              {asset.duration !== undefined &&
                Math.floor(asset.duration / 60) +
                  ':' +
                  String(Math.floor(asset.duration % 60)).padStart(2, '0')}
            </span>
          )}
          {props.pressed !== undefined && (
            <span
              className={cx(
                'absolute left-1.5 top-1.5 grid size-6 place-items-center rounded-full border-2 border-white text-white shadow',
                props.pressed && 'border-accent bg-accent',
                props.onHold && 'pointer-fine:hidden',
              )}
            >
              {props.pressed && <CheckIcon />}
            </span>
          )}
        </span>
      </button>
      {props.children}
    </div>
  );
}
