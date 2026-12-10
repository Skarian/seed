import React, { useRef } from 'react';

/** A text field with a resize grip: drag it, or focus it and press the up and down arrow keys.
 *  It replaces the native corner handle, which iOS does not have, with a 44 px target on touch
 *  screens. The field keeps its own height until it is resized. */
export function Resizable({ children }: { children: React.ReactNode }) {
  const root = useRef<HTMLDivElement>(null);
  const drag = useRef<{ y: number; height: number }>(undefined);
  const field = () => root.current?.querySelector('textarea');
  const measured = () => field()?.offsetHeight ?? 160;
  const resize = (value: number) => {
    const element = field();
    const height = Math.round(Math.max(96, Math.min(Math.max(240, innerHeight * 0.7), value)));
    if (element) element.style.height = `${height}px`;
  };
  const stop = () => void (drag.current = undefined);
  return (
    <div
      ref={root}
      className="relative grid [&>textarea]:resize-none [&>textarea]:pr-11 pointer-coarse:[&>textarea]:pr-14"
    >
      {children}
      <button
        type="button"
        aria-label="Resize field"
        title="Drag to resize, or use the up and down arrow keys"
        className="absolute bottom-0.5 right-0.5 grid size-8 cursor-ns-resize touch-none select-none place-items-center rounded-md text-subtle hover:bg-hover hover:text-fg focus-visible:outline-2 focus-visible:outline-accent pointer-coarse:size-11"
        onPointerDown={(event) => {
          event.preventDefault();
          drag.current = { y: event.clientY, height: measured() };
          event.currentTarget.setPointerCapture(event.pointerId);
        }}
        onPointerMove={(event) => {
          if (drag.current) resize(drag.current.height + event.clientY - drag.current.y);
        }}
        onPointerUp={stop}
        onPointerCancel={stop}
        onLostPointerCapture={stop}
        onKeyDown={(event) => {
          if (event.key !== 'ArrowUp' && event.key !== 'ArrowDown') return;
          event.preventDefault();
          resize(measured() + (event.key === 'ArrowDown' ? 24 : -24));
        }}
      >
        <svg
          viewBox="0 0 24 24"
          className="size-4"
          fill="none"
          stroke="currentColor"
          strokeWidth="1.8"
          strokeLinecap="round"
          aria-hidden="true"
        >
          <path d="m8 19 11-11m-5 11 5-5" />
        </svg>
      </button>
    </div>
  );
}
