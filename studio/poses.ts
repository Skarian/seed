import { trial } from './correctives.ts';
import type { Actor, Prepared, Rig, Pose, Pins, Shape, Entry } from './types.ts';
import { Euler, Quaternion, Vector3 } from 'three';
import { AnnyRig, groundPose, handPose, presetPose, CHAINS } from './character/posing.ts';
import { avoidTorso, fitPins, plantFeet } from './contacts.ts';
import { palmOnSeat, recline, palmOnThigh, palmOnBelly } from './support.ts';
import { surface, weights } from './surface.ts';

const radians = Math.PI / 180;
const frame = new Quaternion().setFromAxisAngle(new Vector3(1, 0, 0), -Math.PI / 2);

function rotate(pose: Pose, key: string, [pitch = 0, yaw = 0, roll = 0]: number[]) {
  const turn = new Quaternion().setFromEuler(
    new Euler(pitch * radians, yaw * radians, roll * radians, 'YXZ'),
  );
  const original = new Quaternion(...(pose.rotations[key] ?? [0, 0, 0, 1]));
  const delta = frame.clone().invert().multiply(turn).multiply(frame).multiply(original);
  return { ...pose, rotations: { ...pose.rotations, [key]: delta.normalize().toArray() } };
}

export function compose(
  prepared: Prepared,
  entry: Entry,
  settings: Shape = {},
  masks: Float32Array | null = null,
) {
  const rig = new AnnyRig(prepared);
  let pose = presetPose(entry.seat ? 'seated' : 'standing');
  for (const [key, angles] of Object.entries(entry.joints)) pose = rotate(pose, key, angles);
  const clear = (side: string) => {
    const direction = side === 'L' ? 1 : -1;
    const s = prepared.model.settings;
    const hanging = entry.name === 'Rest' || (entry.name === 'At ease' && side === 'R');
    pose = handPose(
      rig,
      pose,
      side,
      hanging ? 'hanging' : entry.name === 'Sprint' ? 'fist' : 'relaxed',
    );
    if (hanging) {
      pose = rotate(pose, 'wrist.' + side, [18, 22 * direction, 5 * direction]);
      pose = rig.setAngles(pose, 'finger1-1.' + side, [3, 14 * direction, -6 * direction], false);
    }
    if (['Rest', 'Sway', 'Open', 'At ease'].includes(entry.name)) {
      const spread = s.adipose * 5 + Math.max(0, s.quadMass) * 4;
      pose = rotate(pose, 'upperleg01.' + side, [0, 0, spread * direction]);
    }
    const padding =
      s.maturity * (4.5 + 5 * Math.max(0, s.latMass)) +
      9 * s.adipose +
      6 * Math.max(0, s.armMass) +
      4 * Math.max(0, s.latMass);
    if (['Stride', 'Rest', 'Lunge', 'At ease'].includes(entry.name)) {
      const clearance =
        Math.max(0, s.weight - 0.36) * 11 +
        Math.max(0, s.hips) * 9 +
        6 * Math.max(0, s.outerHip) +
        Math.max(0, s.armFat) * 6 +
        padding +
        (entry.name === 'Stride' || entry.name === 'Lunge'
          ? 9 * s.adipose + 4 * Math.max(0, s.latMass)
          : 0);
      pose = rotate(pose, 'upperarm01.' + side, [0, 0, clearance * direction]);
    } else if (entry.seat && entry.support !== side) {
      pose = rotate(pose, 'upperarm01.' + side, [
        -(6 * s.maturity + 18 * s.adipose + 9 * s.roundBelly + 7 * Math.max(0, s.quadMass)),
        0,
        direction * padding,
      ]);
    } else if (['Sprint', 'Recline'].includes(entry.name)) {
      pose = rotate(pose, 'upperarm01.' + side, [
        0,
        0,
        direction * padding * (entry.floor ? 2.25 : 1.6),
      ]);
    }
  };
  clear('L');
  clear('R');
  const grounded = groundPose(prepared, pose);
  const shape: Shape = {
    ...prepared.model.settings,
    headSize: 1,
    gluteSoft: 0.6,
    bustSoft: 0.55,
    bellySoft: 0.45,
    ...settings,
  };
  if (entry.floor) {
    return recline(rig, grounded, masks ?? weights(prepared, shape.headSize), shape);
  }
  if (['Sprint', 'Balance'].includes(entry.name)) return grounded;
  const planted = plantFeet(rig, grounded);
  if (entry.name === 'At ease')
    return palmOnBelly(rig, planted, masks ?? weights(prepared, shape.headSize), shape);
  if (!entry.support) return planted;
  const band = masks ?? weights(prepared, shape.headSize);
  const initial = surface(prepared, rig, planted, band, shape, true);
  // Pose targets must be independent of any arm pressure they later induce.
  const { unloadedSeat: seat } = initial;
  if (seat === null) return planted;
  let leaning = planted;
  const side = entry.support;
  for (let pass = 0; pass < 9; pass++) {
    rig.apply(leaning);
    const shoulder = rig.position('upperarm01.' + side),
      elbow = rig.position('lowerarm01.' + side);
    const length = shoulder.distanceTo(elbow) + elbow.distanceTo(rig.position('wrist.' + side));
    const clearance = 0.045 * shape.maturity + 0.115 * shape.adipose + 0.054 * shape.lowerFold;
    const gap =
      shoulder.y -
      seat -
      (0.017 * shape.height) / 170 -
      length * (0.978 - clearance * clearance * 1.6);
    if (gap <= 0) break;
    leaning = rotate(leaning, pass < 3 ? 'clavicle.' + side : 'spine05', [
      0,
      0,
      (side === 'L' ? -1 : 1) * Math.min(5, (gap * 340 * 170) / shape.height),
    ]);
  }
  const { unloadedSeat: height, unloaded: vertices } =
    leaning === planted ? initial : surface(prepared, rig, leaning, band, shape, true);
  const supported = plantPalm(rig, leaning, side, height ?? seat, band, shape);
  return entry.name === 'Seated' ? palmOnThigh(rig, supported, vertices) : supported;
}

