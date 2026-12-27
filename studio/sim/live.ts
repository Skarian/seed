import { Quaternion, Vector3 } from 'three';
import type { Asset, Pose, Shape } from '../types.ts';
import { prepare } from '../cast.ts';
import { presetPose } from '../character/posing.ts';
import { surface } from '../surface.ts';
import { bindSkin, skinPoints } from './skin.ts';
import { growFlesh } from './flesh.ts';
import { settleFlesh, stepFlesh } from './solver.ts';
import type { Flesh } from './flesh.ts';
import { buildRagdoll, stepRagdoll, makeBall } from './ragdoll.ts';
import type { Drive } from './ragdoll.ts';
import { contacts } from './contact.ts';

export type Clip = {
  rate: number;
  joints: string[];
  hands: Record<string, number[]>;
  position: number[];
  rotation: number[];
};
export type Live = ReturnType<typeof createLive>;

const q = new Quaternion(),
  r = new Quaternion();
export function samplePose(clip: Clip, time: number, height: number): Pose {
  const count = clip.position.length / 3;
  const at = Math.max(0, Math.min(count - 1.001, time * clip.rate)),
    i = Math.floor(at),
    f = at - i,
    stride = clip.joints.length * 4;
  const rotations: Record<string, number[]> = { ...clip.hands };
  for (const [j, key] of clip.joints.entries()) {
    const k = i * stride + 4 * j;
    q.fromArray(clip.rotation, k).normalize();
    r.fromArray(clip.rotation, k + stride).normalize();
    rotations[key] = q.slerp(r, f).toArray();
  }
  const position = [0, 1, 2].map(
    (k) => (clip.position[3 * i + k] * (1 - f) + clip.position[3 * i + 3 + k] * f) * (height / 100),
  );
  return { version: 1, rotations, position };
}

// Which simulated body carries each bone, and how far along a shared chain.
function carrier(key: string): [string, string, number] {
  const side = key.slice(-2);
  if (/^(finger|metacarpal|wrist)/.test(key)) return ['wrist' + side, '', 0];
  if (/^(foot|toe)/.test(key)) return ['foot' + side, '', 0];
  if (/^(upperarm|lowerarm|upperleg|lowerleg)/.test(key))
    return [key.slice(0, 8) + '01' + side, '', 0];
  if (key === 'spine05') return ['root', 'spine04', 0.6];
  if (key === 'spine04') return ['spine04', '', 0];
  if (key === 'spine03') return ['spine04', 'spine01', 0.55];
  if (/^(spine|clavicle|shoulder)/.test(key)) return ['spine01', '', 0];
  if (key.startsWith('neck')) return ['spine01', 'head', 0.25 * Number(key[5])];
  return /^(head|eye)/.test(key) ? ['head', '', 0] : ['root', '', 0];
}

