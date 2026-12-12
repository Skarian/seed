import { surface } from './surface.ts';
import { smoothFolds, relaxSkin } from './strain.ts';
import type { Rig, Pose, Shape } from './types.ts';
import { Vector3, Quaternion } from 'three';
import { evaluatePose, handPose } from './character/posing.ts';

// A wrist pivot lies above the bearing surface. Reorient the hand from its
// metacarpals, then measure the actual underside to set the palm height.
function flattenHand(rig: Rig, pose: Pose, side: string, forward: Vector3, normal: Vector3) {
  const key = 'wrist.' + side;
  const sign = side === 'L' ? 1 : -1;
  rig.apply(pose);
  const finger = (n: number) => rig.position('finger' + n + '-1.' + side);
  const direction = finger(3).sub(rig.position(key)).normalize();

  const swing = new Quaternion().setFromUnitVectors(direction, forward);
  const across = finger(2).sub(finger(5)).applyQuaternion(swing);
  across.addScaledVector(forward, -across.dot(forward)).normalize();
  const axis = normal.cross(forward).multiplyScalar(sign).normalize();
  const twist = Math.atan2(across.clone().cross(axis).dot(forward), across.dot(axis));
  const rotation = new Quaternion().setFromAxisAngle(forward, twist).multiply(swing);
  return rig.setWorldOrientation(pose, key, rotation.multiply(rig.orientation(key)), false);
}

export function palmOnSeat(rig: Rig, pose: Pose, side: string, seat: number) {
  const { prepared } = rig;
  const { asset } = prepared;
  const sign = side === 'L' ? 1 : -1;
  const key = 'wrist.' + side;
  const size = prepared.model.settings.height / 170;
  rig.apply(pose);
  const root = rig.position('root');
  const target = new Vector3(
    root.x +
      sign *
        (0.31 +
          0.063 * prepared.model.settings.adipose +
          0.028 * prepared.model.settings.lowerFold) *
        size,
    seat + 0.032 * size,
    root.z - 0.08 * size,
  );
  const shoulder = rig.position('upperarm01.' + side),
    elbow = rig.position('lowerarm01.' + side);
  const reach = (shoulder.distanceTo(elbow) + elbow.distanceTo(rig.position(key))) * 0.995;
  const horizontal = target.clone().sub(shoulder).setY(0);
  const maxAcross = Math.sqrt(
    Math.max(0, reach * reach - (target.y - shoulder.y - 0.01 * size) ** 2),
  );
  horizontal.clampLength(0, maxAcross);
  target.x = shoulder.x + horizontal.x;
  target.z = shoulder.z + horizontal.z;
  const pole = target
    .clone()
    .add(new Vector3(sign * (0.062 + 0.14 * prepared.model.settings.adipose), 0.22, -0.33));
  const open = handPose(rig, pose, side, 'open');
  const flat = flattenHand(
    rig,
    rig.reach(open, key, target, pole),
    side,
    new Vector3(0.25 * sign, 0.082, 0.97).normalize(),
    new Vector3(0, -1, 0),
  );
  const placed = rig.setAngles(flat, 'finger1-1.' + side, [-16, 21 * sign, -sign * 9], false);
  const { vertices } = evaluatePose(prepared, placed);
  smoothFolds(vertices, asset);
  relaxSkin(vertices, prepared);
  let bottom = Infinity;
  for (let i = 0; i < asset.meta.vertexCount; i++) {
    const label = asset.dominant[i];
    if (!label.endsWith(side) || !/^(wrist|metacarpal|finger)/.test(label)) continue;
    bottom = Math.min(bottom, vertices[i * 3 + 1]);
  }
  target.y += seat - bottom;
  return rig.reach(placed, key, target, pole);
}

export function meetPalm(rig: Rig, pose: Pose, sign: number, height: number) {
  const side = sign > 0 ? 'L' : 'R',
    key = 'wrist.' + side;
  const ready = handPose(rig, pose, side, 'open');
  rig.apply(ready);
  const shoulder = rig.position('upperarm01.' + side);
  const elbow = rig.position('lowerarm01.' + side);
  const length = shoulder.distanceTo(elbow) + elbow.distanceTo(rig.position(key));
  const reach = Math.sqrt(Math.max(0.018, (length * 0.94) ** 2 - (height - shoulder.y) ** 2));
  const dx = reach * 0.82;
  const dz = reach * 0.57;
  ready.position = [-sign * (dx + 0.029) - shoulder.x, pose.position[1], -dz - shoulder.z];
  const goal = new Vector3(-sign * 0.029, height, 0);
  const pole = new Vector3(-sign * 0.29, height - 0.42, -0.16);
  const raised = rig.reach(ready, key, goal, pole);
  const flat = flattenHand(
    rig,
    raised,
    side,
    new Vector3(-0.088 * sign, 1, 0).normalize(),
    new Vector3(sign, 0, 0),
  );
  const aligned = rig.setAngles(flat, 'finger1-1.' + side, [-16, 21 * sign, -sign * 9], false);
  const { vertices } = evaluatePose(rig.prepared, aligned);
  let outer = -Infinity;
  for (const [i, label] of rig.prepared.asset.dominant.entries()) {
    if (label.endsWith(side) && /^(wrist|metacarpal|finger)/.test(label))
      outer = Math.max(outer, vertices[3 * i] * sign);
  }
  aligned.position[0] -= sign * (outer - 0.0014);
  return aligned;
}

