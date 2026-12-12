import type { Prepared, Rig, Pose, Pins, Shape, Entry } from './types.ts';
import { Euler, Quaternion, Vector3 } from 'three';
import { AnnyRig, groundPose, handPose, presetPose, CHAINS } from './character/posing.ts';
import { avoidTorso, fitPins, plantFeet } from './contacts.ts';
import { palmOnSeat, recline, palmOnThigh } from './support.ts';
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

// Rotations relative to the relaxed standing or seated shape, in world-aligned rest axes.
export const library: Entry[] = [
  {
    name: 'Stride',
    group: 'Motion',
    joints: {
      root: [0, -9, -2],
      spine03: [4, 14, 3],
      head: [-3, -14, -3],
      'upperleg01.L': [-23, 3, -3],
      'lowerleg01.L': [11],
      'foot.L': [10, 6, 5],
      'upperleg01.R': [15, -6, 3],
      'lowerleg01.R': [20],
      'foot.R': [4],
      'upperarm01.L': [40, 2, 1],
      'lowerarm01.L': [-8, 0, 1],
      'upperarm01.R': [-6, 0, -1],
      'lowerarm01.R': [-18, 6, 4],
    },
  },
  {
    name: 'Rest',
    group: 'Standing',
    joints: {
      root: [0, 6, 5],
      spine03: [-2, -8, -7],
      head: [1, -18, 6],
      'upperleg01.L': [-7, 8, -11],
      'lowerleg01.L': [13],
      'foot.L': [-6, 10, 6],
      'upperleg01.R': [2, -6, 2],
      'foot.R': [0, -9, -7],
      'upperarm01.L': [18, -4, -3],
      'lowerarm01.L': [1],
      'upperarm01.R': [23, 4, 6],
      'lowerarm01.R': [1],
    },
  },
  {
    name: 'Reach',
    group: 'Standing',
    joints: {
      spine05: [-4, 0, -7],
      spine03: [-7, 16, -10],
      head: [-23, 13, 11],
      'clavicle.L': [0, 0, 15],
      'shoulder01.L': [0, 0, 26],
      'upperarm01.L': [0, 12, 118],
      'lowerarm01.L': [10],
      'upperarm01.R': [28, 0, -23],
      'upperleg01.R': [2, -15, -15],
    },
  },
  {
    name: 'Seated',
    group: 'Low',
    seat: true,
    support: 'R',
    joints: {
      spine05: [4, -5, 6],
      spine03: [-3, -8, 5],
      head: [5, -14, -8],
      'clavicle.R': [0, 0, 9],
      'upperarm01.L': [5, 0, 8],
      'upperarm01.R': [8, 0, -7],
      'upperleg01.L': [0, 4],
      'lowerleg01.L': [-12],
      'upperleg01.R': [0, -4],
      'foot.L': [8],
      'foot.R': [-4],
    },
  },
  {
    name: 'Sprint',
    group: 'Motion',
    joints: {
      root: [16, 9],
      spine03: [7, -20],
      head: [-19, 8],
      'upperleg01.R': [-90, -6, 2],
      'lowerleg01.R': [96],
      'foot.R': [10],
      'upperleg01.L': [5, 6, -2],
      'lowerleg01.L': [28],
      'foot.L': [12],
      'upperarm01.R': [57, 0, -12],
      'lowerarm01.R': [-50],
      'upperarm01.L': [-55, 0, 12],
      'lowerarm01.L': [-37, -7],
    },
  },
  {
    name: 'Balance',
    group: 'Motion',
    joints: {
      spine05: [5, 0, 6],
      head: [-4, 26, -6],
      'upperarm01.L': [26, 0, 75],
      'upperarm01.R': [25, 0, -69],
      'upperleg01.L': [-68, 34, -3],
      'lowerleg01.L': [100],
      'foot.L': [16],
      'upperleg01.R': [0, 0, 9],
      'foot.R': [0, -8, -9],
    },
  },
  {
    name: 'Stretch',
    group: 'Standing',
    joints: {
      spine05: [0, 0, 8],
      spine03: [-5, 0, 9],
      head: [-10, -14, -6],
      'clavicle.L': [0, 0, 14],
      'shoulder01.L': [0, 0, 31],
      'clavicle.R': [0, 0, -14],
      'shoulder01.R': [0, 0, -31],
      'upperarm01.L': [1, -5, 105],
      'upperarm01.R': [1, 5, -105],
      'lowerarm01.L': [8, 0, 11],
      'lowerarm01.R': [8, 0, -11],
      'upperleg01.L': [0, 13, 8],
      'upperleg01.R': [0, -16, -9],
      'foot.L': [0, 0, -8],
      'foot.R': [0, 0, 9],
    },
  },
  {
    name: 'Lunge',
    group: 'Low',
    joints: {
      root: [6, 14],
      spine03: [4, -23],
      head: [-12, 8],
      'upperleg01.L': [-87, 10],
      'lowerleg01.L': [93],
      'foot.L': [-12],
      'upperleg01.R': [14, -4],
      'lowerleg01.R': [72],
      'foot.R': [-12],
      'upperarm01.L': [36, 0, 20],
      'upperarm01.R': [-44, 0, -6],
      'lowerarm01.R': [-18],
    },
  },
  {
    name: 'Open',
    group: 'Standing',
    joints: {
      'upperarm01.L': [17, 0, 36],
      'upperarm01.R': [17, 0, -36],
      head: [-7],
    },
  },
  {
    name: 'Look back',
    group: 'Low',
    seat: true,
    support: 'L',
    joints: {
      spine05: [-4, 12, -8],
      spine03: [-3, 24, -5],
      spine01: [0, 6],
      head: [0, 38],
      'clavicle.L': [0, 0, -12],
      'upperleg01.R': [0, -14],
      'upperarm01.L': [18, 0, 6],
      'upperarm01.R': [5, 0, -10],
      'foot.L': [-4],
      'foot.R': [-4],
    },
  },
  {
    name: 'Recline',
    group: 'Low',
    floor: true,
    joints: {
      root: [-91],
      spine03: [-2],
      head: [-8, 16],
      'upperleg01.L': [-43, 18],
      'lowerleg01.L': [92],
      'foot.L': [-30],
      'upperleg01.R': [-1, -10],
      'lowerleg01.R': [8],
      'upperarm01.L': [16, 0, 23],
      'upperarm01.R': [17, 0, -19],
      'lowerarm01.R': [40],
      'lowerarm01.L': [43],
    },
  },
  {
    name: 'Sway',
    group: 'Standing',
    joints: {
      root: [0, 5, 6],
      spine05: [4, -10, -7],
      spine03: [-2, -8, -8],
      head: [6, 22, 13],
      'upperarm01.L': [7, 0, 44],
      'upperarm01.R': [10, 0, -64],
      'lowerarm01.L': [-22, 0, 22],
      'lowerarm01.R': [-2, 0, -8],
      'upperleg01.L': [-12, 9, -11],
      'lowerleg01.L': [18],
      'foot.L': [-6, 10, 5],
      'upperleg01.R': [2, -6, 2],
      'foot.R': [0, -9, -8],
    },
  },
];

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
    pose = handPose(rig, pose, side, entry.name === 'Sprint' ? 'fist' : 'relaxed');
    if (['Rest', 'Sway', 'Open'].includes(entry.name)) {
      const spread = s.adipose * 5 + Math.max(0, s.quadMass) * 4;
      pose = rotate(pose, 'upperleg01.' + side, [0, 0, spread * direction]);
    }
    const padding = 9 * s.adipose + 6 * Math.max(0, s.armMass) + 4 * Math.max(0, s.latMass);
    if (['Stride', 'Rest', 'Lunge'].includes(entry.name)) {
      const clearance =
        Math.max(0, s.weight - 0.36) * 11 +
        Math.max(0, s.hips) * 9 +
        Math.max(0, s.armFat) * 6 +
        padding +
        (entry.name === 'Stride' || entry.name === 'Lunge'
          ? 9 * s.adipose + 4 * Math.max(0, s.latMass)
          : 0);
      pose = rotate(pose, 'upperarm01.' + side, [0, 0, clearance * direction]);
    } else if (entry.seat && entry.support !== side) {
      pose = rotate(pose, 'upperarm01.' + side, [
        -(18 * s.adipose + 9 * s.roundBelly + 7 * Math.max(0, s.quadMass)),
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
    return recline(rig, grounded, masks ?? weights(prepared), shape);
  }
  if (['Sprint', 'Balance'].includes(entry.name)) return grounded;
  const planted = plantFeet(rig, grounded);
  if (!entry.support) return planted;
  const { seat, vertices } = surface(
    prepared,
    rig,
    planted,
    masks ?? weights(prepared),
    shape,
    true,
  );
  if (seat === null) return planted;
  let leaning = planted;
  const side = entry.support;
  for (let pass = 0; pass < 9; pass++) {
    rig.apply(leaning);
    const shoulder = rig.position('upperarm01.' + side),
      elbow = rig.position('lowerarm01.' + side);
    const length = shoulder.distanceTo(elbow) + elbow.distanceTo(rig.position('wrist.' + side));
    const clearance = 0.115 * shape.adipose + 0.054 * shape.lowerFold;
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
  const supported = palmOnSeat(rig, leaning, side, seat);
  return entry.name === 'Seated' ? palmOnThigh(rig, supported, vertices) : supported;
}

export function pinsFor(rig: Rig, pose: Pose, keys: string[]) {
  rig.apply(pose);
  return Object.fromEntries(keys.map((key) => [key, rig.position(key).toArray()]));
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
