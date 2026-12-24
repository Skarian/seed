import { trial } from './correctives.ts';
import { comparison } from './comparison.ts';
import type { Asset, App, View, Study } from './types.ts';
import { mirrorPose, handPose, setFingerCurl, groundPose } from './character/posing.ts';
import { fitForm, thumbnails, castAction, prepare, preset, reshape, drawCast } from './cast.ts';
import { Stage, sets } from './scene.ts';
import { panel, tune, $, setup, defaults, filter } from './panel.ts';
import { library } from './library.ts';
import { freeArms, pinsFor, dragJoint } from './poses.ts';
import { fitPins as constrain } from './contacts.ts';
import * as study from './study.ts';
import { markers } from './gestures.ts';
import { player } from './play.ts';
import { knead } from './build.ts';
const example = new URLSearchParams(location.search).get('study');
trial.compare = example === 'pilot' || new URLSearchParams(globalThis.location.search).has('pilot');
trial.joints = trial.contact = trial.compare;
const slot = trial.compare
  ? 'forma-pilot-' + (example ?? 'default')
  : example && ['anime', 'anatomy', 'composition', 'duet', 'lineup'].includes(example)
    ? 'forma-' + example
    : 'forma-study';

let app: App;
const back: string[] = [],
  forward: string[] = [];
const mobile = matchMedia('(max-width:850px), (max-height:540px)');
let asset: Asset,
  stage: View,
  updateMarkers: () => void,
  live: ReturnType<typeof player>,
  timer: number,
  frame: number,
  saveTimer: number;
