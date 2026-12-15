import { review } from './comparison.ts';
import { measureLabel, fitMeasures } from './measure.ts';
import { breathe, inertia } from './dynamics.ts';
import type { Asset, Shape, State, App, View, Actor, Rig } from './types.ts';
import {
  AnnyRig,
  presetPose,
  prepareCharacter,
  groundPose,
  mirrorPose,
} from './character/posing.ts';
import { library } from './library.ts';
import { compose, sway } from './poses.ts';
import { chestLoft, supportStrength } from './chest.ts';
import { weights, surface, yieldArm } from './surface.ts';
import { meetPalm } from './support.ts';
import { $, defaults } from './panel.ts';
import { fitPins, touching } from './contacts.ts';

export function actor(state: State) {
  const { shape, pose, joint, pins, seated, edited, color } = state;
  return { shape, pose, preset: state.preset, joint, pins, seated, edited, color };
}
export function prepare(asset: Asset, state: { shape: Shape }) {
  const prepared = prepareCharacter(asset, state.shape);
  const mask = weights(prepared, state.shape.headSize);
  const rig = new AnnyRig(prepared);
  // Calibrate once after gravity, support and skin relaxation have settled.
  // Fitting a moving frame would cancel inertia and contact displacement.
  if (supportStrength(state.shape)) {
    const neutral = surface(prepared, rig, presetPose(), mask, state.shape, false);
    prepared.chestLoft = chestLoft(neutral.unloaded, asset, state.shape);
  }
  return { prepared, mask, rig };
}
export function preset(app: App, index: number) {
  const { prepared, mask, state: s } = app;
  const entry = library[index];
  const pose = compose(prepared, entry, s.shape, mask);
  if (s.partner) {
    pose.position[0] = s.pose.position[0];
    pose.position[2] = s.pose.position[2];
  }
  Object.assign(s, { preset: index, pose, pins: {}, seated: Boolean(entry.seat), edited: false });
}
export function reshape(app: App, asset: Asset, shape: Shape) {
  const s = app.state;
  s.shape = shape;
  Object.assign(app, prepare(asset, s));
  const tape = document.getElementById('tape');
  if (tape) tape.textContent = measureLabel(app.prepared);
  const measure = document.getElementById('head-count');
  if (measure) measure.textContent = app.prepared.standingHeads.toFixed(1);
  const pinned = Object.keys(s.pins).length;
  if (!s.edited && !pinned) preset(app, s.preset);
  else s.pose = pinned ? fitPins(app.rig, s.pose, s.pins) : groundPose(app.prepared, s.pose);
}
export function castAction(app: App, asset: Asset, id: string) {
  const s = app.state;
  if (id === 'add') {
    const partner = structuredClone(actor(s));
    const shift = s.pose.position[0];
    partner.pose.position[0] = shift - 0.51;
    for (const point of Object.values(partner.pins)) point[0] -= 0.51;
    s.partner = partner;
    s.second = true;
    s.pose.position[0] = shift + 0.51;
    s.color = partner.color === 'Cobalt' ? 'Rose' : 'Cobalt';
    preset(app, s.preset === 1 ? 0 : 1);
    s.joint = 'root';
  } else if (!s.partner) return;
  else if (id === 'pair') {
    const height = Math.min(s.shape.height, s.partner.shape.height) * 0.0091;
    const partner = structuredClone(s.partner);
    s.partner = partner;
    for (const [index, figure] of (s.second ? [partner, s] : [s, partner]).entries()) {
      const { prepared, mask, rig } = prepare(asset, figure);
      const pose = compose(
        prepared,
        {
          name: 'Meeting',
          group: 'Standing',
          joints: {
            root: [0, index ? 48 : 39, -3],
            spine03: [4, 9, -3],
            head: [-4, index ? 17 : 27, 4],
            'upperleg01.L': [-12, 9, 1],
            'lowerleg01.L': [19],
            'foot.L': [-8],
            'upperleg01.R': [10, -15, -8],
            'lowerleg01.R': [9],
            'foot.R': [3],
            'upperarm01.L': [-51, 0, 34],
            'lowerarm01.L': [-30, 0, 17],
            'clavicle.L': [0, -8, 11],
            'upperarm01.R': [index ? 37 : 19, 0, index ? -15 : -5],
            'lowerarm01.R': [index ? -18 : -5],
          },
        },
        figure.shape,
        mask,
      );
      Object.assign(figure, {
        pose: meetPalm(rig, index ? mirrorPose(pose) : pose, index ? -1 : 1, height),
        joint: index ? 'wrist.R' : 'wrist.L',
        pins: {},
        edited: true,
        seated: false,
      });
    }
  } else if (id === 'remove') {
    Object.assign(s, s.partner, { partner: null, second: false });
  } else {
    const old = actor(s);
    Object.assign(s, s.partner, { partner: old, second: !s.second });
  }
  Object.assign(app, prepare(asset, s));
}

