import { Quaternion, Vector3 } from 'three';
import { config, sanitize } from './character/kernel.ts';
import { handPose, presetPose } from './character/posing.ts';
import { surface } from './surface.ts';
import { prepare } from './cast.ts';
import type { Asset, Rig } from './types.ts';

export const dials = [
  'Mass',
  'Muscle',
  'Shoulders',
  'Chest',
  'Waist',
  'Belly',
  'Hips',
  'Seat',
  'Thighs',
  'Calves',
  'Leg length',
  'Arms',
];
// Centered controls span -1 to 1. Keep frame, muscle and tissue distribution independent.
function body(gender: number, height: number, values: number[]) {
  const [mass, tone, span, chest, waist, belly, hips, seat, thigh, calf, length, arms] = values;
  const fat = Math.max(0, mass),
    strength = Math.max(0, tone);
  const curve = Math.max(0, chest) * gender;
  const shape = sanitize({
    ...config.defaults,
    gender,
    height,
    weight: 0.49 + 0.54 * mass,
    muscle: 0.48 + 0.5 * tone,
    adipose: 0.65 * fat + 0.26 * fat ** 5,
    relief: 0.35 + 0.25 * tone,
    shoulders: 0.46 * span + 0.05 * strength - 0.045,
    ribcage: 0.22 * span + 0.16 * mass + 0.08 * chest,
    deltMass: 0.28 * tone + 0.1 * span,
    back: 0.18 * tone + 0.07 * span,
    latMass: 0.18 * tone,
    chest: 0.27 * chest + 0.07 * tone,
    pecMass: (1 - gender) * (0.33 * chest + 0.14 * tone),
    cupsize: gender * (0.55 + 0.55 * chest),
    projection: curve * 0.66,
    bustWidth: 0.32 * curve,
    firmness: 0.58 + 0.16 * tone - 0.16 * fat,
    waist: 0.33 * waist - 0.07 + 0.05 * mass,
    flank: 0.42 * waist + 0.11 * mass,
    cinch: Math.max(0, -waist) * 0.46,
    torsoDepth: 0.22 * belly + 0.16 * mass,
    abdomen: 0.3 * belly + 0.09 * mass,
    belly: Math.max(0, belly) * 0.6,
    roundBelly: Math.max(0, belly) * 0.38,
    hips: 0.41 * hips + 0.07 * mass,
    outerHip: 0.35 * hips,
    highHip: 0.19 * hips,
    glutes: 0.33 * seat + 0.07 * strength,
    seatDepth: 0.5 * seat,
    hipDepth: 0.41 * seat + 0.14 * mass,
    thighs: 0.47 * thigh + 0.13 * mass,
    quadMass: 0.22 * thigh + 0.13 * tone,
    legFat: 0.35 * fat,
    calves: 0.41 * calf + 0.12 + 0.07 * mass,
    calfMass: 0.23 * calf + 0.08 * tone,
    arms: 0.42 * arms + 0.09 * mass,
    armFat: 0.27 * fat,
    armMass: 0.42 * arms + 0.17 * tone,
    foreMass: 0.19 * arms + 0.1 * tone,
    legLength: 0.35 * length,
    torsoLength: -0.21 * length,
    neck: 0.13 * mass + 0.14 * tone,
  });
  return {
    ...shape,
    headSize: 1,
    bellySoft: 0.48 + 0.27 * fat,
    gluteSoft: 0.57 - 0.21 * tone,
    bustSoft: 0.58 - 0.16 * tone + 0.1 * fat,
  };
}
function fittingPose(rig: Rig, stance: number, reach: number, height: number) {
  const pose = handPose(rig, handPose(rig, presetPose(), 'L', 'hanging'), 'R', 'hanging');
  // Register the front stance separately from body shape. The same ankle
  // and wrist targets apply to the neutral baseline and the fitted body.
  rig.apply(pose);
  const foot = rig.position('foot.L'),
    hip = rig.position('upperleg01.L');
  const inward = Math.atan2(foot.x - (stance * height) / 200, hip.y - foot.y);
  const shoulder = rig.position('upperarm01.L');
  const armLength =
    rig.position('lowerarm01.L').distanceTo(shoulder) +
    rig.position('lowerarm01.L').distanceTo(rig.position('wrist.L'));
  const spread = Math.min(0.52, Math.max(0.12, ((reach * height) / 200 - shoulder.x) / armLength));
  for (const side of [-1, 1]) {
    const angle = side * inward;
    const q = new Quaternion().setFromAxisAngle(new Vector3(0, 1, 0), angle);
    const suffix = side === 1 ? '.L' : '.R';
    pose.rotations['upperleg01' + suffix] = q.toArray();
    pose.rotations['foot' + suffix] = q.invert().toArray();
  }
  rig.apply(pose);
  const keys = [];
  for (const sign of [-1, 1]) {
    const suffix = sign === 1 ? '.L' : '.R';
    const names = ['upperarm01', 'lowerarm01', 'wrist', 'finger3-1'].map((k) => k + suffix);
    for (let i = 0; i < 3; i++) {
      const key = names[i],
        node = rig.nodes[key];
      const axis = rig
        .position(names[i + 1])
        .sub(rig.position(key))
        .normalize();
      const target = new Vector3(
        sign * [spread - 0.045, spread + 0.055, 0.025][i],
        -1,
        [0, 0.13, 0.03][i],
      ).normalize();
      const q = new Quaternion()
        .setFromUnitVectors(axis, target)
        .multiply(node.getWorldQuaternion(new Quaternion()));
      node.quaternion.copy(
        (node.parent?.getWorldQuaternion(new Quaternion()) ?? new Quaternion())
          .invert()
          .multiply(q),
      );
      node.updateMatrixWorld(true);
      keys.push(key);
    }
  }
  return rig.capture(pose, keys);
}
const levels = [
  0.22, 0.31, 0.305, 0.35, 0.395, 0.445, 0.49, 0.605, 0.66, 0.77, 0.82, 0.26, 0.29, 0.35, 0.4, 0.45,
  0.49, 0.59, 0.66, 0.77, 0.82,
];
export function sculpt(
  asset: Asset,
  g: number,
  h: number,
  x: number[],
  alignment: { stance: number; reach: number },
) {
  const shape = body(g, h, x);
  const { rig, prepared, mask } = prepare(asset, { shape });
  const pose = fittingPose(rig, alignment.stance, alignment.reach, h);
  const result = surface(prepared, rig, pose, mask, shape, false);
  const { vertices: v } = result;
  const arm = asset.dominant.map((k) => /arm|wrist|finger|metacarpal/.test(k));
  let bottom = Infinity,
    top = -Infinity;
  for (let i = 1; i < v.length; i += 3) {
    bottom = Math.min(bottom, v[i]);
    top = Math.max(top, v[i]);
  }
  const H = top - bottom,
    pts = levels.map((f) => top - H * f),
    lo = levels.map(() => Infinity),
    hi = levels.map(() => -Infinity);
  const { pairs } = asset;
  for (let i = 0; i < pairs.length; i += 3) {
    const a = pairs[i],
      b = pairs[i + 1],
      y = v[a + 1],
      z = v[b + 1];
    if (y === z) continue;
    for (let j = 0; j < pts.length; j++) {
      const u = pts[j];
      if (y > u === z > u) continue;
      if (j === 1 ? !arm[a / 3] : j > 1 && arm[a / 3]) continue;
      const t = (u - y) / (z - y),
        k = j >= 11 ? 2 : 0;
      const value = v[a + k] + (v[b + k] - v[a + k]) * t;
      if ((j === 1 || (j >= 7 && j <= 10)) && value < 0) continue;
      lo[j] = Math.min(lo[j], value);
      hi[j] = Math.max(hi[j], value);
    }
  }
  return { result, pose, shape, profile: hi.map((p, j) => (p - lo[j]) / H) };
}
