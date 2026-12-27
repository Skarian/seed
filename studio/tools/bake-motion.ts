import fs from 'node:fs';
import { BVHLoader } from 'three/examples/jsm/loaders/BVHLoader.js';
import { Vector3 as V, Quaternion as Q, AnimationMixer, LoopOnce, Matrix4, MathUtils } from 'three';
import { asset } from '../tests/model.ts';
import { prepare } from '../cast.ts';
import { defaults } from '../panel.ts';
import { handPose } from '../character/posing.ts';

// Bake the CMU recordings in .local to compact joint tracks. Run from the
// repository root as `node studio/tools/bake-motion.ts`.
const readClip = (name: string) => {
  const { skeleton, clip } = new BVHLoader().parse(
    fs.readFileSync('.local/' + name + '.bvh', 'utf8').replace(/^\uFEFF/, ''),
  );
  const root = skeleton.bones[0],
    m = new AnimationMixer(root),
    action = m.clipAction(clip);
  action.setLoop(LoopOnce, 1);
  action.clampWhenFinished = true;
  action.play();
  const at = (i: number) => {
    m.setTime(i / 120);
    root.updateMatrixWorld(true);
  };
  const bone = (k: string) => {
    const joint = skeleton.getBoneByName(k);
    if (!joint) throw Error('Missing joint ' + k);
    return joint;
  };
  const p = (k: string) => bone(k).getWorldPosition(new V());
  return { p, at, skeleton, bone };
};

const getBasis = (x: V, y: V) => {
  x.normalize();
  const z = new V().crossVectors(x, y).normalize();
  return new Q().setFromRotationMatrix(new Matrix4().makeBasis(x, z.clone().cross(x), z));
};