// Settle a supine figure through the skeleton. Measure the skin again
// after each sweep since differences in build change the support heights.
export function recline(rig: Rig, start: Pose, mask: Float32Array, s: Shape) {
  const { prepared } = rig;
  const size = s.height / 170;
  let pose = start;
  const axis = new Vector3(1, 0, 0);
  for (let pass = 0; pass <= 5; pass++) {
    const { vertices: v } = surface(prepared, rig, pose, mask, s, false);
    let low = Infinity,
      base = Infinity,
      back = Infinity,
      skull = Infinity;
    const hand = [Infinity, Infinity],
      heel = hand.slice(),
      arm = hand.slice();
    for (const [i, name] of prepared.asset.dominant.entries()) {
      const h = v[3 * i + 1],
        side = Number(name.endsWith('L'));
      low = Math.min(low, h);
      if (/^(pelvis|root|upperleg)/.test(name)) base = Math.min(base, h);
      if (name.startsWith('spine') && prepared.asset.chart[3 * i + 1] > 0.25)
        back = Math.min(back, h);
      if (name === 'head') skull = Math.min(skull, h);
      if (name.startsWith('foot')) heel[side] = Math.min(heel[side], h);
      if (/^(finger|metacarpal|wrist)/.test(name)) hand[side] = Math.min(hand[side], h);
      if (/^(lowerarm|upperarm02)/.test(name)) arm[side] = Math.min(arm[side], h);
    }
    if (pass === 5) {
      pose.position[1] -= low;
      break;
    }
    function tip(key: string, radians: number, about = axis) {
      rig.apply(pose);
      const turn = new Quaternion().setFromAxisAngle(
        about,
        Math.min(0.18, Math.max(-0.18, radians / size)),
      );
      pose = rig.setWorldOrientation(pose, key, turn.multiply(rig.orientation(key)), false);
    }
    tip('spine05', (base - back) / 0.45);
    tip('neck01', (back - skull) / 0.24);
    for (const [j, side] of ['R', 'L'].entries()) {
      tip('upperleg01.' + side, (heel[j] - base) / (j ? 0.55 : 0.82));
      rig.apply(pose);
      const elbow = rig.position('lowerarm01.' + side);
      const lever = elbow
        .clone()
        .sub(rig.position('upperarm01.' + side))
        .setY(0);
      const distal = rig
        .position('finger3-1.' + side)
        .sub(elbow)
        .setY(0);
      const lift = arm[j] - back;
      const up = new Vector3(0, 1, 0);
      const travel = (lift * lever.dot(distal)) / Math.max(0.002, lever.lengthSq());
      tip(
        'upperarm01.' + side,
        (size * lift) / Math.max(0.08, lever.length()),
        up.clone().cross(lever).normalize(),
      );
      tip(
        'lowerarm01.' + side,
        (size * (hand[j] - arm[j] - travel)) / Math.max(0.12, distal.length()),
        up.cross(distal).normalize(),
      );
    }
  }
  return pose;
}

// Find the local crest of the thigh along the reach of the resting hand.
export function palmOnThigh(rig: Rig, pose: Pose, v: Float32Array) {
  const { prepared } = rig;
  const size = prepared.model.settings.height / 170;
  rig.apply(pose);
  const hip = rig.position('upperleg01.L'),
    knee = rig.position('lowerleg01.L');
  const target = hip.lerp(knee, 0.67);
  const key = 'wrist.L';
  const shoulder = rig.position('upperarm01.L');
  const elbow = rig.position('lowerarm01.L');
  const length = shoulder.distanceTo(elbow) + elbow.distanceTo(rig.position(key));
  let high = target.y;
  for (const [i, name] of prepared.asset.dominant.entries()) {
    if (!name.startsWith('upperleg') || !name.endsWith('L')) continue;
    const dx = v[3 * i] - target.x,
      dz = v[3 * i + 2] - target.z;
    high = Math.max(high, v[3 * i + 1] - (dx * dx + dz * dz) / (0.17 * size));
  }
  target.y = high + (0.025 + 0.011 * prepared.model.settings.adipose) * size;
  const bulk = prepared.model.settings.adipose;
  target.x += (0.024 + 0.04 * bulk) * size;
  const pole = target
    .clone()
    .add(new Vector3(0.16 + bulk * 0.26, 0.05, -0.31 + 0.17 * bulk).multiplyScalar(size));
  const desired = target
    .clone()
    .sub(shoulder)
    .clampLength(0, length * 0.976)
    .add(shoulder);
  const placed = rig.reach(handPose(rig, pose, 'L', 'open'), key, desired, pole);
  const forward = knee
    .clone()
    .sub(target)
    .setY(-0.026 * size)
    .normalize();
  const flat = flattenHand(rig, placed, 'L', forward, new Vector3(-0.27, -1, 0).normalize());
  const { vertices } = evaluatePose(prepared, flat);
  const thigh: number[] = [];
  for (const [i, n] of prepared.asset.dominant.entries()) {
    if (n.endsWith('L') && n.startsWith('upperleg') && v[i * 3 + 2] > knee.z - 0.24 * size)
      thigh.push(i * 3);
  }
  let gap = 0.016 * size;
  for (const [i, n] of prepared.asset.dominant.entries()) {
    if (!n.endsWith('L') || !/^(metacarpal|wrist|finger)/.test(n)) continue;
    for (const a of thigh) {
      const dx = vertices[3 * i] - v[a],
        dz = vertices[3 * i + 2] - v[a + 2];
      gap = Math.min(gap, vertices[3 * i + 1] - v[a + 1] + (dx * dx + dz * dz) / (0.051 * size));
    }
  }
  desired.y += 0.003 * size - Math.max(-0.017 * size, gap);
  return rig.reach(flat, key, desired, pole);
}