let motionFrame = 0;
const partners = new WeakMap<Actor, ReturnType<typeof prepare>>();
const blockedContact = new WeakSet<View>();
export function drawCast(
  app: App,
  asset: Asset,
  stage: View,
  quality: boolean,
  stop = matchMedia('(prefers-reduced-motion: reduce)').matches,
  sample?: number,
  breath?: number,
) {
  cancelAnimationFrame(motionFrame);

  const { state: s, rig, mask, prepared } = app;
  const drift = inertia(rig, s, quality, stop, sample);
  let moving = false;
  let blocked = false;
  function primary(incoming?: Rig) {
    let snapshot: Float32Array | undefined;
    const result = surface(
      prepared,
      rig,
      s.pose,
      mask,
      s.shape,
      s.seated,
      drift,
      incoming,
      review.step
        ? (step, v) => {
            if (step === review.step) snapshot = v.slice();
          }
        : undefined,
    );
    breathe(rig, result.vertices, breath);
    return { result, snapshot };
  }
  let frame: ReturnType<typeof primary> | undefined;
  stage.other.visible = Boolean(s.partner);
  if (s.partner) {
    let other = partners.get(s.partner);
    if (!other) {
      other = prepare(asset, s.partner);
      partners.set(s.partner, other);
    }
    const { shape, pose, seated, color } = s.partner;
    const second = other.rig.apply(pose);
    const partner = s.contact && touching(second, rig);
    frame = primary(partner ? second : undefined);
    const pressure = s.contact && touching(rig, second);
    if (stage.cached !== s.partner || pressure || partner) {
      const animation = inertia(second, s.partner, quality, stop, sample);
      const result = surface(
        other.prepared,
        second,
        pose,
        other.mask,
        shape,
        seated,
        animation,
        pressure ? rig : undefined,
      );
      if (partner) yieldArm(second, result.vertices, rig, s.shape, frame.result.vertices, mask);
      blocked = (partner && !frame.result.settled) || (pressure && !result.settled);
      if (pressure)
        yieldArm(rig, frame.result.vertices, second, shape, result.vertices, other.mask);
      moving = animation.active;
      const redraw = !pressure;
      stage.update(
        result,
        second.position('root'),
        shape.height / 170,
        (quality || redraw) && !moving,
        stage.other,
      );
      stage.other.figure.material.color.set(stage.palette[color]);
      stage.cached = partner || pressure || moving ? undefined : s.partner;
    }
  } else stage.cached = null;
  if (!blocked) blockedContact.delete(stage);
  else if (!blockedContact.has(stage)) {
    app.message('Contact limit reached. Move the figures apart to clear the overlap.');
    blockedContact.add(stage);
  }
  const { result, snapshot } = frame ?? primary();
  if (snapshot) result.vertices.set(snapshot);
  if (sample === undefined && (drift.active || moving))
    motionFrame = requestAnimationFrame(() => {
      drawCast(app, asset, stage, quality);
      stage.render();
    });
  stage.update(result, rig.position('root'), s.shape.height / 170, quality && !drift.active);
  stage.figure.material.color.set(stage.palette[s.color]);
}

export function previewMotion(app: App, asset: Asset, stage: View, breathing = false) {
  if (matchMedia('(prefers-reduced-motion: reduce)').matches)
    return app.message('Motion preview is off while reduced motion is enabled');
  let sample = 0,
    last = performance.now();
  function frame() {
    const state = breathing
      ? app.state
      : { ...app.state, pose: sway(app.rig, app.state, sample / 1000) };
    if (sample >= (breathing ? 4800 : 1350)) drawCast(app, asset, stage, true, true);
    else {
      drawCast(
        { ...app, state },
        asset,
        stage,
        false,
        sample === 0,
        sample,
        breathing ? 24 * Math.sin((Math.PI * sample) / 4800) ** 2 : 0,
      );
      app.rig.apply(app.state.pose);
      motionFrame = requestAnimationFrame(() => {
        const now = performance.now();
        sample += Math.min(42, (now - last) / (breathing ? 1 : 2));
        last = now;
        frame();
      });
    }
    stage.render();
  }
  frame();
}

export function thumbnails(app: App, stage: View) {
  const { prepared, mask } = app;
  stage.grid.visible = false;
  stage.renderer.shadowMap.enabled = false;
  for (const [index, entry] of library.entries()) {
    const pose = compose(prepared, entry, defaults, mask);
    const result = surface(prepared, app.rig, pose, mask, defaults, entry.seat);
    stage.update(result, app.rig.position('root'), defaults.height / 170, false);
    $('[data-pose="' + index + '"] img', HTMLImageElement).src = stage.thumbnail();
  }
  stage.resize();
  stage.renderer.shadowMap.enabled = true;
}

export async function fitForm(event: SubmitEvent, app: App, asset: Asset) {
  const form = event.target;
  if (!(form instanceof HTMLFormElement) || form.id !== 'measurements') return;
  event.preventDefault();
  const values = new FormData(form);
  const button = form.querySelector('button');
  if (!button || button.disabled) return;
  button.disabled = true;
  button.textContent = 'Fitting...';
  const shape = app.state.shape;
  const inputs = form.querySelectorAll('input,select');
  for (const input of inputs) input.setAttribute('disabled', '');
  const active = () => form.isConnected && app.state.shape === shape;
  try {
    const target = ['waist', 'hip', 'arm'].map((key) => Number(values.get(key)));
    const result = await fitMeasures(asset, shape, target, active, values.get('composition'));
    if (!active() || !result) return;
    app.remember();
    reshape(app, asset, result.shape);
    app.refresh(true);
    app.message(
      result.error < 0.5
        ? 'Measurements fitted'
        : 'Closest available fit. Check the resulting measurements.',
    );
  } finally {
    for (const input of inputs) input.removeAttribute('disabled');
    button.disabled = false;
    button.textContent = 'Fit measurements';
  }
}
