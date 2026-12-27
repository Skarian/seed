import { config, sanitize } from './character/kernel.ts';
import type { Shape } from './types.ts';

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
// A few broad dials that move many detailed sliders together. Each applies as
// an offset, so finer edits and the chosen build underneath survive.
export const quick = [0, 1, 12, 2, 3, 4, 5, 6, 7, 8, 9, 11, 10, 16];
const molds = new WeakMap<Shape, { base: Shape; values: number[] }>();
export const kneaded = (shape: Shape) => molds.get(shape)?.values ?? dials.map(() => 0);
export function knead(shape: Shape, dial: number, value: number): Shape {
  const base = molds.get(shape)?.base ?? shape;
  const values = kneaded(shape).with(dial, value);
  const from = body(
      shape.gender,
      shape.height,
      dials.map(() => 0),
    ),
    to = body(shape.gender, shape.height, values);
  const moved = { ...base };
  for (const key of Object.keys(base)) moved[key] += (to[key] ?? 0) - (from[key] ?? 0);
  const next = { ...moved, ...sanitize(moved) };
  for (const key of ['bellySoft', 'gluteSoft', 'bustSoft'])
    next[key] = Math.min(1, Math.max(0, next[key]));
  molds.set(next, { base, values });
  return next;
}
