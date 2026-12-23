import { Quaternion, Vector3 } from 'three';
import { body } from './build.ts';
import { handPose, presetPose } from './character/posing.ts';
import { surface } from './surface.ts';
import { prepare } from './cast.ts';
import type { Asset, Rig } from './types.ts';

function fittingPose(
  rig: Rig,
  stance: number,
  reach: number,
  height: number,
  clearance: number,
  shift: number,
  knee: number,
  wrist = 0,
) {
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
  const spread = Math.min(0.56, Math.max(0.015, ((reach * height) / 200 - shoulder.x) / armLength));
  const sagittal = (angle: number) =>
    new Quaternion().setFromAxisAngle(new Vector3(1, 0, 0), angle);
  // Distribute standing sway between lumbar spine and legs. Counter-rotate
  // the thorax and feet to keep the gaze level and soles on the floor.
  pose.rotations.spine05 = sagittal(-0.18 * shift).toArray();
  pose.rotations.spine02 = sagittal(0.18 * shift).toArray();
  for (const side of [-1, 1]) {
    const angle = side * inward;
    const q = new Quaternion().setFromAxisAngle(new Vector3(0, 1, 0), angle);
    const suffix = side === 1 ? '.L' : '.R';
    // Relax the standing knee without changing the ankle inclination.
    const bend = sagittal(-2 * knee);
    pose.rotations['upperleg01' + suffix] = q.multiply(sagittal(knee + 0.058 * shift)).toArray();
    pose.rotations['lowerleg01' + suffix] = bend.toArray();
    q.multiply(bend);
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
        sign *
          [
            spread - 0.055 + clearance + Math.max(0, wrist - 0.12) * 0.6,
            spread + 0.082 - clearance + wrist,
            0.28 * spread,
          ][i],
        -1,
        [0.064, 0.082, 0.03][i],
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
const underarm = [0.25, 0.28, 0.31, 0.34, 0.37];
const anterior = [
  0.205, 0.225, 0.24, 0.255, 0.27, 0.285, 0.3, 0.315, 0.33, 0.415, 0.47, 0.51, 0.54, 0.57, 0.63,
  0.68, 0.72, 0.81, 0.89,
];
const contour = [
  ...anterior,
  0.425,
  0.46,
  0.475,
  0.505,
  0.52,
  0.535,
  0.55,
  0.575,
  0.63,
  0.7,
  0.755,
  0.83,
  0.89,
];
const levels = [
  0.22,
  0.31,
  0.305,
  0.35,
  0.395,
  0.445,
  0.49,
  0.605,
  0.66,
  0.77,
  0.82,
  0.26,
  0.29,
  0.35,
  0.4,
  0.45,
  0.49,
  0.59,
  0.66,
  0.77,
  0.82,
  ...underarm,
  ...underarm,
  ...contour,
];
const sections = levels.map((level, j) => {
  const gap = j >= 21 && j < 31;
  return {
    level,
    axis: j >= 11 && !gap ? 2 : 0,
    arm: gap ? j < 26 : j === 0 ? undefined : j === 1,
    positive: gap || j === 1 || (j >= 7 && j <= 10),
  };
});
export function sculpt(
  asset: Asset,
  g: number,
  h: number,
  x: number[],
  alignment: { stance: number; reach: number; elbow?: number },
) {
  const shape = body(g, h, x);
  const { rig, prepared, mask } = prepare(asset, { shape });
  const clearance =
    (alignment.elbow ?? 0) +
    0.085 * Math.max(0, shape.bustRoot - shape.bustFold - 0.7) +
    0.35 * Math.max(0, shape.armFat + shape.arms + shape.flank * 0.45 - 0.53) +
    0.21 * Math.max(0, shape.adipose - 0.48) +
    0.19 * Math.max(0, shape.armMass + shape.shoulders - 0.47) +
    0.07 * Math.max(0, shape.latMass + shape.armMass - 0.72);
  const shift = x[19] ?? 0,
    knee = 0.049 + 0.063 * (x[20] ?? 0);
  let pose = fittingPose(rig, alignment.stance, alignment.reach, h, clearance, shift, knee);
  let result = surface(prepared, rig, pose, mask, shape, false);
  // Match the wrist span until a hand touches the thigh. Open the forearm
  // about the elbow so the axillary fold stays closed on narrow stances.
  let leg = 0,
    hand = Infinity;
  asset.dominant.forEach((label, i) => {
    const radius = Math.abs(result.unloaded[i * 3]);
    if (label.startsWith('upperleg') && asset.chart[3 * i + 1] > -0.24) leg = Math.max(leg, radius);
    if (/^(metacarpal|finger|wrist)/.test(label)) hand = Math.min(hand, radius);
  });
  const gap = ((leg - hand) * 170) / h + 0.006;
  if (gap > 0) {
    pose = fittingPose(
      rig,
      alignment.stance,
      alignment.reach,
      h,
      clearance,
      shift,
      knee,
      Math.min(0.42, gap * 3.7),
    );
    result = surface(prepared, rig, pose, mask, shape, false);
  }
  const { vertices: v } = result;
  const arm = asset.dominant.map((k) => /arm|wrist|finger|metacarpal/.test(k));
  let bottom = Infinity,
    top = -Infinity,
    near = -Infinity,
    far = Infinity;
  for (let i = 1; i < v.length; i += 3) {
    bottom = Math.min(bottom, v[i]);
    top = Math.max(top, v[i]);
    near = Math.max(near, v[i + 1]);
    far = Math.min(far, v[i + 1]);
  }
  const H = top - bottom,
    pts = sections.map(({ level }) => top - H * level),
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
      const section = sections[j];
      if (section.arm !== undefined && section.arm !== arm[a / 3]) continue;
      const t = (u - y) / (z - y),
        k = section.axis;
      const value = v[a + k] + (v[b + k] - v[a + k]) * t;
      if (section.positive && value < 0) continue;
      lo[j] = Math.min(lo[j], value);
      hi[j] = Math.max(hi[j], value);
    }
  }
  const profile = hi.slice(0, 21).map((p, j) => (p - lo[j]) / H);
  const extra = underarm.flatMap((_, j) => [
    (2 * hi[21 + j]) / H,
    Math.max(0, lo[21 + j] - hi[26 + j]) / H,
  ]);
  for (let j = 11; j < 21; j++) extra.push((hi[j] + lo[j] - near - far) / (2 * H));
  const outline = contour.map(
    (_, i) => ((i < anterior.length ? hi : lo)[31 + i] - (near + far) / 2) / H,
  );
  return { result, pose, shape, profile, extra, outline };
}