function plantPalm(
  rig: Rig,
  leaning: Pose,
  side: string,
  seat: number,
  band: Float32Array,
  shape: Shape,
) {
  const { prepared } = rig;
  let target = seat;
  let supported = palmOnSeat(rig, leaning, side, target);
  if (trial.contact) {
    for (let pass = 0; pass < 3; pass++) {
      const landed = surface(prepared, rig, supported, band, shape, true);
      if (landed.unloadedSeat === null || Math.abs(landed.unloadedSeat - target) < 0.0005) break;
      target = landed.unloadedSeat;
      supported = palmOnSeat(rig, leaning, side, target);
    }
  }
  return supported;
}
// Explicit pose edit only. Never change animation samples or pinned wrists.
export function freeArms(
  rig: Rig,
  actor: Pick<Actor, 'pose' | 'pins' | 'shape' | 'seated'>,
  mask: Float32Array,
) {
  const { pose, pins, shape, seated } = actor;
  const { prepared } = rig;
  const { chart, dominant } = prepared.asset;
  const { unloaded, vertices } = surface(prepared, rig, pose, mask, shape, seated);
  const scale = shape.height / 170;
  const axis = rig.position('upperarm01.L').sub(rig.position('upperarm01.R')).normalize();
  const down = rig.position('root').sub(rig.position('spine03')).normalize();
  const p = new Vector3(),
    q = new Vector3();
  let out = pose;
  for (const side of ['L', 'R']) {
    const key = 'upperarm01.' + side;
    if (
      Object.keys(pins).some(
        (k) => k.endsWith('.' + side) && /^(upperarm|wrist|lowerarm|finger|metacarpal)/.test(k),
      )
    )
      continue;
    const sign = side === 'L' ? 1 : -1,
      n = axis.clone().multiplyScalar(sign);
    const shoulder = rig.position(key);
    const wrist = rig.position('wrist.' + side).sub(shoulder);
    if (wrist.dot(down) < 0.65 * wrist.length() || wrist.dot(n) < -0.08 * scale) continue;
    const turn = down.clone().cross(n).normalize();
    const arm: number[] = [],
      leg: number[] = [];
    for (let i = 0; i < chart.length; i += 3) {
      if (chart[i] * sign < 0.045) continue;
      if (/^(wrist|finger|metacarpal|lowerarm)/.test(dominant[i / 3])) arm.push(i);
      else if (chart[i + 1] < -0.035 && chart[i + 1] > -0.55) leg.push(i);
    }
    // Project the hanging arm along a shoulder arc against the fitted leg.
    // Re-evaluate the rigid sweep as the contact point changes.
    let angle = 0;
    // Check the already compressed skin before editing. Resolve only an
    // active contact, then use the unloaded shape for the clearance target.
    for (let step = -1; step < 3; step++) {
      const v = step < 0 ? vertices : unloaded;
      let next = 0;
      for (const i of arm) {
        p.fromArray(v, i).sub(shoulder).applyAxisAngle(turn, angle).add(shoulder);
        const speed = q.subVectors(p, shoulder).cross(n).dot(turn);
        if (speed < 0.15 * scale) continue;
        let depth = -Infinity;
        for (const j of leg) {
          const x = v[j] - p.x,
            y = v[j + 1] - p.y,
            z = v[j + 2] - p.z;
          const along = x * n.x + y * n.y + z * n.z;
          if (along < -0.014 * scale) continue;
          const radial = x * x + y * y + z * z - along * along;
          depth = Math.max(depth, along - radial / ((step < 0 ? 0.06 : 0.096) * scale));
        }
        const margin = step < 0 ? 0.002 : 0.007;
        next = Math.max(next, (depth + margin * scale) / speed);
        if (step < 0 && next >= 0.001) break;
      }
      if (next < 0.001) break;
      if (step >= 0) angle += next;
    }
    if (angle > 0)
      out = rig.setWorldOrientation(
        out,
        key,
        new Quaternion()
          .setFromAxisAngle(turn, Math.min(0.32, angle))
          .multiply(rig.orientation(key)),
        true,
      );
  }
  return out;
}

