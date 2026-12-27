import type { Pose, App, View } from './types.ts';
import { Plane, Quaternion, Raycaster, Vector2, Vector3 } from 'three';
import { handles, $ } from './panel.ts';
import { dragJoint } from './poses.ts';
import { jointLabel } from './character/posing.ts';

const raycaster = new Raycaster();
const ndc = new Vector2();
export function ray(event: PointerEvent, stage: View) {
  const box = stage.canvas.getBoundingClientRect();
  ndc.set(
    ((event.clientX - box.left) * 2) / box.width - 1,
    1 - ((event.clientY - box.top) * 2) / box.height,
  );
  raycaster.setFromCamera(ndc, stage.camera);
  return raycaster;
}

export function markers(stage: View, app: App) {
  const layer = $('#markers');
  const elements = new Map<string, HTMLButtonElement>();
  for (const [key, name] of handles) {
    const el = document.createElement('button');
    el.type = 'button';
    el.className = 'marker';
    el.dataset.joint = key;
    el.title = name;
    el.setAttribute('aria-label', name);
    el.addEventListener('click', (event) => {
      if (event.detail === 0) app.select(key);
    });
    layer.append(el);
    elements.set(key, el);
  }
  let drag: {
    key: string;
    plane: Plane;
    offset: Vector3;
    pose: Pose;
    id: number;
    x: number;
    y: number;
    changed: boolean;
  } | null = null;
  function start(event: PointerEvent) {
    if (event.button !== 0 || !event.isPrimary || drag) return;
    const { state, rig } = app;
    if (state.mode !== 'Pose' || app.live()) return;
    const target = event.target;
    if (!(target instanceof HTMLElement) || !state.handles) return;
    let key: string | undefined;
    if (target === stage.canvas) {
      const [hit] = ray(event, stage).intersectObject(stage.figure);
      if (!hit) return;
      key = handles
        .map(([name]) => ({ name, d: rig.position(name).distanceToSquared(hit.point) }))
        .sort((a, b) => a.d - b.d)[0].name;
    } else {
      let nearest = Infinity;
      for (const [name, el] of elements) {
        if (el.hidden) continue;
        const box = el.getBoundingClientRect();
        const gap = Math.hypot(
          box.left + box.width / 2 - event.clientX,
          box.top + box.height / 2 - event.clientY,
        );
        if (gap < nearest) {
          nearest = gap;
          key = name;
        }
      }
    }
    if (!key) return;
    event.stopImmediatePropagation();
    target.setPointerCapture(event.pointerId);
    app.select(key);
    if (state.pins[key]) {
      app.message('Unpin ' + jointLabel(key).toLowerCase() + ' to move it');
      return;
    }
    const center = rig.position(key);
    const plane = new Plane().setFromNormalAndCoplanarPoint(
      stage.camera.getWorldDirection(new Vector3()),
      center,
    );
    const hit = ray(event, stage).ray.intersectPlane(plane, new Vector3());
    if (!hit) return;
    drag = {
      key,
      plane,
      offset: center.sub(hit),
      pose: state.pose,
      id: event.pointerId,
      x: event.clientX,
      y: event.clientY,
      changed: false,
    };
    stage.controls.enabled = false;
  }
  function move(event: PointerEvent) {
    if (!drag || drag.id !== event.pointerId) return;
    const hit = ray(event, stage).ray.intersectPlane(drag.plane, new Vector3());
    if (!hit) return;
    if (!drag.changed && Math.hypot(event.clientX - drag.x, event.clientY - drag.y) < 3) return;
    if (!drag.changed) app.remember();
    drag.changed = true;
    const { state, rig } = app;
    state.edited = true;
    state.pose = dragJoint(
      rig,
      drag.pose,
      drag.key,
      hit.add(drag.offset),
      state.pins,
      state.assist,
      state.contact,
      state.limits,
    );
    app.preview();
  }
  function end(event: PointerEvent) {
    if (!drag || drag.id !== event.pointerId) return;
    const { changed } = drag;
    drag = null;
    stage.controls.enabled = !app.state.lock;
    if (changed) app.refresh();
  }
  const frame = $('#frame');
  frame.addEventListener('pointerdown', start, true);
  frame.addEventListener('pointermove', move, true);
  frame.addEventListener('lostpointercapture', end, true);
  frame.addEventListener('pointercancel', end, true);
  frame.addEventListener('pointerup', end, true);

  return () => {
    const { state, rig } = app;
    layer.hidden = !state.handles || state.mode !== 'Pose' || app.live();
    if (layer.hidden) return;
    const w = stage.canvas.clientWidth,
      h = stage.canvas.clientHeight;
    for (const [key, el] of elements) {
      const projected = rig.position(key);
      if (key === 'head')
        projected.add(
          new Vector3(
            0,
            (0.084 * state.shape.headSize * state.shape.height) / 170,
            0,
          ).applyQuaternion(rig.nodes.head.getWorldQuaternion(new Quaternion())),
        );
      projected.project(stage.camera);
      el.style.left = ((projected.x + 1) * w) / 2 + 'px';
      el.style.top = ((1 - projected.y) * h) / 2 + 'px';
      el.hidden = projected.z > 1 || projected.z < -1;
      el.classList.toggle('pinned', Boolean(state.pins[key]));
      el.setAttribute('aria-pressed', String(key === state.joint));
      el.style.zIndex = key === state.joint ? '100' : String(Math.round((1 - projected.z) * 1000));
    }
  };
}
