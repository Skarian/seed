import { Quaternion, Vector3 } from 'three';
import { evaluatePose } from '../character/posing.ts';
import type { Asset, Pose, Shape } from '../types.ts';
import { createLive, samplePose } from './live.ts';
import type { Clip } from './live.ts';
import type { Body } from './ragdoll.ts';

export type Clips = Record<string, Clip>;
export type Tune = { assist: number; tone: number; speed: number; repeat: boolean };
// Everything needed to carry on with a different body.
export type Cue = { motion: string; time: number; anchor: number[]; pose: Pose; seat: boolean };
export type Order =
  | { do: 'move'; motion: string }
  | { do: 'pose'; pose: Pose; seat: boolean }
  | { do: 'limp' | 'stand' | 'release' }
  | { do: 'throw'; from: number[]; velocity: number[] }
  | { do: 'grab'; bone: string; point: number[] }
  | { do: 'drag'; point: number[] }
  | { do: 'tune'; tune: Tune }
  | { do: 'resume'; cue: Cue };
export type Director = ReturnType<typeof direct>;

const TICK = 1 / 60;
// Seconds into the fall at which the muscles let go.
const RELEASE = 1.2;
const ease = (t: number) => t * t * (3 - 2 * t);
const a = new Quaternion(),
  b = new Quaternion();
const turn = (pose: Pose, key: string, q: Quaternion) =>
  q.fromArray(pose.rotations[key] ?? [0, 0, 0, 1]);
function mix(from: Pose, to: Pose, t: number): Pose {
  const rotations: Record<string, number[]> = {};
  for (const key of new Set([...Object.keys(from.rotations), ...Object.keys(to.rotations)]))
    rotations[key] = turn(from, key, a)
      .slerp(turn(to, key, b), t)
      .toArray();
  return {
    version: 1,
    rotations,
    position: from.position.map((v, i) => v + (to.position[i] - v) * t),
  };
}