export function pinsFor(rig: Rig, pose: Pose, keys: string[]) {
  rig.apply(pose);
  return Object.fromEntries(keys.map((key) => [key, rig.position(key).toArray()]));
}

// Sample from the original pose every frame so no error accumulates in
// the feet or the saved joint angles. Let the shoulders follow the hips.
export function sway(rig: Rig, actor: import('./types.ts').Actor, seconds: number) {
  const { pose, shape, seated, pins } = actor;
  const wave = (time: number) => {
    const phase = Math.max(0, Math.min(1, time / 0.48)) * Math.PI;
    return Math.sin(phase * 2) * Math.sin(phase) * 1.3;
  };
  const hips = wave(seconds);
  if (seconds <= 0 || seconds >= 0.526) return pose;
  let torso = wave(seconds - 0.046);
  if (seated) {
    // Lean into the supporting hand. Leaning away can pull the shoulder
    // beyond arm's reach even with the elbow fully extended.
    rig.apply(pose);
    const side = rig.position('wrist.L').y < rig.position('wrist.R').y ? 1 : -1;
    torso = side * Math.sin((Math.PI * seconds) / 0.526) ** 2;
  }
  const turned = rotate(pose, 'spine03', [0, 9 * torso, -7 * torso]);
  if (seated) {
    let supported = turned;
    for (const key of ['wrist.L', 'wrist.R']) {
      rig.apply(pose);
      const original = rig.nodes[key].getWorldQuaternion(new Quaternion());
      const target = pins[key] ? new Vector3(...pins[key]) : rig.position(key);
      const elbow = rig.position(key.replace('wrist', 'lowerarm01'));
      supported = rig.reach(supported, key, target, elbow);
      const wrist = rig.nodes[key];
      const parent = wrist.parent;
      if (parent)
        wrist.quaternion.copy(
          parent.getWorldQuaternion(new Quaternion()).invert().multiply(original),
        );
      supported = rig.capture(supported, [key]);
    }
    return supported;
  }
  const targets = pinsFor(rig, pose, ['foot.L', 'foot.R']);
  const position = pose.position.slice();
  position[0] += ((0.046 * shape.height) / 170) * hips;
  return fitPins(rig, { ...turned, position }, { ...targets, ...pins });
}

