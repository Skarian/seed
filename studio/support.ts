import { smoothFolds, relaxSkin } from './strain.ts';
import type { Rig, Pose } from './types.ts';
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
    root.x + sign * (0.31 + 0.044 * prepared.model.settings.adipose) * size,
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
    new Vector3(0.25 * sign, 0.112, 0.97).normalize(),
    new Vector3(0, -1, 0),
  );
  const placed = rig.setAngles(flat, 'finger1-1.' + side, [0, 0, -sign * 28], false);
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
  const aligned = rig.setAngles(flat, 'finger1-1.' + side, [0, 0, -sign * 28], false);
  const { vertices } = evaluatePose(rig.prepared, aligned);
  let outer = -Infinity;
  for (const [i, label] of rig.prepared.asset.dominant.entries()) {
    if (label.endsWith(side) && /^(wrist|metacarpal|finger)/.test(label))
      outer = Math.max(outer, vertices[3 * i] * sign);
  }
  aligned.position[0] -= sign * (outer - 0.0014);
  return aligned;
}