function retarget(
  rig: ReturnType<typeof prepare>['rig'],
  shape: Record<string, number>,
  name: string,
  n: string,
  start: number,
  end: number,
  turn: number,
) {
  const raw = { version: 1, rotations: {}, position: [0, 0, 0] };
  rig.apply(raw);
  const rest = (k: string) => rig.position(k);
  const Y = new V(0, 1, 0),
    X = new V(1, 0, 0);
  const world = (k: string) => rig.nodes[k].getWorldQuaternion(new Q());
  const length =
    rest('upperleg01.L').distanceTo(rest('lowerleg01.L')) +
    rest('lowerleg01.L').distanceTo(rest('foot.L'));
  const grounded = name === 'squat' || name === 'fall';
  const grip = name === 'run' ? 'fist' : 'relaxed';
  const base = handPose(rig, handPose(rig, raw, 'L', grip), 'R', grip);
  const { at, p, skeleton, bone } = readClip(n);

  const orient = new Q().setFromAxisAngle(Y, turn);
  const get = (k: string) => p(k).applyQuaternion(orient);
  at(4);
  const distance = (a: string, b: string) => get(a).distanceTo(get(b));
  const scale = length / (distance('LeftUpLeg', 'LeftLeg') + distance('LeftLeg', 'LeftFoot'));
  const center = () => get('LeftUpLeg').lerp(get('RightUpLeg'), 0.5);
  const origin = center().setY(0);
  const first = grounded ? start - 90 : 1;
  const poses = Array.from({ length: end - first }, (_, index) => {
    const i = first + index;
    at(i);
    rig.apply(base);
    const rotate = (k: string, q: Q) => {
      const a = rig.nodes[k];
      a.quaternion.copy((a.parent?.getWorldQuaternion(new Q()) ?? new Q()).invert().multiply(q));
      a.updateMatrixWorld(true);
    };
    const aim = (k: string, child: string, target: V) => {
      const q = new Q().setFromUnitVectors(
        rest(child).sub(rest(k)).normalize(),
        target.normalize(),
      );
      rotate(k, q.multiply(world(k)));
    };
    const hips = orient.clone().multiply(skeleton.bones[0].quaternion);
    rotate('root', hips);
    const up = get('Neck1').sub(center());
    const chest = getBasis(get('LeftArm').sub(get('RightArm')), up);
    rotate('spine05', hips.clone().slerp(chest, 0.32));
    rotate('spine03', hips.clone().slerp(chest, 0.7));
    rotate('spine01', chest);
    rotate(
      'neck01',
      chest.clone().slerp(orient.clone().multiply(bone('Head').getWorldQuaternion(new Q())), 0.68),
    );
    for (const [s, k] of [
      ['.L', 'Left'],
      ['.R', 'Right'],
    ]) {
      const dir = (a: string, b: string) => get(k + b).sub(get(k + a));
      aim('upperleg01' + s, 'lowerleg01' + s, dir('UpLeg', 'Leg'));
      aim('lowerleg01' + s, 'foot' + s, dir('Leg', 'Foot'));
      const foot = dir('Foot', 'ToeBase').normalize();
      // BVH offsets share the bind frame. Carry the bind ankle's transverse
      // axis through recorded roll, even when the toes pass through vertical.
      const ankle = bone(k + 'Foot');
      const side = bone(k + 'ToeBase')
        .position.clone()
        .cross(ankle.position)
        .normalize()
        .applyQuaternion(ankle.getWorldQuaternion(new Q()))
        .applyQuaternion(orient);
      const q = getBasis(side, foot.clone().cross(side));
      rotate('foot' + s, q.multiply(new Q().setFromAxisAngle(X, -0.28)));
      const v = dir('Arm', 'ForeArm'),
        w = dir('ForeArm', 'Hand');
      const outward = s === '.L' ? 1 : -1;
      v.x += outward * 0.2;
      // Keep a hanging upper arm outside the ribs in the torso frame.
      v.applyQuaternion(chest.clone().invert()).normalize();
      const room = 0.2 + 0.06 * shape.muscle + 0.18 * (shape.adipose + Math.max(0, shape.arms));
      v.x += outward * Math.max(0, room - outward * v.x) * MathUtils.smoothstep(-v.y, 0.69, 0.84);
      aim('upperarm01' + s, 'lowerarm01' + s, v.applyQuaternion(chest));
      aim('lowerarm01' + s, 'wrist' + s, w);
      const pivot = rest('upperarm01' + s);
      const upper = 'upperarm01' + s;
      for (let pass = 0; pass < 3; pass++) {
        let correction = 0;
        for (const digit of ['wrist', 'finger3-1', 'finger2-3', 'finger4-3']) {
          const pt = rest(digit + s),
            local = pt.clone().sub(rest('root')).applyQuaternion(hips.clone().invert());
          const high = Math.min(1, Math.max(0, (local.y - 0.12) / 0.15));
          const xrad = ((0.253 - 0.026 * high) * shape.height) / 165;
          const zrad = ((0.215 + 0.072 * high) * shape.height) / 165;
          const goal = xrad * Math.sqrt(Math.max(0, 1 - ((local.z - 0.036) / zrad) ** 2));
          correction = Math.max(
            correction,
            Math.min(0.09, goal - local.x * outward) *
              Math.min(1, Math.max(0, (0.55 - local.y) / 0.1)),
          );
        }
        if (correction < 0.001) break;
        const wrist = rest('wrist' + s).sub(pivot);
        rotate(
          upper,
          new Q()
            .setFromUnitVectors(
              wrist.clone().normalize(),
              wrist.add(new V(outward * correction, 0, 0)).normalize(),
            )
            .multiply(world(upper)),
        );
      }
    }
    let pose = rig.capture(base, [
      'root',
      'spine05',
      'spine03',
      'spine01',
      'neck01',
      ...['.L', '.R'].flatMap((s) =>
        ['upperleg01', 'lowerleg01', 'foot', 'upperarm01', 'lowerarm01'].map((x) => x + s),
      ),
    ]);
    const pos = center()
      .sub(origin)
      .multiplyScalar(scale)
      .sub(rig.position('upperleg01.L').lerp(rig.position('upperleg01.R'), 0.5));
    pose.position = pos.toArray();
    if (name === 'squat' && i >= start + 32) {
      const mix = Math.min(1, (i - start - 32) / 35);
      rig.apply(pose);
      for (const s of ['.L', '.R']) {
        const key = 'foot' + s;
        const current = rest(key);
        const locked = new V(
          ((s === '.L' ? 0.1 : -0.235) * shape.height) / 165,
          (0.084 * shape.height) / 165,
          (-0.085 * shape.height) / 165,
        );
        const goal = current.clone().lerp(locked, mix * mix * (3 - 2 * mix));
        const pole = rest('lowerleg01' + s);
        pose = rig.reach(pose, key, goal, pole);
        rig.apply(pose);
      }
    }

    // Check the exported local rotations after IK. A flipped roll can
    // preserve every recorded ankle and toe position.
    rig.apply(pose);
    for (const [key, source] of [
      ['foot.L', 'Left'],
      ['foot.R', 'Right'],
    ]) {
      const ankle = bone(source + 'Foot');
      const bind = world(key)
        .premultiply(orient.clone().invert())
        .premultiply(ankle.getWorldQuaternion(new Q()).invert());
      const lateral = X.clone().applyQuaternion(bind);
      const toe = bone(source + 'ToeBase')
        .position.clone()
        .normalize();
      const forward = new V(0, 0, 1).applyAxisAngle(X, 0.28).applyQuaternion(bind);
      if (!(
        forward.distanceTo(toe) < 1e-4 &&
        lateral.dot(toe.cross(ankle.position).normalize()) > 0.999999
      )) {
        throw Error(`Lost recorded foot orientation in ${name} at ${i} on ${key}`);
      }
    }
    return pose;
  });
  return { poses, base, offset: start - first };
}