export function dragJoint(
  rig: Rig,
  pose: Pose,
  key: string,
  goal: import('three').Vector3,
  pins: Pins,
  assist: boolean,
  contact: boolean,
  limits = true,
) {
  rig.apply(pose);
  const movement = goal.clone().sub(rig.position(key));
  let next = pose;
  if (key === 'root') {
    next = { ...pose, position: new Vector3(...pose.position).add(movement).toArray() };
  } else if (CHAINS[key]) {
    const chain = CHAINS[key];
    const pole = rig.bendPole(key);
    const armContact = contact && chain.kind === 'arm';
    if (assist && chain.kind === 'arm') {
      const shoulder = rig.position(chain.root);
      const reach =
        shoulder.distanceTo(rig.position(chain.mid)) +
        rig.position(chain.mid).distanceTo(rig.position(key));
      const excess = Math.max(0, shoulder.distanceTo(goal) - reach * 0.86);
      const shift = goal.clone().sub(shoulder).normalize().multiplyScalar(Math.min(0.24, excess));
      const sign = key.endsWith('.L') ? 1 : -1;
      next = rotate(next, 'spine03', [shift.z * 74, -sign * shift.z * 58, -shift.x * 85]);
      next = rotate(next, 'clavicle.' + key.slice(-1), [
        0,
        -sign * shift.z * 35,
        sign * shift.y * 85,
      ]);
    }
    rig.apply(next);
    const target = armContact ? avoidTorso(rig, goal, rig.position(key), 0.047) : goal.clone();
    if (contact && chain.kind === 'leg')
      target.y = Math.max(target.y, (0.065 * rig.prepared.model.settings.height) / 170);
    next = rig.reach(next, key, target, pole);
    if (armContact) {
      rig.apply(next);
      const elbow = rig.position(chain.mid);
      const corrected = avoidTorso(rig, elbow, pole, 0.044);
      const mid = elbow.clone().lerp(rig.position(key), 0.5);
      const gap = avoidTorso(rig, mid, pole, 0.044).sub(mid);
      corrected.addScaledVector(gap, 1.6);
      if (corrected.distanceTo(elbow) > 0.001) next = rig.reach(next, key, target, corrected);
    }
    if (limits && chain.kind === 'arm') {
      // Let the palm turn with the forearm as reach increases.
      const base = new Quaternion(...(pose.rotations[key] ?? [0, 0, 0, 1]));
      const q = new Quaternion(...next.rotations[key]);
      const angle = base.angleTo(q);
      if (angle > 0.6) next.rotations[key] = base.slerp(q, 0.6 / angle).toArray();
    }
  } else {
    const chainKey = Object.keys(CHAINS).find((tip) => CHAINS[tip].mid === key);
    if (chainKey) {
      next = rig.reach(pose, chainKey, rig.position(chainKey), goal);
    } else {
      const pivot = key.startsWith('upperarm') ? 'clavicle.' + key.slice(-1) : key;
      movement.clampLength(0, 0.64);
      next = rotate(pose, pivot, [
        movement.z * 90 - movement.y * 42,
        movement.x * 65,
        -movement.x * 80,
      ]);
      if (limits) next = rig.setAngles(next, pivot, rig.angles(next, pivot));
    }
  }
  return fitPins(rig, next, pins);
}
