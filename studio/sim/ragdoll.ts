import { MathUtils, Quaternion, Vector3 } from 'three';
import type { Rig } from '../types.ts';
import type { Flesh } from './flesh.ts';

const GRAVITY = 9.81;
// A solid block under a seated figure.
export type Seat = { x: number; z: number; width: number; depth: number; height: number };
// Height of the ground below a point that may be resting on the block.
export function ground(seat: Seat | null, x: number, y: number, z: number, size: number) {
  return seat &&
    y > seat.height - 0.09 * size &&
    Math.abs(x - seat.x) < seat.width / 2 &&
    Math.abs(z - seat.z) < seat.depth / 2
    ? seat.height
    : 0;
}
type Capsule = { a: Vector3; b: Vector3; r: number };
export type Body = {
  key: string;
  // Rotation is measured from the standing bind, so every bind value is identity.
  p: Vector3;
  q: Quaternion;
  v: Vector3;
  w: Vector3;
  oldP: Vector3;
  oldQ: Quaternion;
  im: number;
  ii: Vector3;
  capsules: Capsule[];
  goal: Quaternion;
  goalSpin: Vector3;
  // Where the clip would carry this segment, and how fast.
  home: Vector3;
  homeSpeed: Vector3;
  grounded: number;
};
type Joint = {
  a: Body;
  b: Body;
  ra: Vector3;
  rb: Vector3;
  torque: number;
  limit: number;
};
export type Ragdoll = ReturnType<typeof buildRagdoll>;

// bone, parent, pivot bone, segment end bone, peak torque (Nm at 70 kg), swing limit
const plan = [
  ['root', '', '', 'spine05', 0, 0],
  ['spine04', 'root', 'spine05', 'spine03', 320, 0.7],
  ['spine01', 'spine04', 'spine03', 'neck01', 320, 0.7],
  ['head', 'spine01', 'neck01', 'head', 45, 1.1],
  ...['.L', '.R'].flatMap(
    (s) =>
      [
        ['upperarm01' + s, 'spine01', 'upperarm01' + s, 'lowerarm01' + s, 95, 2.6],
        ['lowerarm01' + s, 'upperarm01' + s, 'lowerarm01' + s, 'wrist' + s, 70, 2.6],
        ['wrist' + s, 'lowerarm01' + s, 'wrist' + s, 'finger3-2' + s, 14, 1.4],
        ['upperleg01' + s, 'root', 'upperleg01' + s, 'lowerleg01' + s, 330, 2.3],
        ['lowerleg01' + s, 'upperleg01' + s, 'lowerleg01' + s, 'foot' + s, 300, 2.6],
        ['foot' + s, 'lowerleg01' + s, 'foot' + s, 'toe3-1' + s, 190, 1.1],
      ] as const,
  ),
] as const;

const d = new Vector3(),
  e = new Vector3(),
  ra = new Vector3(),
  rb = new Vector3(),
  n = new Vector3(),
  t = new Vector3(),
  turn = new Quaternion(),
  other = new Quaternion();

function spin(body: Body, axis: Vector3, amount: number) {
  // Apply an angular impulse through the body's own principal axes.
  t.copy(axis).applyQuaternion(other.copy(body.q).conjugate());
  t.multiply(body.ii).applyQuaternion(body.q).multiplyScalar(amount);
  turn.set(t.x * 0.5, t.y * 0.5, t.z * 0.5, 0).multiply(body.q);
  body.q.set(body.q.x + turn.x, body.q.y + turn.y, body.q.z + turn.z, body.q.w + turn.w);
  body.q.normalize();
}
function angular({ q, ii }: Body, axis: Vector3) {
  t.copy(axis).applyQuaternion(other.copy(q).conjugate());
  return t.x * t.x * ii.x + t.y * t.y * ii.y + t.z * t.z * ii.z;
}
const arm = new Vector3();
function mobility(body: Body, r: Vector3, dir: Vector3) {
  return body.im + angular(body, arm.crossVectors(r, dir));
}
// Move the bodies apart along unit `dir` until `depth` is resolved.
function push(
  a: Body | null,
  b: Body | null,
  u: Vector3,
  r: Vector3,
  dir: Vector3,
  depth: number,
  soft = 0,
) {
  const sum = (a ? mobility(a, u, dir) : 0) + (b ? mobility(b, r, dir) : 0);
  if (!sum) return 0;
  const lambda = depth / (sum + soft);
  if (a) {
    a.p.addScaledVector(dir, a.im * lambda);
    spin(a, new Vector3().crossVectors(u, dir), lambda);
  }
  if (b) {
    b.p.addScaledVector(dir, -b.im * lambda);
    spin(b, new Vector3().crossVectors(r, dir), -lambda);
  }
  return lambda;
}
const at = (body: Body, local: Vector3, out: Vector3) => out.copy(local).applyQuaternion(body.q);

