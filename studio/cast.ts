import { review } from './comparison.ts';
import { measureLabel, fitMeasures } from './measure.ts';
import { Quaternion, Vector3 } from 'three';
import type { Asset, Shape, State, App, View, Actor, Rig } from './types.ts';
import { AnnyRig, prepareCharacter, groundPose, mirrorPose } from './character/posing.ts';
import { library } from './library.ts';
import { compose } from './poses.ts';
import { weights, surface } from './surface.ts';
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
  return { prepared, mask, rig: new AnnyRig(prepared) };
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

// Resolve the transient lag in world space before applying contact. Each
// patch follows its own attachment with a critically damped spring. Nothing
// transient enters the saved pose or the reference export.
let motionFrame = 0;
const movement = new WeakMap<
  App['rig'],
  { time: number; dragging: boolean; anchors: Vector3[]; offsets: Vector3[]; velocity: Vector3[] }
>();
function inertia(rig: Rig, s: Actor, quality: boolean, stop: boolean) {
  const shape = s.shape;
  const scale = shape.height / 170;
  rig.apply(s.pose);
  const anchors = ['spine03', 'root', 'spine02'].map((key, k) =>
    rig
      .position(key)
      .add(
        new Vector3(0, 0, [0.132, -0.1, 0.163][k] * scale).applyQuaternion(
          rig.nodes[key].getWorldQuaternion(new Quaternion()),
        ),
      ),
  );
  const now = performance.now();
  const previous = movement.get(rig);
  const moving = !stop && !matchMedia('(prefers-reduced-motion: reduce)').matches;
  const running =
    previous && moving && (!quality || previous.dragging) && now - previous.time < 500;
  const dt = running ? Math.max(0.002, (now - previous.time) * 0.001) : 0;
  const vectors = () => Array.from({ length: 9 }, () => new Vector3());
  const offsets = running ? previous.offsets : vectors();
  const velocity = running ? previous.velocity : vectors();
  const next = { time: now, dragging: moving && !quality, anchors, offsets, velocity };
  movement.set(rig, next);
  const motion = { active: false, offsets: offsets.slice(0, 3), respond };
  function step(k: number, soft: number) {
    if (!running) return;
    const frequency = 42 - 23 * soft;
    const decay = Math.exp(-frequency * dt);
    const x = offsets[k],
      v = velocity[k];
    const delta = previous.anchors[k].sub(anchors[k]);
    x.addScaledVector(delta, (k < 3 ? 0.37 : 0.68) * soft).clampLength(
      0,
      scale * soft * (k < 3 ? 0.024 : 0.014),
    );
    const slope = v.clone().addScaledVector(x, frequency);
    x.addScaledVector(slope, dt).multiplyScalar(decay);
    v.addScaledVector(slope, -frequency * dt).multiplyScalar(decay);
    if (x.length() + v.length() / frequency > 0.00032 * scale) {
      motion.active = true;
      next.dragging = true;
    } else {
      x.setScalar(0);
      v.setScalar(0);
    }
  }
  // Let a released patch recover independently of its opposite side,
  // even when a hand moves while the torso stays perfectly still.
  function respond(force: Vector3, k: number, soft: number) {
    const i = 3 + k;
    anchors[i] = force.clone();
    step(i, soft);
    force.add(offsets[i]);
  }
  step(0, shape.bellySoft);
  step(1, shape.gluteSoft);
  step(2, shape.bustSoft * (1 - 0.6 * shape.firmness));
  return motion;
}

const partners = new WeakMap<Actor, ReturnType<typeof prepare>>();
export function drawCast(app: App, asset: Asset, stage: View, quality: boolean, stop = false) {
  cancelAnimationFrame(motionFrame);
  const { state: s, rig, mask, prepared } = app;
  const drift = inertia(rig, s, quality, stop);
  let moving = false;
  let partner: Rig | undefined;
  stage.other.visible = Boolean(s.partner);
  if (s.partner) {
    let other = partners.get(s.partner);
    if (!other) {
      other = prepare(asset, s.partner);
      partners.set(s.partner, other);
    }
    const { shape, pose, seated, color } = s.partner;
    const second = other.rig.apply(pose);
    if (s.contact && touching(second, rig)) partner = second;
    const pressure = s.contact && touching(rig, second);
    if (stage.cached !== s.partner || pressure) {
      const animation = inertia(second, s.partner, quality, stop);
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
      moving = animation.active;
      const redraw = stage.cached !== s.partner && !pressure;
      stage.update(
        result,
        second.position('root'),
        shape.height / 170,
        (quality || redraw) && !moving,
        stage.other,
      );
      stage.other.figure.material.color.set(stage.palette[color]);
      stage.cached = pressure || moving ? undefined : s.partner;
    }
  } else stage.cached = null;
  let snapshot: Float32Array | undefined;
  const result = surface(
    prepared,
    rig,
    s.pose,
    mask,
    s.shape,
    s.seated,
    drift,
    partner,
    review.step
      ? (step, v) => {
          if (step === review.step) snapshot = v.slice();
        }
      : undefined,
  );
  if (snapshot) result.vertices.set(snapshot);
  if (drift.active || moving)
    motionFrame = requestAnimationFrame(() => {
      drawCast(app, asset, stage, quality);
      stage.render();
    });
  stage.update(result, rig.position('root'), s.shape.height / 170, quality && !drift.active);
  stage.figure.material.color.set(stage.palette[s.color]);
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