const shape = { ...defaults, gender: 0.5, muscle: 0.5, weight: 0.5, height: 170 };
const { rig } = prepare(asset, { shape });
const RATE = 40;
const clips = [
  ['squat', '13_30', 1410, 1710, 0],
  ['fall', '90_17', 244, 556, 0],
  ['jump', '143_06', 52, 364, Math.PI],
  ['run', '09_01', 5, 145, 0],
  ['leap', '118_20', 131, 431, 0],
] as const;
const out: Record<string, unknown> = {};
for (const [name, file, start, end, turn] of clips) {
  const { poses, base, offset } = retarget(rig, shape, name, file, start, end, turn);
  let frames = poses.slice(offset).filter((_, i) => i % (120 / RATE) === 0);
  const joints = Object.keys(frames[0].rotations).filter((k) => !/^(finger|metacarpal)/.test(k));
  if (name === 'run') {
    // Cut one full stride where the two ends match best, so it can loop.
    const apart = (a: number, b: number) =>
      joints.reduce(
        (sum, k) =>
          sum +
          1 -
          Math.abs(new Q(...frames[a].rotations[k]).dot(new Q(...frames[b].rotations[k]))),
        Math.abs(frames[a].position[1] - frames[b].position[1]),
      );
    let best = [0, 0, Infinity];
    for (let a = 2; a < frames.length; a++)
      for (let b = a + 0.55 * RATE; b < Math.min(frames.length, a + 0.9 * RATE); b++) {
        const score = apart(a, b);
        if (score < best[2]) best = [a, b, score];
      }
    frames = frames.slice(best[0], best[1] + 1);
    // Spread the small mismatch over the stride so the last frame is the first.
    const last = frames.length - 1;
    const drop = frames[0].position[1] - frames[last].position[1];
    const gaps = joints.map((k) => {
      const gap = new Q(...frames[0].rotations[k]).multiply(
        new Q(...frames[last].rotations[k]).invert(),
      );
      return gap.w < 0 ? new Q(-gap.x, -gap.y, -gap.z, -gap.w) : gap;
    });
    for (const [i, frame] of frames.entries()) {
      frame.position[1] += (drop * i) / last;
      for (const [j, k] of joints.entries())
        frame.rotations[k] = new Q()
          .slerp(gaps[j], i / last)
          .multiply(new Q(...frame.rotations[k]))
          .toArray();
    }
  }
  out[name] = {
    rate: RATE,
    joints,
    hands: Object.fromEntries(
      Object.entries(base.rotations)
        .filter(([k]) => /^(finger|metacarpal)/.test(k))
        .map(([k, q]) => [k, q.map((x) => Math.round(x * 1e4) / 1e4)]),
    ),
    // Leg lengths, so any build can cover the same number of strides.
    position: frames.flatMap((p) => p.position.map((x) => Math.round((x / 1.7) * 1e4) / 1e4)),
    rotation: frames.flatMap((p) =>
      joints.flatMap((k) => p.rotations[k].map((x) => Math.round(x * 8191))),
    ),
  };
}
fs.writeFileSync('studio/public/character/motion.json', JSON.stringify(out));
