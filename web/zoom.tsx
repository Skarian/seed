import React, { useEffect, useEffectEvent, useRef, useState } from 'react';
import { cx } from './ui.js';

// The viewer's image: pinch or double-click to zoom 1–6×, drag to pan, a pill to reset.

type Point = { x: number; y: number };
type View = Point & { scale: number };
const fitted: View = { scale: 1, x: 0, y: 0 };
const distance = (a: Point, b: Point) => Math.hypot(a.x - b.x, a.y - b.y);
const midpoint = (a: Point, b: Point) => ({ x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 });

function useZoom(onZoom: (zoomed: boolean) => void) {
  const surface = useRef<HTMLDivElement>(null);
  const image = useRef<HTMLImageElement>(null);
  const pointers = useRef(new Map<number, Point>());
  /** Set once a gesture used two fingers or panned, so the swipe below never sees it. */
  const gesture = useRef(false);
  const [view, setView] = useState(fitted);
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
  const resized = useEffectEvent(reset);
  useEffect(() => {
    const observer = new ResizeObserver(() => resized());
    if (surface.current) observer.observe(surface.current);
    return () => observer.disconnect();
  }, []);
  const point = (event: React.PointerEvent): Point => {
    const rect = event.currentTarget.getBoundingClientRect();
    return {
      x: event.clientX - rect.left - rect.width / 2,
      y: event.clientY - rect.top - rect.height / 2,
    };
  };
  const move = (event: React.PointerEvent<HTMLDivElement>) => {
    const previous = pointers.current.get(event.pointerId);
    if (!previous) return;
    const before = [...pointers.current.values()];
    const next = point(event);
    const value = current.current;
    pointers.current.set(event.pointerId, next);
    const [a, b] = before;
    const [c, d] = [...pointers.current.values()];
    if (a && b && c && d) {
      const scale = Math.max(1, Math.min(6, (value.scale * distance(c, d)) / distance(a, b) || 1));
      const start = midpoint(a, b);
      const end = midpoint(c, d);
      const ratio = scale / value.scale;
      update({
        scale,
        x: end.x - (start.x - value.x) * ratio,
        y: end.y - (start.y - value.y) * ratio,
      });
    } else if (value.scale > 1) {
      gesture.current = true;
      update({ ...value, x: value.x + next.x - previous.x, y: value.y + next.y - previous.y });
    }
  };
  const end = (event: React.PointerEvent) => {
    pointers.current.delete(event.pointerId);
    if (gesture.current || current.current.scale > 1) event.stopPropagation();
    if (!pointers.current.size) gesture.current = false;
  };
  const handlers = {
    onPointerDown: (event: React.PointerEvent<HTMLDivElement>) => {
      if (event.button !== 0 || pointers.current.size >= 2) return;
      pointers.current.set(event.pointerId, point(event));
      if (pointers.current.size === 2) gesture.current = true;
      event.currentTarget.setPointerCapture(event.pointerId);
    },
    onPointerMove: move,
    onPointerUp: end,
    onPointerCancel: end,
    onLostPointerCapture: (event: React.PointerEvent) =>
      void pointers.current.delete(event.pointerId),
    onDoubleClick: (event: React.MouseEvent<HTMLDivElement>) => {
      if (current.current.scale > 1) return reset();
      const rect = event.currentTarget.getBoundingClientRect();
      const at = {
        x: event.clientX - rect.left - rect.width / 2,
        y: event.clientY - rect.top - rect.height / 2,
      };
      update({ scale: 2.5, x: -at.x * 1.5, y: -at.y * 1.5 });
    },
  };
  return { surface, image, view, reset, handlers };
}

/** The image fitted to the stage. A failed load offers Retry. */
export function ZoomImage(props: { url: string; name: string; onZoom: (zoomed: boolean) => void }) {
  const zoom = useZoom(props.onZoom);
  const [attempt, setAttempt] = useState(0);
  const [failed, setFailed] = useState(false);
  const zoomed = zoom.view.scale > 1;
  if (failed)
    return (
      <div className="grid justify-items-center gap-3 text-white/70">
        <p role="alert">Could not load this image.</p>
        <button
          type="button"
          onClick={() => {
            setFailed(false);
            setAttempt((value) => value + 1);
          }}
          className="h-9 rounded-md bg-white/10 px-3 text-sm font-medium text-white hover:bg-white/15"
        >
          Retry
        </button>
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
          key={attempt}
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
