import type { Asset, Prepared, Rig, Pose, Shape } from '../types.ts';
// Still Lab's adapter between Anny's native reference-frame deltas and a Three rig.
// Interaction architecture follows three.ws; the analytic solver is vendored below.
import { Object3D, Quaternion, Vector3, Euler, MathUtils } from 'three';
import { config, createRestModel, poseModel } from './kernel.ts';
import { solveTwoBoneIK } from './vendor/two-bone-ik.ts';
const D = Math.PI / 180,
  C = new Quaternion().setFromAxisAngle(new Vector3(1, 0, 0), -Math.PI / 2),
  CI = C.clone().invert();
const clamp = (x: number, a: number, b: number) => Math.max(a, Math.min(b, x));
export const BODY_JOINTS = [
  ['root', 'Pelvis', 'Body'],
  ['spine05', 'Lower back', 'Body'],
  ['spine03', 'Mid back', 'Body'],
  ['spine01', 'Chest', 'Body'],
  ['neck01', 'Neck', 'Body'],
  ['head', 'Head', 'Body'],
  ...['L', 'R'].flatMap((s) => {
    const side = s === 'L' ? 'Left' : 'Right';
    return [
      [`clavicle.${s}`, `${side} collarbone`, `${side} arm`],
      [`upperarm01.${s}`, `${side} upper arm`, `${side} arm`],
      [`lowerarm01.${s}`, `${side} elbow`, `${side} arm`],
      [`wrist.${s}`, `${side} hand`, `${side} arm`],
      [`upperleg01.${s}`, `${side} hip`, `${side} leg`],
      [`lowerleg01.${s}`, `${side} knee`, `${side} leg`],
      [`foot.${s}`, `${side} foot`, `${side} leg`],
    ];
  }),
];
export const FINGERS = ['Thumb', 'Index', 'Middle', 'Ring', 'Little'];
export const CHAINS = Object.fromEntries(
  ['L', 'R'].flatMap((s) => [
    [
      `wrist.${s}`,
      { root: `upperarm01.${s}`, mid: `lowerarm01.${s}`, tip: `wrist.${s}`, kind: 'arm' },
    ],
    [
      `foot.${s}`,
      { root: `upperleg01.${s}`, mid: `lowerleg01.${s}`, tip: `foot.${s}`, kind: 'leg' },
    ],
  ]),
);
export const JOINTS = [
  ...BODY_JOINTS,
  ...['L', 'R'].flatMap((s) =>
    FINGERS.flatMap((f, i) =>
      [1, 2, 3].map((j) => [
        `finger${i + 1}-${j}.${s}`,
        `${s === 'L' ? 'Left' : 'Right'} ${f.toLowerCase()} ${j}`,
        `${s === 'L' ? 'Left' : 'Right'} fingers`,
      ]),
    ),
  ),
];
export const jointLabel = (k: string) => JOINTS.find((x) => x[0] === k)?.[1] || k;
export function presetPose(name = 'standing') {
  const rotations: Record<string, number[]> = {};
  for (const [k, v] of Object.entries(
    (name === 'seated' ? config.poses.seated : config.poses.standing).rotations,
  )) {
    const a = new Vector3(...v).multiplyScalar(D),
      n = a.length();
    rotations[k] = (
      n ? new Quaternion().setFromAxisAngle(a.divideScalar(n), n) : new Quaternion()
    ).toArray();
  }
  return { version: 1, rotations, position: [0, 0, 0] };
}
export function sanitizePose(p: Pose) {
  if (typeof p === 'string') return presetPose(p);
  if (!p || typeof p !== 'object' || !p.rotations) return presetPose();
  const rotations: Record<string, number[]> = {};
  for (const [key, q] of Object.entries(p.rotations)) {
    if (
      !/^(root|spine\d+|neck\d+|head|(?:pelvis|clavicle|shoulder\d+|upperarm\d+|lowerarm\d+|wrist|upperleg\d+|lowerleg\d+|foot|finger\d-\d|metacarpal\d|toe\d-\d)\.[LR])$/.test(
        key,
      )
    )
      continue;
    if (Array.isArray(q) && q.length === 4 && q.every(Number.isFinite) && Math.hypot(...q) > 1e-8)
      rotations[key] = new Quaternion(...q).normalize().toArray();
  }
  const position =
    Array.isArray(p.position) && p.position.length === 3 && p.position.every(Number.isFinite)
      ? p.position.map((x) => clamp(x, -10, 10))
      : [0, 0, 0];
  return { version: 1, rotations, position };
}
export function prepareCharacter(asset: Asset, settings: Shape) {
  const model = createRestModel(asset, settings),
    standing = poseModel(asset, model, 'standing');
  let lo = Infinity,
    hi = -Infinity;
  for (let i = 2; i < standing.vertices.length; i += 3) {
    lo = Math.min(lo, standing.vertices[i]);
    hi = Math.max(hi, standing.vertices[i]);
  }
  const scale = model.settings.height / 100 / (hi - lo),
    index = Object.fromEntries(asset.meta.boneLabels.map((k, i) => [k, i]));
  const chestLoft: number[] = [];
  const sections: { name: string; width: number; front: number; back: number; size: number }[] = [];
  return {
    asset,
    model,
    scale,
    floor: lo,
    standingHeads: 0,
    pattern: new Float32Array(asset.chart.length),
    relief: new Float32Array(asset.chart.length / 3),
    chestProfile: new Float32Array(asset.chart.length),
    chestLoft,
    chestCenters: [new Vector3(), new Vector3()],
    measures: { arm: 0, waist: 0, hip: 0 },
    index,
    sections,
    crease: new Map<string, number[]>(),
    edges: new Float32Array(),
    patch: new Float32Array(),
  };
}
export function evaluatePose(prepared: Prepared, pose: Pose) {
  const start = performance.now(),
    { asset, model, scale, floor } = prepared,
    r = poseModel(asset, model, pose);
  const p = pose.position || [0, 0, 0],
    vertices = new Float32Array(r.vertices.length),
    bounds = { min: [Infinity, Infinity, Infinity], max: [-Infinity, -Infinity, -Infinity] };
  for (let i = 0; i < vertices.length; i += 3) {
    vertices[i] = r.vertices[i] * scale + p[0];
    vertices[i + 1] = (r.vertices[i + 2] - floor) * scale + p[1];
    vertices[i + 2] = -r.vertices[i + 1] * scale + p[2];
    for (let j = 0; j < 3; j++) {
      bounds.min[j] = Math.min(bounds.min[j], vertices[i + j]);
      bounds.max[j] = Math.max(bounds.max[j], vertices[i + j]);
    }
  }
  const joints = r.poses.map((m) => [
    m.elements[12] * scale + p[0],
    (m.elements[14] - floor) * scale + p[1],
    -m.elements[13] * scale + p[2],
  ]);
  return {
    vertices,
    indices: asset.arrays.triangles,
    joints,
    bounds,
    settings: model.settings,
    milliseconds: performance.now() - start,
  };
}
export function groundPose(prepared: Prepared, pose: Pose) {
  const r = evaluatePose(prepared, pose);
  return {
    ...pose,
    position: [pose.position[0], pose.position[1] - r.bounds.min[1], pose.position[2]],
  };
}
export function mirrorPose(pose: Pose) {
  const rotations: Record<string, number[]> = {};
  for (const [k, q] of Object.entries(pose.rotations)) {
    const other = k.endsWith('.L')
      ? k.slice(0, -1) + 'R'
      : k.endsWith('.R')
        ? k.slice(0, -1) + 'L'
        : k;
    rotations[other] = [q[0], -q[1], -q[2], q[3]];
  }
  return { ...pose, rotations, position: [-pose.position[0], pose.position[1], pose.position[2]] };
}
export class AnnyRig {
  prepared;
  root = new Object3D();
  basePosition;
  nodes: Record<string, Object3D>;
  frames: Record<string, Quaternion>;
  constructor(prepared: Prepared) {
    this.prepared = prepared;
    this.nodes = {};
    this.frames = {};
    const { asset, model, scale, floor } = prepared;
    for (let i = 0; i < asset.meta.boneCount; i++) {
      const key = asset.meta.boneLabels[i],
        parent = asset.meta.parents[i],
        n = new Object3D(),
        head = new Vector3().setFromMatrixPosition(model.reference[i]);
      if (parent < 0) {
        n.position.set(0, -floor * scale, 0);
        this.root = n;
      } else {
        head.sub(new Vector3().setFromMatrixPosition(model.reference[parent]));
        n.position.copy(head.applyQuaternion(C).multiplyScalar(scale));
        this.nodes[asset.meta.boneLabels[parent]].add(n);
      }
      n.name = key;
      this.nodes[key] = n;
      this.frames[key] = new Quaternion().setFromRotationMatrix(model.reference[i]).normalize();
    }
    this.basePosition = this.root.position.clone();
  }
  apply(pose: Pose) {
    for (const [key, n] of Object.entries(this.nodes)) {
      n.quaternion
        .copy(C)
        .multiply(new Quaternion(...(pose.rotations[key] || [0, 0, 0, 1])))
        .multiply(CI);
    }
    this.root.position.copy(this.basePosition).add(new Vector3(...pose.position));
    this.root.updateMatrixWorld(true);
    return this;
  }
  position(key: string) {
    return this.nodes[key].getWorldPosition(new Vector3());
  }
  orientation(key: string) {
    return this.nodes[key]
      .getWorldQuaternion(new Quaternion())
      .multiply(C)
      .multiply(this.frames[key]);
  }
  angles(pose: Pose, key: string) {
    const r = this.frames[key],
      q = r
        .clone()
        .invert()
        .multiply(new Quaternion(...(pose.rotations[key] || [0, 0, 0, 1])))
        .multiply(r);
    const { x, y, z } = new Euler().setFromQuaternion(q, 'XYZ');
    return [x, y, z].map((v) => v / D);
  }
  setAngles(pose: Pose, key: string, angles: number[], limits = true) {
    const original = this.angles(pose, key);
    const ranges = jointLimits(key),
      v = angles.map((x, i) =>
        limits
          ? clamp(x, Math.min(original[i], ranges[i][0]), Math.max(original[i], ranges[i][1]))
          : x,
      ),
      r = this.frames[key];
    const q = r
      .clone()
      .multiply(new Quaternion().setFromEuler(new Euler(v[0] * D, v[1] * D, v[2] * D, 'XYZ')))
      .multiply(r.clone().invert());
    return { ...pose, rotations: { ...pose.rotations, [key]: q.normalize().toArray() } };
  }
  setWorldOrientation(pose: Pose, key: string, world: Quaternion, limits: boolean) {
    const n = this.nodes[key],
      parent = n.parent ? n.parent.getWorldQuaternion(new Quaternion()) : new Quaternion();
    const delta = parent
      .invert()
      .multiply(world)
      .multiply(this.frames[key].clone().invert())
      .multiply(CI);
    const native = CI.clone().multiply(delta).multiply(C);
    const out = { ...pose, rotations: { ...pose.rotations, [key]: native.normalize().toArray() } };
    return limits ? this.setAngles(out, key, this.angles(out, key), true) : out;
  }
  capture(pose: Pose, keys: string[]) {
    const rotations = { ...pose.rotations };
    for (const key of keys)
      rotations[key] = CI.clone()
        .multiply(this.nodes[key].quaternion)
        .multiply(C)
        .normalize()
        .toArray();
    return { ...pose, rotations };
  }
  // Solve only the selected limb; other limbs and root remain exactly unchanged.
  reach(pose: Pose, key: string, target: import('three').Vector3, pole: Vector3 | null = null) {
    const chain = CHAINS[key];
    if (!chain) return pose;
    this.apply(pose);
    const root = this.nodes[chain.root],
      mid = this.nodes[chain.mid],
      tip = this.nodes[key];
    const a = this.position(chain.root),
      b = this.position(chain.mid),
      c = this.position(key),
      goal = target.clone(),
      direction = goal.clone().sub(a);
    // Guard folded, coincident, unreachable and antiparallel targets explicitly.
    const l1 = a.distanceTo(b),
      l2 = b.distanceTo(c),
      min = Math.sqrt(l1 * l1 + l2 * l2 + 2 * l1 * l2 * Math.cos(150 * D)),
      max = (l1 + l2) * 0.9995;
    if (direction.lengthSq() < 1e-10) direction.copy(c).sub(a);
    if (direction.lengthSq() < 1e-10) direction.set(0, -1, 0);
    direction.normalize();
    goal.copy(a).addScaledVector(direction, clamp(target.distanceTo(a), min, max));
    const orientation = tip.getWorldQuaternion(new Quaternion());
    // Explicit stable bend pole from the gesture's starting pose; no iterative feedback.
    solveTwoBoneIK(root, mid, tip, goal, { pole: pole ?? this.bendPole(key), softness: 1 });
    // Preserve hand/foot world orientation while repositioning the limb.
    const pq = mid.getWorldQuaternion(new Quaternion());
    tip.quaternion.copy(pq.invert().multiply(orientation));
    this.root.updateMatrixWorld(true);
    return this.capture(pose, [chain.root, chain.mid, key]);
  }
  bendPole(key: string) {
    const chain = CHAINS[key],
      a = this.position(chain.root),
      b = this.position(chain.mid),
      c = this.position(key),
      dir = c.clone().sub(a).normalize();
    const bend = b.clone().sub(a).addScaledVector(dir, -b.clone().sub(a).dot(dir));
    const bendAngle = b.clone().sub(a).angleTo(c.clone().sub(b));
    // Near extension the measured bend plane is ill-conditioned. Rotate
    // from the reference plane about the limb axis so the pole keeps its
    // radius as the measured bend becomes reliable.
    if (bendAngle < 26 * D) {
      const measured = bend.clone();
      bend.set(0, 0, chain.kind === 'leg' ? 1 : -1).applyQuaternion(this.root.quaternion);
      bend.addScaledVector(dir, -bend.dot(dir));
      if (bend.lengthSq() < 1e-6) bend.set(key.endsWith('.L') ? 1 : -1, 0, 0);
      if (bendAngle > 15 * D) {
        const turn = Math.atan2(dir.dot(bend.clone().cross(measured)), bend.dot(measured));
        bend.applyAxisAngle(dir, turn * MathUtils.smoothstep(bendAngle, 15 * D, 26 * D));
      }
    }
    return a
      .clone()
      .addScaledVector(dir, a.distanceTo(b) * 0.45)
      .add(bend.normalize().multiplyScalar(0.5));
  }
}
export function jointLimits(key: string) {
  if (key === 'root')
    return [
      [-180, 180],
      [-180, 180],
      [-180, 180],
    ];
  if (key.startsWith('spine'))
    return [
      [-30, 40],
      [-30, 30],
      [-30, 30],
    ];
  if (key.startsWith('neck') || key === 'head')
    return [
      [-50, 60],
      [-70, 70],
      [-40, 40],
    ];
  if (key.startsWith('clavicle'))
    return [
      [-35, 35],
      [-35, 35],
      [-40, 40],
    ];
  if (key.startsWith('lowerleg'))
    return [
      [-5, 150],
      [-15, 15],
      [-15, 15],
    ];
  if (key.startsWith('lowerarm'))
    return [
      [-40, 150],
      [-90, 90],
      [-35, 35],
    ];
  if (key.startsWith('wrist'))
    return [
      [-85, 85],
      [-90, 90],
      [-40, 40],
    ];
  if (key.startsWith('foot'))
    return [
      [-55, 65],
      [-35, 35],
      [-30, 30],
    ];
  if (key.startsWith('finger'))
    return [
      [-20, 100],
      [-25, 25],
      [-35, 35],
    ];
  return [
    [-170, 170],
    [-120, 120],
    [-170, 170],
  ];
}
export function handPose(rig: Rig, pose: Pose, side: string, preset: string) {
  let out = pose;
  const choices: Record<string, number[]> = {
    open: [0, 0, 0, 0, 0],
    hanging: [0.08, 0.06, 0.09, 0.12, 0.15],
    relaxed: [0.15, 0.2, 0.28, 0.34, 0.4],
    fist: [0.38, 0.72, 0.74, 0.75, 0.76],
    point: [0.34, 0, 0.69, 0.73, 0.75],
  };
  const curls = choices[preset];
  // A resting hand gathers its fingers. The rig's neutral hand is spread.
  const gather = preset === 'hanging' || preset === 'relaxed' ? [-14, -12, -1, 5, 6] : [];
  for (let f = 1; f <= 5; f++)
    out = setFingerCurl(rig, out, side, f, curls[f - 1], gather.at(f - 1));
  return out;
}
export function setFingerCurl(
  rig: Rig,
  pose: Pose,
  side: string,
  finger: number,
  value: number,
  gather = 0,
) {
  let out = pose;
  for (let j = 1; j <= 3; j++) {
    const key = `finger${finger}-${j}.${side}`,
      angles = rig.angles(out, key);
    angles[0] = value * (finger === 1 ? [35, 50, 60] : [63, 85, 55])[j - 1];
    angles[1] = 0;
    angles[2] = j === 1 ? gather : 0;
    out = rig.setAngles(out, key, angles, false);
  }
  return out;
}
