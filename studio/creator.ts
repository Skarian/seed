import { Quaternion, Vector3 } from 'three';
import { config, sanitize } from './character/kernel.ts';
import { handPose, presetPose } from './character/posing.ts';
import { surface } from './surface.ts';
import { prepare } from './cast.ts';
import type { Asset, Rig, Shape } from './types.ts';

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
  'Body fat',
  'Projection',
  'Lift',
  'Hip curve',
  'Firmness',
  'Seat height',
  'Fullness',
  'Hip shift',
  'Knee bend',
  'Lower fullness',
  'Fold height',
  'Root height',
  'Lower pole',
  'Underbust height',
  'Base width',
  'Spacing',
  'Chest wall',
  'Outer fullness',
  'Inward support',
  'Vertical fullness',
  'Support',
];
// Larger seats with thick thighs need a longer transition. The correction
// fades toward both limits so the artist still has the full travel.
export function foldOffset(values: number[]) {
  return 0.76 * Math.max(0, values[7]) * Math.max(0, values[8]);
}
// Centered controls span -1 to 1. Keep frame, muscle and tissue distribution independent.
export function body(gender: number, height: number, values: number[]): Shape {
  const [
    mass,
    tone,
    span,
    chest,
    waist,
    belly,
    hips,
    seat,
    thigh,
    calf,
    length,
    arms,
    softness,
    projection = 0,
    lift = 0,
    curveHip = 0,
    tension = 0,
    elevation = 0,
    fullnessDial = 0,
  ] = values;
  const [
    lower = 0,
    fold = 0,
    root = 0,
    pole = 0,
    under = 0,
    width = 0,
    spacing = 0,
    wall = 0,
    arc = 0,
    guide = 0,
    round = 0,
    support,
  ] = values.slice(21);
  // Weight selects the base frame. Vary the thickness of the layer over
  // muscle independently, even on a large frame.
  const fat = Math.min(
      1,
      Math.max(0, 0.08 + 0.74 * mass + 0.39 * softness - 0.14 * Math.max(0, tone)),
    ),
    strength = Math.max(0, tone);
  // Grade the flank into a wider pelvis. Preserve the independent waist trim.
  const breadth = Math.max(0, hips) ** 2;
  const fullness = gender * (1 + Math.min(0, chest));
  const curve = Math.max(0, chest) * gender;
  const shape = sanitize({
    ...config.defaults,
    gender,
    height,
    weight: 0.46 + 0.54 * mass + 0.08 * softness,
    muscle: 0.5 + 0.5 * tone,
    adipose: fat,
    relief: 0.49 + 0.48 * tone - 0.27 * softness,
    shoulders: 0.22 * span + 0.45 * Math.max(0, span) + 0.02 * strength - 0.06,
    ribcage: 0.36 * span + 0.16 * mass + 0.14 * chest,
    deltMass: 0.38 * tone + 0.15 * span + 0.22 * strength,
    back: 0.32 * tone + 0.08 * span + 0.19 * lift * (1 - gender),
    latMass: 0.17 * tone + 0.075 * mass + 0.105 * span + 0.08 * strength,
    chest: 0.46 * chest + 0.1 * tone,
    pecMass: (1 - gender) * (0.48 * chest + 0.39 * tone + 0.26 * projection),
    cupsize: gender * (0.61 + 0.61 * chest + 0.095 * projection * fullness),
    projection: 0.07 * fullness + curve * 0.61 + 0.36 * projection * fullness,
    upperPole: (0.63 + 0.14 * lift + 0.14 * curve + 0.55 * fullnessDial) * fullness,
    bustLift: (0.4 + 0.6 * lift) * fullness,
    bustRoot: root * fullness,
    bustWall: wall * gender,
    lowerPole: pole * fullness,
    bustFold: under * fullness,
    bustWidth: (0.48 + 0.21 * fat + 0.17 * lift + 0.51 * width) * fullness + 0.32 * curve,
    bustGuide: guide * fullness,
    bustRound: round * fullness,
    bustSupport: support,
    bustArc: arc * fullness,
    bustGap: spacing * fullness,
    firmness: 0.58 + 0.16 * tone - 0.16 * fat + 0.27 * tension,
    waist: 0.19 * waist + 0.3 * Math.max(0, waist) - 0.08 + 0.04 * mass + 0.105 * breadth,
    flank: 0.46 * waist + 0.11 * mass + 0.21 * breadth,
    cinch: Math.max(0, -waist) * (0.8 - 0.14 * breadth),
    torsoDepth: 0.22 * belly + 0.16 * mass + 0.068 * breadth,
    abdomen: 0.38 * belly + 0.09 * mass,
    belly: Math.max(0, belly) * 0.72,
    roundBelly: Math.max(0, belly) * 0.38,
    hips: 0.34 * hips + 0.085 * mass,
    outerHip: 0.42 * hips - 0.12 * curveHip,
    highHip: 0.16 * hips - 0.065 * breadth + 0.29 * curveHip,
    glutes: 0.3 * seat + 0.02 * Math.max(0, seat) + 0.07 * strength,
    seatDepth: 0.35 * seat + 0.29 * Math.max(0, seat),
    seatFullness: lower,
    foldHeight: fold - (1 - Math.abs(fold)) * foldOffset(values),
    seatLift:
      0.28 * gender +
      0.15 * curveHip +
      0.15 * strength +
      0.69 * elevation -
      0.19 * Math.max(0, thigh),
    lowerFold: 0.29 * fat * Math.max(0, belly) ** 2,
    hipDepth: 0.64 * seat + 0.14 * mass + 0.06 * breadth,
    thighMuscle: 0.13 * strength + 0.06 * Math.max(0, seat),
    thighs: 0.72 * thigh + 0.15 * mass,
    quadMass: (thigh > 0 ? 0.64 : 0.4) * thigh + 0.24 * tone,
    legFat: 0.28 * fat,
    calves: 0.68 * calf + 0.15 + 0.11 * mass,
    calfMass: 0.52 * calf + 0.14 * tone,
    arms: 0.61 * arms + 0.1 * mass,
    armFat: 0.28 * fat,
    armMass: (arms > 0 ? 0.64 : 0.44) * arms + 0.26 * tone,
    foreMass: 0.2 * arms + 0.1 * tone - 0.19 * fat,
    legLength: Math.max(0.69 * length, 0.59 * length),
    torsoLength: -0.32 * length,
    neck: 0.13 * mass + 0.14 * tone,
  });
  return {
    ...shape,
    headSize: 1,
    bellySoft: 0.48 + 0.27 * fat - 0.21 * tension,
    gluteSoft: 0.57 - 0.21 * tone - 0.21 * tension,
    bustSoft: 0.58 - 0.16 * tone + 0.1 * fat - 0.16 * tension,
  };
}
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
    const radius = Math.abs(result.vertices[i * 3]);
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
