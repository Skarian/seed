import { Vector2 } from 'three';
export function gestures(
  el: HTMLCanvasElement,
  zoom: HTMLInputElement,
  drag: (dx: number, dy: number) => void,
  tap?: (y: number) => void,
) {
  const pointers = new Map<number, Vector2>();
  const origin = new Vector2();
  let moved = false;
  el.onpointerdown = (e) => {
    if (pointers.size >= 2) return;
    el.setPointerCapture(e.pointerId);
    origin.set(e.clientX, e.clientY);
    moved = pointers.size > 0;
    pointers.set(e.pointerId, origin.clone());
  };
  el.onpointermove = (e) => {
    const point = pointers.get(e.pointerId);
    if (!point) return;
    const other = Array.from(pointers.values()).find((p) => p !== point);
    const next = new Vector2(e.clientX, e.clientY);
    if (next.distanceTo(origin) > 5) moved = true;
    if (other) zoom.valueAsNumber *= next.distanceTo(other) / Math.max(1, point.distanceTo(other));
    else if (moved) drag(next.x - point.x, next.y - point.y);
    point.copy(next);
    zoom.dispatchEvent(new Event('input'));
  };
  el.onpointerup = (e) => {
    if (!moved && pointers.has(e.pointerId))
      tap?.((e.clientY - el.getBoundingClientRect().top) / el.clientHeight);
  };
  el.onlostpointercapture = el.onpointercancel = (e) => pointers.delete(e.pointerId);
  el.onwheel = (e) => {
    e.preventDefault();
    zoom.valueAsNumber *= Math.exp(-e.deltaY * 0.001);
    zoom.dispatchEvent(new Event('input'));
  };
}