// Decide what the body is trying to do. The physics decides what happens.
export function direct(asset: Asset, shape: Shape, clips: Clips, cue: Cue, control: Tune) {
  const live = createLive(asset, shape);
  const { doll, prepared } = live;
  let tune = control;
  const { height } = shape;
  const lifts = new Map<string, number>();
  let { motion, time, anchor, pose, seat } = cue;
  let from: Pose | null = null,
    blend = 1,
    span = 1;
  // Share of full muscle control. Impacts and falls take it away.
  let power = 1,
    limp = false,
    down = 0,
    owed = 0,
    cost = 0,
    ticks = 0,
    // Substeps per tick. A slow device drops to five for good.
    detail = 8;
  let held: { body: Body; local: Vector3; target: Vector3 } | undefined;

  const length = (name: string) => (clips[name].position.length / 3 - 1) / clips[name].rate;
  // Rest the lowest skin of the clip on the floor, whatever the leg length.
  function lift(name: string) {
    let value = lifts.get(name);
    if (value === undefined) {
      let low = Infinity;
      const end = name === 'fall' ? RELEASE / 2 : length(name);
      for (let i = 0; i <= 6; i++) {
        const sample = samplePose(clips[name], (end * i) / 6, height);
        low = Math.min(low, evaluatePose(prepared, sample).bounds.min[1]);
      }
      value = -low;
      lifts.set(name, value);
    }
    return value;
  }
  function target(at: number): Pose {
    if (motion === 'hold') return { ...pose, position: [anchor[0], pose.position[1], anchor[1]] };
    const clip = clips[motion],
      end = length(motion);
    const laps = motion === 'run' ? Math.floor(at / end) : 0;
    const next = samplePose(clip, at - laps * end, height),
      last = clip.position.length - 3,
      scale = height / 100;
    for (const [i, k] of [0, 2].entries())
      next.position[k] +=
        anchor[i] +
        scale * (laps * (clip.position[last + k] - clip.position[k]) - clip.position[k]);
    next.position[1] += lift(motion);
    return next;
  }
  const goal = (at: number, part: number) =>
    from && part < 1 ? mix(from, target(at), ease(Math.min(1, part))) : target(at);
  function begin(name: string, seconds: number) {
    const now = limp || down ? live.capture() : goal(time, blend);
    from = now;
    anchor = [now.position[0], now.position[2]];
    blend = 0;
    span = seconds;
    motion = name;
    time = 0;
    limp = false;
    down = 0;
  }
  function place() {
    const { x, z } = doll.bodies[0].p,
      size = height / 170;
    doll.seat = null;
    if (motion !== 'hold' || !seat) return;
    // The seat sits just under the lowest skin of the hips and thighs.
    const { vertices } = evaluatePose(prepared, target(0));
    let low = Infinity;
    asset.dominant.forEach((label, i) => {
      if (/^(root|pelvis|spine05|upperleg01)/.test(label)) low = Math.min(low, vertices[3 * i + 1]);
    });
    doll.seat = {
      x: from ? anchor[0] : x,
      z: from ? anchor[1] : z,
      width: 0.86 * size,
      depth: 0.43 * size,
      height: low + 0.012 * size,
    };
  }
  function tick() {
    const dt = TICK * tune.speed;
    const [pelvis] = doll.bodies;
    if (down) {
      down = Math.max(0, down - dt);
      if (!down && held) down = dt;
      else if (!down) begin(motion, 1.3);
    }
    const ended = motion !== 'hold' && motion !== 'run' && time >= length(motion);
    if (!limp && !down) {
      if (blend < 1) blend = Math.min(1, blend + dt / span);
      else if (!ended) time += dt;
      else if (tune.repeat) begin(motion, 0.45);
      if (motion === 'fall' && time > RELEASE) {
        limp = !tune.repeat;
        down = tune.repeat ? 3.4 : 0;
      }
    }
    const loose = limp || down > 0;
    power = loose ? 0 : Math.min(held ? 0.4 : 1, power + dt / 0.9);
    live.control.tone = tune.tone * (0.02 + 0.98 * power);
    live.control.assist = tune.assist * power;
    live.control.grab = held;
    live.step(goal(time, blend), dt, Math.max(2, Math.ceil(detail * tune.speed)));
    if (++ticks > 45 && cost > 0.0145) detail = 5;
    for (const ball of doll.balls) {
      if (ball.struck && !loose) power = 0;
      ball.struck = false;
    }
    // Past the point of balance nothing holds the figure up.
    if (!loose && blend === 1 && pelvis.p.distanceTo(pelvis.home) > 0.42) down = 2.4;
  }
  function resume(next: Cue) {
    ({ motion, time, anchor, pose, seat } = next);
    from = null;
    blend = 1;
    limp = false;
    down = 0;
    live.reset(target(time), target(time + (motion === 'hold' ? 0 : TICK)));
    place();
  }
  resume(cue);
  return {
    live,
    order(order: Order) {
      if (order.do === 'move' && (order.motion === 'hold' || Object.hasOwn(clips, order.motion))) {
        begin(order.motion, limp || down ? 1.3 : 0.45);
        place();
      }
      if (order.do === 'pose') {
        const same = motion === 'hold' && !limp && !down;
        if (same && blend === 1) {
          from = target(0);
          blend = 0;
          span = 0.4;
          for (const i of [0, 1]) anchor[i] += order.pose.position[2 * i] - pose.position[2 * i];
        }
        ({ pose, seat } = order);
        if (!same) begin('hold', limp || down ? 1.3 : 0.6);
        place();
      }
      if (order.do === 'limp') {
        limp = true;
        // The knees give way first, off balance to one side.
        for (const [i, key] of ['lowerleg01.L', 'lowerleg01.R'].entries())
          doll.find(key).w.x += 2.5 + 1.2 * i;
        doll.find('spine01').v.z -= 0.25;
      }
      if (order.do === 'stand') begin(motion === 'fall' ? 'hold' : motion, 1.3);
      if (order.do === 'throw')
        live.throwBall(new Vector3(...order.from), new Vector3(...order.velocity), 0.12, 4);
      if (order.do === 'grab') {
        const body = live.holding(order.bone);
        const grip = new Vector3(...order.point);
        held = {
          body,
          local: grip.clone().sub(body.p).applyQuaternion(body.q.clone().conjugate()),
          target: grip,
        };
      }
      if (order.do === 'drag') held?.target.fromArray(order.point);
      if (order.do === 'release') held = undefined;
      if (order.do === 'tune') tune = order.tune;
      if (order.do === 'resume') resume(order.cue);
    },
    // Advance by wall time. A slow device plays slower instead of falling behind.
    advance(seconds: number) {
      owed = Math.min(owed + seconds, cost < 0.008 ? 2.5 * TICK : 1.5 * TICK);
      let moved = false;
      while (owed >= TICK * 0.98) {
        const start = performance.now();
        tick();
        cost += ((performance.now() - start) / 1000 - cost) * 0.1;
        owed -= TICK;
        moved = true;
      }
      return moved;
    },
    status() {
      const { x, y, z } = doll.bodies[0].p;
      return {
        cue: { motion, time, anchor: [...anchor], pose, seat } satisfies Cue,
        limp: limp || down > 0,
        pelvis: [x, y, z],
        seat: doll.seat,
        cost,
        balls: doll.balls.map(({ p, q, radius }) => ({ p: p.toArray(), q: q.toArray(), radius })),
      };
    },
  };
}