const title = $('#title', HTMLInputElement);
const save = () => study.snapshot(app.state, stage, title.value);
function flush() {
  try {
    localStorage.setItem(slot, save());
  } catch {
    message('Local storage unavailable. Export your study to keep it.');
  }
}
function persist() {
  clearTimeout(saveTimer);
  saveTimer = window.setTimeout(flush, 300);
}
function message(text: string) {
  $('#status').textContent = text;
  clearTimeout(timer);
  timer = window.setTimeout(() => {
    $('#status').textContent = '';
  }, 2600);
}
function historyButtons() {
  $('[data-action=undo]', HTMLButtonElement).disabled = !back.length;
  $('[data-action=redo]', HTMLButtonElement).disabled = !forward.length;
}
function remember() {
  back.push(save());
  if (back.length > 80) back.shift();
  forward.length = 0;
  historyButtons();
}
function applyStudy(data: Study) {
  app.state = data.state;
  title.value = data.title;
  study.setCamera(stage, data.camera);
  if (live.active) live.stop();
  Object.assign(app, prepare(asset, app.state));
  refresh(app.state.format === 'Free' && Math.abs(stage.camera.aspect - data.camera.aspect) > 0.01);
}
function historyStep(from: string[], to: string[]) {
  const old = from.pop();
  if (!old) return;
  to.push(save());
  applyStudy(study.readStudy(old));
}
function draw() {
  if (!live?.active) stage.render();
  updateMarkers?.();
}
function update(quality: boolean) {
  const s = app.state;
  if (stage.format !== s.format) {
    stage.format = s.format;
    stage.resize();
  }
  if (live.active) live.sync();
  else drawCast(app, asset, stage, quality);
  for (const [i, { value }] of stage.wear.entries()) {
    const { shape } = live.active ? live : (i && s.partner) || s;
    value.set(Number(s.wear && shape.gender >= 0.4), Number(s.wear));
  }
  stage.renderer.toneMappingExposure = s.exposure;
  stage.azimuth = (s.angle * Math.PI) / 180;
  stage.centre(stage.origin);
  stage.grid.visible = s.grid;
  stage.set.visible = s.set !== sets[0];
  stage.set.rotation.y = (s.bearing * Math.PI) / 180;
  stage.set.children.forEach((group, i) => {
    group.visible = sets[i + 1] === s.set;
  });
  if (quality) stage.controls.enabled = !s.lock;
}
function preview() {
  if (frame) return;
  frame = requestAnimationFrame(() => {
    frame = 0;
    update(false);
    draw();
  });
}
function refresh(fit = false) {
  app.origin = null;
  cancelAnimationFrame(frame);
  frame = 0;
  update(true);
  if (fit && live.active) live.fit();
  else if (fit && !app.state.lock) stage.frame();
  draw();
  panel(app.state, app.rig, stage);
  if (example === 'lineup') study.studyPicker(app, asset, stage);
  persist();
  historyButtons();
}
function sheet(name: string) {
  if (!mobile.matches) return;
  const main = $('main');
  main.dataset.sheet = main.dataset.sheet === name ? '' : name;
  for (const el of document.querySelectorAll<HTMLElement>('footer button'))
    el.setAttribute('aria-pressed', String(el.dataset.action === main.dataset.sheet));
}
function select(key: string) {
  app.state.joint = key;
  panel(app.state, app.rig, stage);
  updateMarkers();
  persist();
}
function reset() {
  const s = app.state;
  if (s.mode === 'Body') reshape(app, asset, { ...defaults });
  if (s.mode === 'Pose') preset(app, s.preset);
  if (s.mode === 'Stage') {
    Object.assign(s, {
      set: study.initial.set,
      bearing: 0,
      format: study.initial.format,
      exposure: study.initial.exposure,
      angle: study.initial.angle,
      color: study.initial.color,
      grid: true,
      lock: false,
      seated: Boolean(library[s.preset].seat),
    });
    stage.camera.fov = 29;
    stage.camera.updateProjectionMatrix();
    stage.frame(0.51);
  }
}
function turn(value: (angles: number[]) => number[]) {
  const { state: s, rig } = app;
  s.edited = true;
  const updated = rig.setAngles(s.pose, s.joint, value(rig.angles(s.pose, s.joint)), s.limits);
  s.pose = constrain(rig, updated, s.pins);
}
function togglePin(keys: string[]) {
  const s = app.state;
  if (keys.every((key) => s.pins[key])) for (const key of keys) delete s.pins[key];
  else Object.assign(s.pins, pinsFor(app.rig, s.pose, keys));
}
function action(id: string) {
  const s = app.state;
  if (s.lock && ['fit', 'focus', 'zoomIn', 'zoomOut'].includes(id))
    return message('Unlock the camera in Stage to change view');
  const actions: Record<string, () => void> = {
    live: () => {
      live.start();
      draw();
    },
    undo: () => historyStep(back, forward),
    redo: () => historyStep(forward, back),
    open: () => $('#open').click(),
    export: () => {
      if (live.active) live.pause();
      else drawCast(app, asset, stage, true, true);
      draw();
      $('#export', HTMLDialogElement).showModal();
    },
    close: () => $('#export', HTMLDialogElement).close(),
    download: () => void study.exportFile(stage, app.state, title.value, message),
    inspect: () => sheet('inspect'),
    library: () => sheet('library'),
    fit: () => stage.frame(),
    focus: () => stage.frame(null, app.rig.position(s.joint)),
    zoomIn: () => zoom(0.8),
    zoomOut: () => zoom(1.25),
  };
  if (Object.hasOwn(actions, id)) {
    actions[id]();
    return;
  }
  if (id === 'Body' || id === 'Pose' || id === 'Stage') {
    s.mode = id;
    if ($('main').dataset.sheet !== 'inspect') sheet('inspect');
    panel(s, app.rig, stage);
    updateMarkers();
    persist();
    return;
  }
  remember();
  const changes: Record<string, () => void> = {
    pair: () => castAction(app, asset, id),
    add: () => castAction(app, asset, id),
    switch: () => castAction(app, asset, id),
    remove: () => castAction(app, asset, id),
    reset,
    resetJoint: () => turn(() => [0, 0, 0]),
    feet: () => togglePin(['foot.L', 'foot.R']),
    pin: () => togglePin([s.joint]),
    freeArms: () => {
      const next = freeArms(app.rig, s, app.mask);
      if (next === s.pose) return message('No free arm needs adjustment');
      s.pose = next;
      s.edited = true;
      message('Adjusted free arms at the shoulders');
    },
    ground: () => {
      s.pose = groundPose(app.prepared, s.pose);
      s.pins = pinsFor(app.rig, s.pose, Object.keys(s.pins));
    },
    mirror: () => {
      const x = s.pose.position[0];
      s.pose = mirrorPose(s.pose);
      s.pose.position[0] = x;
      s.pins = pinsFor(
        app.rig,
        s.pose,
        Object.keys(s.pins).map((k) => k.slice(0, -1) + (k.endsWith('L') ? 'R' : 'L')),
      );
    },
  };
  if (['ground', 'mirror'].includes(id)) s.edited = true;
  if (Object.hasOwn(changes, id)) changes[id]();
  else
    for (const k of [
      'limits',
      'assist',
      'contact',
      'grid',
      'wear',
      'handles',
      'lock',
      'seated',
    ] as const)
      if (k === id) s[k] = !s[k];
  refresh(['reset', 'add', 'remove', 'pair'].includes(id));
}
function zoom(factor: number) {
  if (app.state.lock) return;
  const target = stage.controls.target;
  stage.camera.position.sub(target).multiplyScalar(factor).add(target);
  stage.controls.update();
}
function click(event: MouseEvent) {
  if (!(event.target instanceof Element)) return;
  const button = event.target.closest('button');
  if (!button || button.disabled) return;
  const { action: id, pose, filter: group, view, color, hand, set } = button.dataset;
  if (button.dataset.detail) return stage.detail(button.dataset.detail, app);
  if (id) return action(id);
  if (group) return filter(group);
  if (view !== undefined) {
    if (app.state.lock) return message('Unlock the camera in Stage to change view');
    stage.view(Number(view));
    return;
  }
  if (pose === undefined && !color && !hand && !set) return;
  remember();
  if (pose !== undefined) preset(app, Number(pose));
  if (color) app.state.color = color;
  if (set) {
    app.state.set = set;
    app.state.grid = set === sets[0];
  }
  if (hand) {
    app.state.edited = true;
    app.state.pose = handPose(
      app.rig,
      app.state.pose,
      app.state.joint.slice(-1),
      hand.toLowerCase(),
    );
  }
  refresh(pose !== undefined);
}
function slider(input: HTMLInputElement) {
  if (!input.dataset.field) return;
  if (!input.dataset.started && !input.dataset.field.startsWith('live')) {
    remember();
    input.dataset.started = '1';
  }
  const { state: s, rig } = app;
  const [type, key] = input.dataset.field.split(':');
  if (['finger', 'move'].includes(type)) s.edited = true;
  const v = input.valueAsNumber;
  input.style.setProperty(
    '--pct',
    (100 * (v - Number(input.min))) / (Number(input.max) - Number(input.min)) + '%',
  );
  if (input.previousElementSibling)
    input.previousElementSibling.textContent = input.value + (input.dataset.unit ?? '');
  if (type === 'shape') reshape(app, asset, { ...s.shape, [key]: v });
  if (type === 'dial') reshape(app, asset, knead(s.shape, Number(key), v));
  if (type === 'live' && (key === 'assist' || key === 'tone')) {
    tune[key] = v;
    live.retune();
    return;
  }
  if (type === 'stage' && (key === 'exposure' || key === 'angle' || key === 'bearing')) s[key] = v;
  if (type === 'camera') {
    if (s.lock) return;
    stage.camera.fov = v;
    stage.camera.updateProjectionMatrix();
  }
  if (type === 'angle') turn((angles) => angles.with(Number(key), v));
  if (type === 'move' && s.joint !== 'root') {
    app.origin ??= s.pose;
    const point = rig
      .apply(app.origin)
      .position(s.joint)
      .setComponent(Number(key), v / 100);
    s.pose = dragJoint(rig, app.origin, s.joint, point, s.pins, s.assist, s.contact, s.limits);
  } else if (type === 'move')
    s.pose = constrain(
      rig,
      { ...s.pose, position: s.pose.position.with(Number(key), v / 100) },
      s.pins,
    );
  if (type === 'finger')
    s.pose = setFingerCurl(rig, s.pose, s.joint.slice(-1), Number(key), v / 100);
  preview();
}
function bind() {
  document.addEventListener('click', click);
  $('#inspector').addEventListener('submit', (e) => void fitForm(e, app, asset));
  $('#inspector').addEventListener('input', (e) => {
    if (e.target instanceof HTMLInputElement) slider(e.target);
  });
  $('#inspector').addEventListener('change', (e) => {
    if (!(e.target instanceof HTMLSelectElement || e.target instanceof HTMLInputElement)) return;
    if (e.target.closest('#measurements')) return;
    if (e.target.id === 'joint') return select(e.target.value);
    if (e.target.id === 'format') {
      remember();
      app.state.format = e.target.value;
      refresh(true);
      return;
    }
    if (e.target.matches('#build,.mix,.profile select')) {
      remember();
      reshape(app, asset, study.applyBuild(app.state.shape, e.target.value));
    }
    refresh(
      (e.target.id === 'build' && !stage.closeup) || e.target.dataset.field === 'shape:height',
    );
  });
  window.addEventListener('pagehide', flush);
  title.addEventListener('input', persist);
  study.bindFiles(remember, applyStudy, message);
  document.addEventListener('keydown', (e) => {
    if (e.target === title || $('#export', HTMLDialogElement).open) return;
    if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'z') {
      e.preventDefault();
      action(e.shiftKey ? 'redo' : 'undo');
    }
    if (e.key === 'Escape') $('main').dataset.sheet = '';
  });
  stage.controls.addEventListener('change', persist);
  let first = true;
  new ResizeObserver(() => {
    if (first) {
      first = false;
      return;
    }
    stage.resize();
    if (!app.state.lock && !stage.closeup) stage.frame();
    draw();
  }).observe($('#view'));
}
async function start() {
  setup();
  filter('All');
  asset = await study.loadAsset();
  stage = new Stage($('#stage', HTMLCanvasElement), asset, draw);
  stage.resize();
  const state = structuredClone(study.initial);
  app = {
    state,
    ...prepare(asset, state),
    remember,
    refresh,
    preview,
    message,
    select,
    live: () => live?.active,
  };
  preset(app, 3);
  thumbnails(app, stage);
  live = player(asset, stage, app, (pose) => {
    live.stop();
    if (pose) {
      remember();
      Object.assign(app.state, { pose, pins: {}, seated: false, edited: true });
    }
    refresh(Boolean(pose));
  });
  updateMarkers = markers(stage, app);
  let saved;
  try {
    const stored = localStorage.getItem(slot);
    if (stored) saved = study.readStudy(stored);
  } catch {
    message('Started a fresh study.');
  }
  if (saved) applyStudy(saved);
  else {
    if (example) title.value = (await study.startExample(example, app, asset)) ?? title.value;
    refresh(true);
    if (example && ['anime', 'composition', 'duet', 'lineup'].includes(example)) stage.frame(0);
  }
  if (trial.compare)
    comparison($('#view'), stage, () => {
      drawCast(app, asset, stage, true, true);
      draw();
    });
  bind();
  $('#loading').hidden = true;
}
void start().catch((error: unknown) => {
  $('#loading span').textContent =
    error instanceof Error ? error.message : 'Unable to start the studio.';
  console.error(error);
});
