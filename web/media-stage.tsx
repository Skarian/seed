import React, { useEffect, useEffectEvent, useRef, useState } from 'react';
import { ApiError } from './api.js';
import type { useAsset } from './library-api.js';
import { Pill, type PreviewMedia } from './viewer.js';
import { cx, Spinner, icons } from './ui.js';

type Point = { x: number; y: number };
type View = Point & { scale: number };
const fitted: View = { scale: 1, x: 0, y: 0 };
const distance = (a: Point, b: Point) => Math.hypot(a.x - b.x, a.y - b.y);
const midpoint = (a: Point, b: Point) => ({ x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 });

/** Click to toggle fit and 2x, wheel or pinch to zoom at the pointer, and drag to pan. Touch also supports double-tap. */
function useZoom(onZoom: (zoomed: boolean) => void, failed: boolean) {
  const surface = useRef<HTMLDivElement>(null);
  const image = useRef<HTMLImageElement>(null);
  const pointers = useRef(new Map<number, Point>());
  /** Set once a gesture used two fingers or panned, so the swipe below never sees it. */
  const gesture = useRef(false);
  const [view, setView] = useState(fitted);
  const touch = useRef(false);
  const mouseDown = useRef<Point>(undefined);
  const current = useRef(fitted);
  const show = (next: View) => {
    if (next.scale > 1 !== current.current.scale > 1) onZoom(next.scale > 1);
    current.current = next;
    setView(next);
  };
  /** Keeps the scaled image covering the surface while panning. */
  const update = (next: View) => {
    const box = surface.current;
    const img = image.current;
    if (!box || !img?.naturalWidth) return;
    const fit = Math.min(box.clientWidth / img.naturalWidth, box.clientHeight / img.naturalHeight);
    const limitX = Math.max(0, (img.naturalWidth * fit * next.scale - box.clientWidth) / 2);
    const limitY = Math.max(0, (img.naturalHeight * fit * next.scale - box.clientHeight) / 2);
    show({
      scale: next.scale,
      x: Math.max(-limitX, Math.min(limitX, next.x)),
      y: Math.max(-limitY, Math.min(limitY, next.y)),
    });
  };
  const reset = () => {
    pointers.current.clear();
    show(fitted);
  };
  const anchor = (start: Point, end: Point, requested: number) => {
    const value = current.current;
    const scale = Math.max(1, Math.min(6, requested));
    const ratio = scale / value.scale;
    update({
      scale,
      x: end.x - (start.x - value.x) * ratio,
      y: end.y - (start.y - value.y) * ratio,
    });
  };
  const point = (event: MouseEvent | React.MouseEvent): Point => {
    const rect = surface.current?.getBoundingClientRect();
    return {
      x: event.clientX - (rect ? rect.left + rect.width / 2 : 0),
      y: event.clientY - (rect ? rect.top + rect.height / 2 : 0),
    };
  };
  const wheel = useEffectEvent((event: WheelEvent) => {
    event.preventDefault();
    const unit =
      event.deltaMode === 1 ? 16 : event.deltaMode === 2 ? (surface.current?.clientHeight ?? 1) : 1;
    const at = point(event);
    anchor(at, at, current.current.scale * Math.exp(-event.deltaY * unit * 0.008));
  });
  const resized = useEffectEvent(reset);
  useEffect(() => {
    const box = surface.current;
    if (failed || !box) return undefined;
    const observer = new ResizeObserver(() => resized());
    const handleWheel = (event: WheelEvent) => wheel(event);
    observer.observe(box);
    box.addEventListener('wheel', handleWheel, { passive: false });
    return () => {
      observer.disconnect();
      box.removeEventListener('wheel', handleWheel);
    };
  }, [failed]);
  const move = (event: React.PointerEvent<HTMLDivElement>) => {
    const previous = pointers.current.get(event.pointerId);
    if (!previous) return;
    const before = [...pointers.current.values()];
    const next = point(event);
    if (mouseDown.current) {
      if (distance(mouseDown.current, next) <= 4) return;
      mouseDown.current = undefined;
    }
    const value = current.current;
    pointers.current.set(event.pointerId, next);
    const [a, b] = before;
    const [c, d] = [...pointers.current.values()];
    if (a && b && c && d) {
      anchor(
        midpoint(a, b),
        midpoint(c, d),
        (value.scale * distance(c, d)) / (distance(a, b) || 1),
      );
    } else if (value.scale > 1) {
      gesture.current = true;
      update({ ...value, x: value.x + next.x - previous.x, y: value.y + next.y - previous.y });
    }
  };
  const end = (event: React.PointerEvent) => {
    if (
      event.type === 'pointerup' &&
      event.pointerType === 'mouse' &&
      mouseDown.current &&
      distance(mouseDown.current, point(event)) <= 4
    ) {
      const at = point(event);
      anchor(at, at, current.current.scale > 1 ? 1 : 2);
    }
    mouseDown.current = undefined;
    pointers.current.delete(event.pointerId);
    if (gesture.current || current.current.scale > 1) event.stopPropagation();
    if (!pointers.current.size) gesture.current = false;
  };
  const handlers = {
    onPointerDown: (event: React.PointerEvent<HTMLDivElement>) => {
      if (event.button !== 0 || pointers.current.size >= 2) return;
      touch.current = event.pointerType === 'touch';
      mouseDown.current = event.pointerType === 'mouse' ? point(event) : undefined;
      pointers.current.set(event.pointerId, point(event));
      if (pointers.current.size === 2) gesture.current = true;
      event.currentTarget.setPointerCapture(event.pointerId);
    },
    onDoubleClick: (event: React.MouseEvent) => {
      if (!touch.current) return;
      const at = point(event);
      anchor(at, at, current.current.scale > 1 ? 1 : 2.5);
    },
    onPointerMove: move,
    onPointerUp: end,
    onPointerCancel: end,
    onLostPointerCapture: (event: React.PointerEvent) =>
      void pointers.current.delete(event.pointerId),
  };
  return { surface, image, view, reset, handlers };
}