// Fit masses, inertia and collision capsules to the current figure.
export function buildRagdoll(
  rig: Rig,
  flesh: Flesh,
  volume: number,
  bind: Float32Array,
  dominant: string[],
) {
  const place = (key: string) => rig.position(key);
  const size = flesh.size;
  const bodies: Body[] = [],
    joints: Joint[] = [];
  const owner = (label: string) => {
    const side = label.slice(-2);
    if (/^(finger|metacarpal|wrist)/.test(label)) return 'wrist' + side;
    if (/^(foot|toe)/.test(label)) return 'foot' + side;
    if (/^(upperarm|lowerarm|upperleg|lowerleg)/.test(label))
      return label.slice(0, 8) + '01' + side;
    if (/^(neck|head|eye)/.test(label)) return 'head';
    if (/^(spine0[45])/.test(label)) return 'spine04';
    return /^(spine|clavicle|shoulder)/.test(label) ? 'spine01' : 'root';
  };
  const clouds = new Map<string, Vector3[]>();
  // Bone-side tissue carries the load. The outer layer is left free to
  // flatten against whatever the body lands on.
  const inner = new Map<number, Vector3>();
  for (let i = 0; i < flesh.n; i++)
    inner.set(flesh.owner[i], new Vector3().fromArray(flesh.rest, 3 * (flesh.n + i)));
  dominant.forEach((label, i) => {
    if (label.startsWith('eye')) return;
    const key = owner(label);
    const cloud = clouds.get(key) ?? [];
    clouds.set(key, cloud);
    cloud.push(inner.get(i) ?? new Vector3().fromArray(bind, 3 * i));
  });
  const volumes: number[] = [];
  for (const [key, , , end] of plan) {
    const cloud = clouds.get(key) ?? [];
    const a = place(
        key === 'head'
          ? 'neck01'
          : key === 'spine04'
            ? 'spine05'
            : key === 'spine01'
              ? 'spine03'
              : key,
      ),
      b = place(end);
    if (key === 'head') b.y += 0.1 * size;
    const capsules: Capsule[] = [];
    const box = { lo: new Vector3(9, 9, 9), hi: new Vector3(-9, -9, -9) };
    for (const p of cloud) {
      box.lo.min(p);
      box.hi.max(p);
    }
    const mid = box.lo.clone().add(box.hi).multiplyScalar(0.5),
      half = box.hi.clone().sub(box.lo).multiplyScalar(0.5);
    if (/^(root|spine)/.test(key)) {
      // The trunk is wide and shallow. Lay capsules across it.
      const heights = key === 'spine01' ? [-0.45, 0.15] : [0];
      for (const h of heights) {
        const y = mid.y + h * half.y;
        const slice = cloud.filter(
          (p) => Math.abs(p.y - y) < 0.05 * size && Math.abs(p.x) < 0.2 * size,
        );
        const zs = slice.map((p) => p.z).sort((p, q) => p - q),
          xs = slice.map((p) => Math.abs(p.x)).sort((p, q) => p - q);
        const front = zs[Math.floor(zs.length * 0.9)],
          back = zs[Math.floor(zs.length * 0.1)],
          wide = xs[Math.floor(xs.length * 0.9)];
        const r = (front - back) / 2,
          z = (front + back) / 2,
          x = Math.max(0.01, wide - r);
        capsules.push({ a: new Vector3(-x, y, z), b: new Vector3(x, y, z), r });
      }
    } else if (key.startsWith('foot')) {
      const r = 0.017 * size,
        y = box.lo.y + r,
        x = half.x * 0.62;
      for (const s of [-1, 1])
        capsules.push({
          a: new Vector3(mid.x + s * x * 0.6, y, box.lo.z + 0.02 * size),
          b: new Vector3(mid.x + s * x, y, box.hi.z - 0.03 * size),
          r,
        });
    } else {
      const axis = b.clone().sub(a),
        length = axis.length();
      axis.divideScalar(length);
      const radii = cloud
        .map((p) => d.copy(p).sub(a).addScaledVector(axis, -d.dot(axis)).length())
        .sort((p, q) => p - q);
      const r = radii[Math.floor(radii.length * (key === 'head' ? 0.7 : 0.55))];
      const inset = Math.min(r * 0.6, length * 0.3);
      capsules.push({
        a: a.addScaledVector(axis, inset),
        b: b.addScaledVector(axis, key.startsWith('wrist') ? inset : -inset),
        r,
      });
    }
    let v = 0;
    const p = new Vector3();
    for (const c of capsules) {
      const part = Math.PI * c.r * c.r * (c.a.distanceTo(c.b) + (4 / 3) * c.r);
      v += part;
      p.addScaledVector(c.a, part / 2).addScaledVector(c.b, part / 2);
    }
    p.divideScalar(v);
    if (key.startsWith('foot')) v *= 6;
    if (key === 'root') v *= 1.5;
    volumes.push(v);
    bodies.push({
      key,
      p,
      q: new Quaternion(),
      v: new Vector3(),
      w: new Vector3(),
      oldP: p.clone(),
      oldQ: new Quaternion(),
      im: 0,
      ii: half,
      capsules: capsules.map((c) => ({ a: c.a.clone().sub(p), b: c.b.clone().sub(p), r: c.r })),
      goal: new Quaternion(),
      goalSpin: new Vector3(),
      home: p.clone(),
      homeSpeed: new Vector3(),
      grounded: 0,
    });
  }
  const mass = volume * 985,
    total = volumes.reduce((sum, v) => sum + v, 0);
  const strength = mass / 70;
  const byKey = new Map(bodies.map((b) => [b.key, b]));
  const find = (key: string) => {
    const body = byKey.get(key);
    if (!body) throw Error('Missing body ' + key);
    return body;
  };
  bodies.forEach((body, i) => {
    const m = (mass * volumes[i]) / total;
    body.im = 1 / m;
    const { x, y, z } = body.ii;
    // Solid ellipsoid. The floor keeps thin limbs stable at long steps.
    const inertia = (u: number, w: number) => 5 / Math.max(m * (u * u + w * w), 0.02 * strength);
    body.ii.set(inertia(y, z), inertia(x, z), inertia(x, y));
  });
  for (const [key, parent, pivot, , torque, limit] of plan) {
    if (!parent) continue;
    const a = find(parent),
      b = find(key),
      p = place(pivot);
    joints.push({
      a,
      b,
      ra: p.clone().sub(a.p),
      rb: p.clone().sub(b.p),
      torque: torque * strength,
      limit,
    });
  }
  const linked = new Set(joints.map(({ a, b }) => a.key + b.key));
  const pairs: [Body, Body][] = [];
  for (const [i, a] of bodies.entries())
    for (const b of bodies.slice(i + 1)) {
      const near = linked.has(a.key + b.key) || linked.has(b.key + a.key);
      const trunk = /^(root|spine|head)/.test(a.key) && /^(root|spine|head)/.test(b.key);
      const foot = a.key.slice(0, 8) === b.key.slice(0, 8);
      const chain = b.key.startsWith('upperarm') && a.key.startsWith('spine');
      const hip = b.key.startsWith('upperleg') && /^(root|spine)/.test(a.key);
      if (!near && !trunk && !chain && !hip && (!foot || a.key !== b.key)) pairs.push([a, b]);
    }
  return {
    bodies,
    joints,
    pairs,
    find,
    mass,
    size,
    balls: new Array<Ball>(),
    seat: null as Seat | null,
  };
}
export type Ball = Body & { radius: number; struck: boolean };
export function makeBall(p: Vector3, v: Vector3, radius: number, mass: number): Ball {
  const ii = 1 / (0.4 * mass * radius * radius);
  return {
    key: 'ball',
    p,
    v,
    radius,
    struck: false,
    q: new Quaternion(),
    w: new Vector3(),
    oldP: p.clone(),
    oldQ: new Quaternion(),
    im: 1 / mass,
    ii: new Vector3(ii, ii, ii),
    capsules: [{ a: new Vector3(), b: new Vector3(), r: radius }],
    goal: new Quaternion(),
    goalSpin: new Vector3(),
    home: new Vector3(),
    homeSpeed: new Vector3(),
    grounded: 0,
  };
}