export function createLive(asset: Asset, shape: Shape) {
  const { prepared, mask, rig } = prepare(asset, { shape });
  const standing = presetPose();
  rig.apply(standing);
  // Freeze the finished standing sculpt. Physics starts from it, stress free.
  const sculpt = surface(prepared, rig, standing, mask, shape, false);
  rig.apply(standing);
  const skin = bindSkin(prepared, rig);
  const flesh = growFlesh(
    asset,
    shape,
    sculpt.vertices,
    mask,
    prepared.chestProfile,
    ['upperleg01.L', 'upperleg01.R', 'upperarm01.L', 'upperarm01.R'].map((key) =>
      rig.position(key),
    ),
  );
  let volume = 0;
  const { triangles } = asset.arrays,
    s = sculpt.vertices;
  for (let i = 0; i < triangles.length; i += 3) {
    const a = 3 * triangles[i],
      b = 3 * triangles[i + 1],
      c = 3 * triangles[i + 2];
    volume +=
      (s[a] * (s[b + 1] * s[c + 2] - s[b + 2] * s[c + 1]) +
        s[a + 1] * (s[b + 2] * s[c] - s[b] * s[c + 2]) +
        s[a + 2] * (s[b] * s[c + 1] - s[b + 1] * s[c])) /
      6;
  }
  const doll = buildRagdoll(rig, flesh, Math.abs(volume), s, asset.dominant);
  const bones = asset.meta.boneLabels.map((key) => ({
    node: rig.nodes[key],
    bind: rig.nodes[key].getWorldQuaternion(new Quaternion()),
    link: carrier(key),
    goal: new Quaternion(),
  }));
  const pivot = rig.position('root').sub(doll.bodies[0].p);
  const bind = Float64Array.from(sculpt.vertices);
  const collide = contacts(asset, flesh);
  const control: Drive = { tone: 1, assist: 3 };
  const vertices = new Float32Array(sculpt.vertices.length);
  let fresh = true;

  // Point every muscle at a pose. Velocities come from the pose's own motion.
  function aim(pose: Pose, dt: number) {
    rig.apply(pose);
    for (const bone of bones) bone.node.getWorldQuaternion(bone.goal);
    for (const body of doll.bodies) {
      const bone = bones[prepared.index[body.key]];
      q.copy(bone.goal).multiply(r.copy(bone.bind).conjugate());
      if (fresh) body.goalSpin.set(0, 0, 0);
      else {
        r.copy(body.goal).conjugate().premultiply(q);
        body.goalSpin.set(r.x, r.y, r.z).multiplyScalar((r.w < 0 ? -2 : 2) / dt);
      }
      body.goal.copy(q);
    }
    for (const body of doll.bodies) body.homeSpeed.copy(body.home);
    const [pelvis] = doll.bodies;
    pelvis.home.copy(rig.position('root')).sub(pivot.clone().applyQuaternion(pelvis.goal));
    for (const { a, b, ra, rb } of doll.joints)
      b.home
        .copy(a.home)
        .add(ra.clone().applyQuaternion(a.goal))
        .sub(rb.clone().applyQuaternion(b.goal));
    for (const { home, homeSpeed } of doll.bodies)
      if (fresh) homeSpeed.set(0, 0, 0);
      else homeSpeed.subVectors(home, homeSpeed).divideScalar(dt);
  }
  // Drop the bodies exactly onto the aimed pose.
  function teleport() {
    for (const body of doll.bodies) {
      body.p.copy(body.home);
      body.v.copy(body.homeSpeed);
      body.q.copy(body.goal);
      body.w.copy(body.goalSpin);
    }
  }
  // Write the simulated bodies back onto all 104 bones.
  function pull() {
    const world = new Quaternion();
    for (const { node, goal, link } of bones) {
      const [first, second, mix] = link;
      const body = doll.find(first);
      q.copy(body.q).multiply(r.copy(body.goal).conjugate());
      if (second) {
        const next = doll.find(second);
        world.copy(next.q).multiply(r.copy(next.goal).conjugate());
        q.slerp(world, mix);
      }
      world.copy(q).multiply(goal);
      if (node.parent) world.premultiply(node.parent.getWorldQuaternion(r).conjugate());
      node.quaternion.copy(world);
      node.updateMatrixWorld(true);
    }
    const [pelvis] = doll.bodies;
    rig.root.position.copy(pelvis.p).add(pivot.clone().applyQuaternion(pelvis.q));
    rig.root.updateMatrixWorld(true);
  }
  function present() {
    skinPoints(skin, bind, null, vertices);
    for (let i = 0; i < flesh.n; i++)
      for (let k = 0; k < 3; k++) vertices[3 * flesh.owner[i] + k] = flesh.x[3 * i + k];
    // Hands, feet and head follow bone. Flatten what little sinks into the floor.
    for (let i = 1; i < vertices.length; i += 3) if (vertices[i] < 0) vertices[i] = 0;
  }
  return {
    rig,
    skin,
    flesh,
    doll,
    control,
    vertices,
    prepared,
    settings: { ...sculpt.settings, gluteSoft: shape.gluteSoft },
    // `next` is the pose 1/60 s later and gives the figure its running start.
    reset(pose: Pose, next = pose) {
      fresh = true;
      aim(pose, 1);
      fresh = false;
      aim(next, 1 / 60);
      teleport();
      pull();
      skin.read();
      settleFlesh(flesh, skin);
      doll.balls.length = 0;
      // Let the tissue find its loaded shape before the clock starts.
      for (let i = 0; i < 12; i++) {
        stepFlesh(flesh, skin, 1 / 60, 8);
        flesh.v.fill(0);
      }
      const speed = doll.bodies[0].homeSpeed.toArray();
      for (let i = 0; i < flesh.v.length; i++) flesh.v[i] = speed[i % 3];
      present();
    },
    step(pose: Pose, dt: number, substeps: number) {
      aim(pose, dt);
      stepRagdoll(doll, control, dt, substeps + 4);
      pull();
      skin.read();
      skinPoints(skin, bind, null, vertices);
      collide.prepare(flesh, vertices);
      stepFlesh(flesh, skin, dt, substeps, (body: Flesh, h: number) =>
        collide.solve(body, doll, h),
      );
      present();
    },
    // Read the simulated body back as an editable pose.
    capture(): Pose {
      const { rotations } = rig.capture(standing, asset.meta.boneLabels);
      return {
        version: 1,
        rotations,
        position: rig.root.position.clone().sub(rig.basePosition).toArray(),
      };
    },
    holding: (bone: string) => doll.find(carrier(bone)[0]),
    throwBall(from: Vector3, velocity: Vector3, radius: number, mass: number) {
      if (doll.balls.length > 5) doll.balls.shift();
      doll.balls.push(makeBall(from, velocity, radius, mass));
    },
  };
}