/** The image fitted to the stage. A failed load offers Retry. */
function ZoomImage(props: { url: string; name: string; onZoom: (zoomed: boolean) => void }) {
  const [failed, setFailed] = useState(false);
  const zoom = useZoom(props.onZoom, failed);
  const zoomed = zoom.view.scale > 1;
  if (failed)
    return (
      <div className="grid justify-items-center gap-3 text-white/70">
        <p role="alert" className="text-danger">
          Could not load this image.
        </p>
        <Pill onClick={() => setFailed(false)}>Retry</Pill>
      </div>
    );
  return (
    <div className="relative size-full">
      <div
        ref={zoom.surface}
        {...zoom.handlers}
        className={cx(
          'size-full touch-none select-none overflow-hidden',
          zoomed ? 'cursor-grab active:cursor-grabbing' : 'cursor-zoom-in',
        )}
      >
        <img
          ref={zoom.image}
          src={props.url}
          alt={props.name}
          draggable={false}
          onError={() => setFailed(true)}
          style={{
            transform: `translate(${zoom.view.x}px, ${zoom.view.y}px) scale(${zoom.view.scale})`,
          }}
          className="pointer-events-none block size-full object-contain"
        />
      </div>
      {zoomed && (
        <button
          type="button"
          aria-label="Reset zoom"
          onClick={zoom.reset}
          className="absolute bottom-3 left-1/2 h-9 -translate-x-1/2 rounded-full bg-black/60 px-3.5 text-sm font-medium tabular-nums text-white backdrop-blur-sm hover:bg-black/75"
        >
          Reset zoom · {Math.round(zoom.view.scale * 100)}%
        </button>
      )}
    </div>
  );
}

/** A deliberate one-finger horizontal swipe. Screen edges stay free for the system Back
 *  gesture and the bottom of a video for its scrubber; the click ending a swipe is dropped. */
export function useSwipe(onSwipe?: (by: -1 | 1) => void) {
  const start = useRef<{ id: number; x: number; y: number }>(undefined);
  const swiped = useRef(false);
  const begin = (event: React.PointerEvent) => {
    const target = event.target instanceof Element ? event.target : null;
    const { clientX: x, clientY: y, pointerType, isPrimary } = event;
    if (!onSwipe || !target || pointerType !== 'touch' || !isPrimary) return;
    if (x < 24 || x > innerWidth - 24 || target.closest('button,a,input,select,audio')) return;
    const video = target.closest('video');
    if (!video || y < video.getBoundingClientRect().bottom - 64)
      start.current = { id: event.pointerId, x, y };
  };
  return {
    onPointerDown: (event: React.PointerEvent) => {
      swiped.current = false;
      start.current = undefined;
      begin(event);
    },
    onPointerMove: (event: React.PointerEvent) => {
      const from = start.current;
      const dy = Math.abs(event.clientY - (from?.y ?? 0));
      if (from && dy > 48 && dy > Math.abs(event.clientX - from.x)) start.current = undefined;
    },
    onPointerUp: (event: React.PointerEvent) => {
      const from = start.current;
      start.current = undefined;
      const dx = event.clientX - (from?.x ?? event.clientX);
      if (from?.id !== event.pointerId || Math.abs(dx) < 64) return;
      if (Math.abs(dx) <= 1.5 * Math.abs(event.clientY - from.y)) return;
      swiped.current = true;
      onSwipe?.(dx < 0 ? 1 : -1);
    },
    onPointerCancel: () => void (start.current = undefined),
    onClickCapture: (event: React.MouseEvent) => {
      if (!swiped.current) return;
      swiped.current = false;
      event.stopPropagation();
    },
  };
}

type StageProps = {
  media?: PreviewMedia;
  error?: React.ReactNode;
  asset?: ReturnType<typeof useAsset>;
  noun?: string;
  onZoom: (zoomed: boolean) => void;
  video: React.RefCallback<HTMLVideoElement>;
  onPlay: () => void;
};
/** The file itself, or why it is not here yet. */
export function Stage({ media, error, asset, noun = 'file', ...props }: StageProps) {
  if (!media) {
    const gone = asset?.error instanceof ApiError && asset.error.status === 404;
    const message =
      error ??
      (asset?.error
        ? gone
          ? `This ${noun} is no longer available.`
          : `Could not load this ${noun}. Please try again.`
        : undefined);
    return (
      <div className="grid justify-items-center gap-3 text-white/70">
        {message ? (
          <p role="alert" className={asset?.error && !gone ? 'text-danger' : undefined}>
            {message}
          </p>
        ) : (
          <Spinner label="Loading preview…" />
        )}
        {asset?.error && !gone && <Pill onClick={() => void asset.refetch()}>Retry</Pill>}
      </div>
    );
  }
  if (media.kind === 'image')
    return <ZoomImage key={media.url} url={media.url} name={media.name} onZoom={props.onZoom} />;
  if (media.kind === 'audio')
    return (
      <div className="grid w-full max-w-md justify-items-center gap-6 text-white/60">
        <span className="scale-[2.5]">{icons.audio}</span>
        <audio key={media.url} src={media.url} controls preload="metadata" className="w-full" />
      </div>
    );
  return (
    <video
      key={media.url}
      ref={props.video}
      src={media.url}
      controls
      playsInline
      preload="metadata"
      className="max-h-full max-w-full"
      onPlay={props.onPlay}
    />
  );
}