const p1 = new Vector3(),
  p2 = new Vector3(),
  q1 = new Vector3(),
  q2 = new Vector3(),
  u = new Vector3(),
  w = new Vector3(),
  c1 = new Vector3(),
  c2 = new Vector3();
function closest() {
  // Nearest points between segments p1-q1 and p2-q2.
  u.subVectors(q1, p1);
  w.subVectors(q2, p2);
  d.subVectors(p1, p2);
  const a = u.lengthSq(),
    b = w.lengthSq(),
    f = w.dot(d),
    c = u.dot(d),
    g = u.dot(w);
  const den = a * b - g * g;
  let s = a > 1e-9 && den > 1e-10 ? MathUtils.clamp((g * f - c * b) / den, 0, 1) : 0;
  const v = b > 1e-9 ? MathUtils.clamp((g * s + f) / b, 0, 1) : 0;
  s = a > 1e-9 ? MathUtils.clamp((g * v - c) / a, 0, 1) : 0;
  c1.copy(p1).addScaledVector(u, s);
  c2.copy(p2).addScaledVector(w, v);
}
function collidePair(a: Body, b: Body, soft: number, most = Infinity) {
  let touching = false;
  for (const x of a.capsules)
    for (const y of b.capsules) {
      at(a, x.a, p1).add(a.p);
      at(a, x.b, q1).add(a.p);
      at(b, y.a, p2).add(b.p);
      at(b, y.b, q2).add(b.p);
      closest();
      n.subVectors(c1, c2);
      const gap = n.length(),
        depth = x.r + y.r - gap;
      if (depth <= 0 || gap < 1e-6) continue;
      n.divideScalar(gap);
      ra.copy(c1).addScaledVector(n, -x.r).sub(a.p);
      rb.copy(c2).addScaledVector(n, y.r).sub(b.p);
      push(a, b, ra.clone(), rb.clone(), n.clone(), Math.min(depth, most), soft);
      touching = true;
    }
  return touching;
}
function collideFloor(body: Body, seat: Seat | null, size: number) {
  for (const c of body.capsules)
    for (const end of c.a.equals(c.b) ? [c.a] : [c.a, c.b]) {
      at(body, end, ra);
      const x = body.p.x + ra.x,
        y = body.p.y + ra.y,
        z = body.p.z + ra.z;
      const depth = c.r + ground(seat, x, y, z, size) - y;
      if (depth <= 0) continue;
      ra.y -= c.r;
      const contact = ra.clone();
      n.set(0, 1, 0);
      const load = push(body, null, contact, contact, n.clone(), depth);
      // Static friction removes slip up to the cone, using the same impulse.
      e.copy(contact).applyQuaternion(other.copy(body.q).conjugate());
      e.applyQuaternion(body.oldQ).add(body.oldP);
      d.copy(body.p).add(contact).sub(e).setY(0);
      const slip = d.length();
      if (slip > 1e-7) {
        n.copy(d).divideScalar(-slip);
        const sum = mobility(body, contact, n);
        push(body, null, contact, contact, n.clone(), Math.min(slip, 0.9 * load * sum));
      }
      body.grounded = 1;
    }
}

