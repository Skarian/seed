import { useEffect, useRef } from 'react';

/** A press held for `delay` ms. `held` stays true until the next press so the click is skipped. */
export function useLongPress(delay: number, onLongPress: (x: number, y: number) => void) {
  const timer = useRef<ReturnType<typeof setTimeout>>(undefined);
  const origin = useRef({ x: 0, y: 0 });
  const held = useRef(false);
  const cancel = () => {
    clearTimeout(timer.current);
    timer.current = undefined;
  };
  useEffect(() => () => clearTimeout(timer.current), []);
  const start = (x: number, y: number) => {
    cancel();
    held.current = false;
    origin.current = { x, y };
    timer.current = setTimeout(() => {
      timer.current = undefined;
      held.current = true;
      onLongPress(x, y);
    }, delay);
  };
  const handlers = {
    onPointerMove: (event: React.PointerEvent) => {
      const moved = Math.hypot(event.clientX - origin.current.x, event.clientY - origin.current.y);
      if (moved > 10) cancel();
    },
    onPointerUp: cancel,
    onPointerCancel: cancel,
    onPointerLeave: cancel,
    onBlur: cancel,
    onClickCapture: (event: React.MouseEvent) => {
      if (!held.current) return;
      event.preventDefault();
      event.stopPropagation();
    },
  };
  const reset = () => {
    held.current = false;
  };
  return { start, cancel, reset, held, handlers };
}
