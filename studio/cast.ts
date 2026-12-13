import { review } from './comparison.ts';
import { measureLabel, fitMeasures } from './measure.ts';
import { MathUtils, Quaternion, Vector3 } from 'three';
import type { Asset, Shape, State, App, View, Actor, Rig } from './types.ts';
import { AnnyRig, prepareCharacter, groundPose, mirrorPose } from './character/posing.ts';
import { library } from './library.ts';
import { compose, sway } from './poses.ts';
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

// Six attachments and six independent contact loads. Keep transient state
// outside the study so reopening or exporting always uses the settled mesh.
let motionFrame = 0;
const movement = new WeakMap<
  Rig,
  {
    time: number;
    dragging: boolean;
    anchors: Vector3[];
    offsets: Vector3[];
    velocity: Vector3[];
  }
>();
export function inertia(
  rig: Rig,
  s: Pick<Actor, 'pose' | 'shape' | 'seated'>,
  quality: boolean,
  stop: boolean,
  now = performance.now(),
) {
  const { shape, pose } = s;
  const scale = shape.height / 170;
  rig.apply(pose);
  const previous = movement.get(rig);
  const elapsed = previous ? (now - previous.time) * 0.001 : 0;
  const running =
    previous &&
    !stop &&
    (!quality || previous.dragging) &&
    elapsed >= 0 &&
    (elapsed < 0.5 || !previous.dragging);
  const dt = elapsed >= 0.5 ? 1 / 60 : Math.max(0.001, elapsed);
  const vectors = (length = 12) => Array.from({ length }, () => new Vector3());
  const offsets = running ? previous.offsets : vectors();
  const velocity = running ? previous.velocity : vectors(6);
  const anchors = vectors();
  const next = { time: now, dragging: !stop && !quality, anchors, offsets, velocity };
  movement.set(rig, next);
  const motion = { active: false, offsets: offsets.slice(0, 6), respond, displace };

  // Solve the damped oscillator exactly over a linearly moving attachment.
  // Velocity is stored in world space. Constant-speed motion therefore
  // stops dragging the tissue behind the body once acceleration ends.
  function step(
    i: number,
    soft: number,
    rate: number,
    damping: number,
    amount: number,
    limit: number,
  ) {
    if (!running) return;
    const x = offsets[i],
      v = velocity[i];
    const drive = anchors[i]
      .clone()
      .sub(previous.anchors[i])
      .multiplyScalar(amount / dt);
    const decay = rate * damping;
    const omega = rate * Math.sqrt(1 - damping * damping);
    const envelope = Math.exp(-decay * dt);
    const cos = envelope * Math.cos(omega * dt);
    const sin = (envelope * Math.sin(omega * dt)) / omega;
    v.sub(drive);
    const start = x.clone();
    x.multiplyScalar(cos + decay * sin).addScaledVector(v, sin);
    v.multiplyScalar(cos - decay * sin)
      .addScaledVector(start, -rate * rate * sin)
      .add(drive);
    const radius = scale * soft * limit;
    x.clampLength(0, radius);
    v.clampLength(0, radius * rate);
    if (x.length() + v.length() / rate > 0.00018 * scale) {
      motion.active = true;
      next.dragging = true;
    } else {
      x.setScalar(0);
      v.setScalar(0);
    }
  }
  // The abdomen shares more motion across its midline than the paired
  // attachments on the pelvis and chest.
  function displace(v: Float32Array, i: number, k: number, w: number) {
    if (!w || !motion.active) return;
    const width = [0.107, 0.056, 0.044][k];
    const chart = rig.prepared.asset.chart;
    const side = MathUtils.smoothstep(chart[i], -width, width);
    const depth = k === 1 ? -chart[i + 2] : chart[i + 2];
    const travel = w * (0.38 + 0.72 * MathUtils.smoothstep(depth, 0.027, 0.119));
    const a = motion.offsets[2 * k],
      b = motion.offsets[2 * k + 1];
    v[i] += travel * (a.x + (b.x - a.x) * side);
    v[i + 1] += travel * (a.y + (b.y - a.y) * side);
    v[i + 2] += travel * (a.z + (b.z - a.z) * side);
  }
  function respond(force: Vector3, k: number, soft: number) {
    const i = 6 + k;
    anchors[i].copy(force);
    if (!running) return;
    // Immediate elastic response plus a slower relaxation under sustained
    // pressure. A released contact cannot pull tissue back past equilibrium.
    const loading = force.lengthSq() > previous.anchors[i].lengthSq();
    const t = dt / ((loading ? 0.023 : 0.046) * (1 + soft));
    const memory = offsets[i]
      .multiplyScalar(Math.exp(-t))
      .addScaledVector(previous.anchors[i].clone().sub(force), (-Math.expm1(-t) * 0.6 * soft) / t)
      .clampLength(0, 0.014 * scale * soft);
    if (memory.length() > 0.00015 * scale) {
      motion.active = true;
      next.dragging = true;
      force.add(memory);
    } else memory.setScalar(0);
  }
  const softness = [shape.bellySoft, shape.gluteSoft, shape.bustSoft * (1 - 0.6 * shape.firmness)];
  for (const [k, key] of ['spine03', 'root', 'spine02'].entries()) {
    const rotation = rig.nodes[key].getWorldQuaternion(new Quaternion());
    const normal = new Vector3(0, 0, 1).applyQuaternion(rotation);
    for (const side of [-1, 1]) {
      const i = 2 * k + Number(side > 0);
      const soft = softness[k];
      anchors[i]
        .set(side * [0.065, 0.089, 0.084][k], 0, [0.132, -0.1, 0.163][k])
        .multiplyScalar(scale)
        .applyQuaternion(rotation)
        .add(rig.position(key));
      if (k === 1) {
        const suffix = side > 0 ? '.L' : '.R';
        const axis = rig
          .position('lowerleg01' + suffix)
          .sub(rig.position('upperleg01' + suffix))
          .normalize();
        anchors[i].addScaledVector(axis, 0.038 * scale);
      }
      step(
        i,
        soft,
        [47, 52, 44][k] - soft * [23, 24, 24][k],
        0.96 - soft * [0.29, 0.22, 0.39][k],
        soft * [0.43, 0.36, 0.54][k],
        [0.022, 0.018, 0.027][k],
      );
      // Preserve the oscillator's state while restricting normal motion
      // against the abdominal wall, pelvis and rib cage.
      motion.offsets[i] = offsets[i]
        .clone()
        .addScaledVector(normal, -[0.68, 0.53, 0.41][k] * offsets[i].dot(normal));
      if (k === 1 && s.seated) motion.offsets[i].y *= 0.12;
    }
  }
  return motion;
}
const partners = new WeakMap<Actor, ReturnType<typeof prepare>>();
export function drawCast(
  app: App,
  asset: Asset,
  stage: View,
  quality: boolean,
  stop = matchMedia('(prefers-reduced-motion: reduce)').matches,
  sample?: number,
) {
  cancelAnimationFrame(motionFrame);

  const { state: s, rig, mask, prepared } = app;
  const drift = inertia(rig, s, quality, stop, sample);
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
  if (sample === undefined && (drift.active || moving))
    motionFrame = requestAnimationFrame(() => {
      drawCast(app, asset, stage, quality);
      stage.render();
    });
  stage.update(result, rig.position('root'), s.shape.height / 170, quality && !drift.active);
  stage.figure.material.color.set(stage.palette[s.color]);
}

export function previewMotion(app: App, asset: Asset, stage: View) {
  if (matchMedia('(prefers-reduced-motion: reduce)').matches)
    return app.message('Motion preview is off while reduced motion is enabled');
  let sample = 0,
    last = performance.now();
  function frame() {
    const state = { ...app.state, pose: sway(app.rig, app.state, sample / 1000) };
    if (sample >= 1350) drawCast(app, asset, stage, true, true);
    else {
      drawCast({ ...app, state }, asset, stage, false, sample === 0, sample);
      app.rig.apply(app.state.pose);
      motionFrame = requestAnimationFrame(() => {
        const now = performance.now();
        sample += Math.min(42, (now - last) / 2);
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