export type Drive = {
  tone: number;
  // Balance help in multiples of body weight, spread over every segment.
  assist: number;
  grab?: { body: Body; local: Vector3; target: Vector3 };
};
const error = new Vector3(),
  want = new Quaternion();
function rotationError(q: Quaternion, out: Vector3) {
  const s = q.w < 0 ? -2 : 2;
  return out.set(q.x * s, q.y * s, q.z * s);
}

function drive({ a, b, torque, limit }: Joint, h: number, tone: number) {
  // Orientation of b that satisfies the muscle's target relative to a.
  want.copy(a.q).multiply(turn.copy(a.goal).conjugate()).multiply(b.goal);
  rotationError(other.copy(want).multiply(turn.copy(b.q).conjugate()), error);
  const angle = error.length();
  if (angle > 1e-6) {
    n.copy(error).divideScalar(angle);
    const axis = n.clone();
    const sum = angular(a, axis) + angular(b, axis);
    // Stiff servo with a hard torque ceiling, as in a real muscle group.
    const reach = Math.min(angle / (sum + 1 / (22 * torque * h * h)), torque * tone * h * h);
    spin(b, axis, reach);
    spin(a, axis, -reach);
  }
  // Ligaments stop the joint near the end of its range regardless of tone.
  rotationError(other.copy(b.q).multiply(turn.copy(a.q).conjugate()), error);
  const swing = 2 * Math.asin(Math.min(1, error.length() / 2));
  if (swing > limit && error.length() > 1e-6) {
    const axis = error.clone().normalize();
    const sum = angular(a, axis) + angular(b, axis);
    const fix = Math.min(swing - limit, 4 * h) / sum;
    spin(b, axis, -fix);
    spin(a, axis, fix);
  }
}

