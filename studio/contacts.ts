import type { Prepared, Evaluated, Rig, Pose, Pins } from './types.ts';
import { Vector3, Quaternion } from 'three';
import { CHAINS, evaluatePose } from './character/posing.ts';

export function fitPins(rig: Rig, pose: Pose, pins: Pins) {
  const entries = Object.entries(pins);
  if (!entries.length) return pose;
  rig.apply(pose);
  const shift = new Vector3();
  const reach = entries.map(([key, point]) => {
    const chain = CHAINS[key],
      start = rig.position(chain.root),
      middle = rig.position(chain.mid);
    const length = start.distanceTo(middle) + middle.distanceTo(rig.position(key));
    return {
      key,
      start,
      target: new Vector3(...point),
      radius: length * 0.9995,
      pole: rig.bendPole(key),
    };
  });
  for (let pass = 0; pass < 6; pass++) {
    for (const { start, target, radius } of reach) {
      const gap = target.clone().sub(start).sub(shift);
      if (gap.length() > radius) shift.add(gap.setLength(gap.length() - radius));
    }
  }
  let result: Pose = { ...pose, position: shift.add(new Vector3(...pose.position)).toArray() };
  for (const { key, target, pole } of reach) result = rig.reach(result, key, target, pole);
  return result;
}

export function plantFeet(rig: Rig, pose: Pose, sides = ['L', 'R']) {
  const { asset } = rig.prepared;
  const result = evaluatePose(rig.prepared, pose);
  rig.apply(pose);
  const lowest: Record<string, number> = { L: Infinity, R: Infinity };

  for (let i = 0; i < asset.meta.vertexCount; i++) {
    const name = asset.dominant[i];
    if (!name.startsWith('foot') && !name.startsWith('toe')) continue;
    const side = name.slice(-1);
    lowest[side] = Math.min(lowest[side], result.vertices[i * 3 + 1]);
  }
  const contacts: Pins = {};
  for (const side of sides) {
    const key = 'foot.' + side;
    const location = rig.position(key);
    location.y -= lowest[side];
    contacts[key] = location.toArray();
  }
  return fitPins(rig, pose, contacts);
}

// A set of fitted horizontal sections follows pelvis, abdomen and ribcage.
// A dragged arm may slide around these sections instead of crossing the torso.
export function torsoSections(prepared: Prepared, standing: Evaluated) {
  const { vertices, joints } = standing;
  const { asset, index } = prepared;
  const sections = [];
  const size = prepared.model.settings.height / 170;
  for (const name of ['root', 'spine04', 'spine03', 'spine02', 'spine01']) {
    const center = new Vector3(...joints[index[name]]);
    let width = 0,
      front = 0,
      back = 0;
    for (let i = 0; i < asset.meta.vertexCount; i++) {
      const label = asset.dominant[i];
      if (!/^(pelvis|spine|root|clavicle)/.test(label)) continue;
      if (Math.abs(vertices[i * 3 + 1] - center.y) > 0.055 * size) continue;
      width = Math.max(width, Math.abs(vertices[i * 3] - center.x));
      front = Math.max(front, vertices[i * 3 + 2] - center.z);
      back = Math.max(back, center.z - vertices[i * 3 + 2]);
    }
    if (width && front && back) sections.push({ name, width, front, back, size });
  }
  return sections;
}

export function avoidTorso(
  rig: Rig,
  goal: import('three').Vector3,
  from: import('three').Vector3,
  radius: number,
) {
  const point = goal.clone();
  for (const section of rig.prepared.sections) {
    const { name, width, front, back, size } = section;
    const rotation = rig.nodes[name].getWorldQuaternion(new Quaternion());
    const center = rig
      .position(name)
      .add(new Vector3(0, 0, (front - back) * 0.5).applyQuaternion(rotation));
    const inverse = rotation.clone().invert();
    const extent = new Vector3(
      width + radius,
      0.117 * size + radius,
      (front + back) * 0.5 + radius,
    );
    const local = point.clone().sub(center).applyQuaternion(inverse).divide(extent);
    if (local.lengthSq() >= 1) continue;
    const initial = from.clone().sub(center).applyQuaternion(inverse).divide(extent);
    if (initial.dot(local) < 0) local.copy(initial);
    point.copy(local.normalize().multiply(extent).applyQuaternion(rotation).add(center));
  }
  return point;
}