export function stepRagdoll(doll: Ragdoll, control: Drive, dt: number, substeps: number) {
  const h = dt / substeps,
    { bodies, joints, pairs, balls } = doll;
  const all: Body[] = [...bodies, ...balls];
  for (const body of all) body.grounded = 0;
  for (let s = 0; s < substeps; s++) {
    for (const body of all) {
      body.oldP.copy(body.p);
      body.oldQ.copy(body.q);
      body.v.y -= GRAVITY * h;
      body.p.addScaledVector(body.v, h);
      turn.set(body.w.x * h * 0.5, body.w.y * h * 0.5, body.w.z * h * 0.5, 0).multiply(body.q);
      body.q.set(body.q.x + turn.x, body.q.y + turn.y, body.q.z + turn.z, body.q.w + turn.w);
      body.q.normalize();
    }
    if (control.assist > 0) {
      const hold = Math.min(1, control.assist);
      for (const body of bodies) {
        d.copy(body.home)
          .addScaledVector(body.homeSpeed, (s + 1) * h - dt)
          .sub(body.p);
        // Carry each segment's own weight, then steer it along the clip.
        d.multiplyScalar(700 * hold * h * h).clampLength(0, control.assist * GRAVITY * h * h);
        body.p.add(d);
        body.p.y += hold * GRAVITY * h * h;
      }
      for (const body of bodies.slice(0, 3)) {
        rotationError(other.copy(body.goal).multiply(turn.copy(body.q).conjugate()), error);
        const angle = error.length();
        if (angle < 1e-6) continue;
        const axis = error.clone().divideScalar(angle);
        const most = control.assist * 120 * (doll.mass / 70) * h * h;
        spin(body, axis, Math.min(angle / (angular(body, axis) + 1 / (5000 * h * h)), most));
      }
    }
    for (const joint of joints) drive(joint, h, control.tone);
    if (control.grab) {
      const { body, local, target } = control.grab;
      at(body, local, ra);
      d.copy(target).sub(body.p).sub(ra);
      const length = d.length();
      if (length > 1e-5) {
        const stiffness = 1 / (doll.mass * 260 * h * h);
        push(body, null, ra.clone(), ra, d.divideScalar(length).clone(), length, stiffness);
      }
    }
    for (const { a, b, ra: u1, rb: u2 } of joints) {
      at(a, u1, ra);
      at(b, u2, rb);
      d.copy(a.p).add(ra).sub(b.p).sub(rb);
      const length = d.length();
      if (length > 1e-7)
        push(a, b, ra.clone(), rb.clone(), d.divideScalar(-length).clone(), length);
    }
    for (const [a, b] of pairs) collidePair(a, b, 4e-8 / (h * h), 1.5 * h);
    for (const ball of balls)
      for (const body of bodies)
        if (collidePair(ball, body, 1 / (70000 * h * h))) ball.struck = true;
    for (const body of all) collideFloor(body, doll.seat, doll.size);
    for (const body of all) {
      body.v.copy(body.p).sub(body.oldP).divideScalar(h);
      rotationError(turn.copy(body.q).multiply(other.copy(body.oldQ).conjugate()), body.w);
      body.w.divideScalar(h);
    }
    // Joint damping follows the clip's own speed, so motion is not dragged.
    for (const { a, b, torque } of joints) {
      e.copy(b.goalSpin)
        .sub(a.goalSpin)
        .multiplyScalar(control.tone > 0.3 ? 1 : 0);
      e.sub(b.w).add(a.w);
      const speed = e.length();
      if (speed < 1e-6) continue;
      const axis = e.clone().divideScalar(speed);
      const sum = angular(a, axis) + angular(b, axis);
      const c = torque * (0.35 * control.tone + 0.022);
      const impulse = (speed * c * h) / (1 + c * h * sum);
      for (const [body, k] of [
        [b, impulse],
        [a, -impulse],
      ] as const) {
        t.copy(axis).applyQuaternion(other.copy(body.q).conjugate());
        body.w.addScaledVector(t.multiply(body.ii).applyQuaternion(body.q), k);
      }
    }
    if (control.assist > 0) {
      const follow = 1 - Math.exp(-34 * Math.min(1, control.assist / 3) ** 2 * h);
      for (const body of bodies) body.v.lerp(body.homeSpeed, follow);
    }
    for (const body of all) {
      body.v.clampLength(0, 18);
      body.w.clampLength(0, 45);
    }
  }
}
