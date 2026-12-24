import { fairLap, tuck } from './folds.ts';
import { separate } from './strain.ts';
import type { Prepared, Evaluated, Rig, Pose, Shape, Pins } from './types.ts';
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

function armVolumes(rig: Rig) {
  const s = rig.prepared.model.settings;
  const scale = s.height / 170;
  const reach =
    scale * (0.032 + 0.013 * s.weight + 0.009 * s.adipose + 0.008 * Math.max(0, s.armMass));
  return ['L', 'R']
    .flatMap((side) => {
      const joint = (key: string) => rig.position(key + '.' + side);

      const arm = joint('upperarm01'),
        elbow = joint('lowerarm01'),
        hand = joint('wrist');
      return [
        { wrist: hand, a: arm.lerp(elbow, 0.21), b: elbow, r: reach * 1.17, taper: 0.25 },
        { wrist: hand, a: elbow, b: hand, r: reach, taper: 0.42 },
        { wrist: hand, a: hand, b: joint('finger3-1'), r: 0.022 * scale, taper: 0 },
      ];
    })
    .map(({ wrist, a, b, r, taper }) => {
      const axis = b.clone().sub(a);
      return { wrist, a, axis, r, taper, inv: 1 / Math.max(1e-8, axis.lengthSq()) };
    });
}
// Broad phase for a stationary second figure. Include the full length of
// the forearm so that a fast drag past the torso can release a contact.
export function touching(rig: Rig, partner: Rig) {
  const radius = (0.385 * partner.prepared.model.settings.height) / 170;
  const centers = ['root', 'spine03', 'spine02'].map((key) => partner.position(key));
  const delta = new Vector3();
  if (
    armVolumes(rig).some(({ a, axis, r, inv }) =>
      centers.some((center) => {
        delta.copy(center).sub(a);
        delta.addScaledVector(axis, -Math.max(0, Math.min(1, delta.dot(axis) * inv)));
        return delta.lengthSq() < (radius + r) ** 2;
      }),
    )
  )
    return true;
  // A hand can press an outstretched forearm or the lap outside the trunk.
  const reach = (0.022 * rig.prepared.model.settings.height) / 170;
  const wrists = ['L', 'R'].map((side) => rig.position('wrist.' + side));
  return ['L', 'R'].some((side) => {
    for (const [from, to, width] of [
      ['lowerarm01', 'wrist', 0.113],
      ['wrist', 'finger3-1', 0.12],
      ['upperleg01', 'lowerleg01', 0.21],
    ] as const) {
      const a = partner.position(from + '.' + side),
        axis = partner.position(to + '.' + side).sub(a);
      const limit = reach + (width * partner.prepared.model.settings.height) / 170;
      for (const wrist of wrists) {
        delta.subVectors(wrist, a);
        delta.addScaledVector(
          axis,
          -Math.max(0, Math.min(1, delta.dot(axis) / Math.max(1e-8, axis.lengthSq()))),
        );
        if (delta.lengthSq() < limit * limit) return true;
      }
    }
    return false;
  });
}
// Estimate the pressure on each mobile lobe before moving any skin. A
// compliant attachment lets the entire patch travel with the load. Only
// the residual overlap indents it, with a wider rim as softness increases.
export function tissueContact(
  v: Float32Array,
  rig: Rig,
  masks: Float32Array,
  s: Shape,
  respond?: (force: Vector3, k: number, soft: number) => void,
  partner?: Rig,
) {
  const scale = s.height / 170;
  const { chart } = rig.prepared.asset;
  const segments = armVolumes(rig);
  const localCount = segments.length;
  const hitPoint = new Vector3();
  const inward = new Vector3(0, 0, -1).transformDirection(rig.nodes.spine03.matrixWorld);
  if (partner) segments.push(...armVolumes(partner));
  const clamp = (x: number) => Math.max(0, Math.min(1, x));
  const patches = [s.bellySoft, s.gluteSoft, s.bustSoft * (1 - 0.5 * s.firmness)].flatMap((soft) =>
    [-1, 1].map(() => ({ soft, force: new Vector3(), weight: 0 })),
  );
  const p = new Vector3(),
    normal = new Vector3(),
    hit = new Vector3();
  const rows: number[] = [];
  const root = rig.position('root');
  const up = rig.position('spine03').sub(root).normalize();
  const legs = ['R', 'L'].map((side) => {
    const hip = rig.position('upperleg01.' + side);
    const axis = rig
      .position('lowerleg01.' + side)
      .sub(hip)
      .normalize();
    const flex = clamp((up.dot(axis) + 0.75) / 0.65);
    const n = up
      .clone()
      .addScaledVector(axis, -Math.max(0, up.dot(axis)) + 0.24)
      .normalize();
    const points: number[] = [];
    if (flex > 0) {
      for (let i = 0; i < chart.length; i += 3) {
        if (
          chart[i + 1] > -0.035 ||
          chart[i + 1] < -0.37 ||
          chart[i + 2] < 0.012 ||
          Math.sign(chart[i]) !== (side === 'L' ? 1 : -1)
        )
          continue;
        points.push(v[i], v[i + 1], v[i + 2]);
      }
    }
    // Zero pressure still raises the rim. Start outside its reach when
    // thigh contact first becomes eligible, then bring the rim into play.
    const onset = clamp(flex / 0.08);
    const margin = 0.045 * scale * (1 - onset * onset * (3 - 2 * onset));
    return { n, points, flex, margin };
  });
  for (let aIndex = 0; aIndex < v.length; aIndex++) {
    const k = aIndex % 3,
      i = aIndex - k,
      j = (i / 3) * 4;
    const w = masks[j + k];
    if (w < 0.001) continue;
    const id = 2 * k + Number(chart[i] > 0);
    let depth = -0.045 * scale;
    for (let h = 0; h < segments.length; h++) {
      const { a, axis, r, taper, inv } = segments[h];
      p.set(v[i] - a.x, v[i + 1] - a.y, v[i + 2] - a.z);
      const t = clamp(p.dot(axis) * inv);
      p.addScaledVector(axis, -t);
      const dist = p.length();
      let overlap = r * (1 - taper * t) - dist;
      if (k === 0 && h >= localCount && overlap > depth) {
        // Hand off the wrist neighborhood to the final skin constraint.
        // Keep the rest of the partner arm active, with no hard mask boundary.
        const wrist = segments[h].wrist;
        const u = clamp((hitPoint.fromArray(v, i).distanceTo(wrist) / scale - 0.025) / 0.085);
        const w = u * u * (3 - 2 * u);
        overlap = Math.max(0, overlap) * w + Math.min(0, overlap) - (1 - w) * 0.01 * scale;
        p.addScaledVector(inward, 0.7 * r);
        p.multiplyScalar(dist / Math.max(p.length(), 0.6 * r));
      }
      if (overlap <= depth || dist < 1e-6) continue;
      depth = overlap;
      hit.copy(p).divideScalar(dist);
    }
    for (const { n, points, flex, margin } of legs) {
      if (k !== 0) continue;
      for (let a = 0; a < points.length; a += 3) {
        const dx = points[a] - v[i],
          dy = points[a + 1] - v[i + 1],
          dz = points[a + 2] - v[i + 2];
        const h = dx * n.x + dy * n.y + dz * n.z;
        const distance = dx * dx + dy * dy + dz * dz - h * h;
        const pressure = (h + 0.006 * scale - distance / (0.084 * scale)) * flex - margin;
        if (pressure <= depth || distance >= 0.0064 * scale * scale) continue;
        depth = pressure;
        hit.copy(n);
      }
    }
    const patch = patches[id];
    if (depth > 0) {
      const pressure = Math.min(0.055 * scale, depth) * w;
      patch.force.addScaledVector(hit, pressure * pressure);
      patch.weight += pressure;
    }
    rows.push(i, w, id, depth, hit.x, hit.y, hit.z);
  }
  for (const [k, { force, weight, soft }] of patches.entries()) {
    force.multiplyScalar((0.12 + 0.88 * soft) / (weight + 0.009 * scale));
    respond?.(force, k, soft);
  }
  for (let j = 0; j < rows.length; j += 7) {
    const i = rows[j],
      w = rows[j + 1],
      id = rows[j + 2],
      depth = rows[j + 3];
    const { force, soft } = patches[id];
    const other = patches[id % 2 ? id - 1 : id + 1];
    const share = 0.5 * clamp(1 - Math.abs(chart[i]) / (id < 2 ? 0.112 : 0.044)) ** 2;
    p.set(
      force.x * (1 - share) + other.force.x * share,
      force.y * (1 - share) + other.force.y * share,
      force.z * (1 - share) + other.force.z * share,
    ).multiplyScalar(w);
    normal.set(rows[j + 4], rows[j + 5], rows[j + 6]);
    const gap = depth - p.dot(normal);
    const rim = scale * (0.009 + 0.026 * soft);
    const lift =
      gap > 0
        ? rim * 0.16 + 0.046 * scale * Math.tanh(gap / (0.046 * scale))
        : rim * 0.16 * clamp(1 + gap / rim) ** 3;
    p.addScaledVector(normal, lift * clamp(2 * w) * (0.7 + 0.3 * soft));
    v[i] += p.x;
    v[i + 1] += p.y;
    v[i + 2] += p.z;
  }
}

// The upper arm shortens on the inside of elbow flexion. The projected
// forearm direction is the bend direction even after shoulder rotation.
export function flexArm(v: Float32Array, rig: Rig, side: string, size: number) {
  const { model, asset } = rig.prepared;
  const origin = rig.position('upperarm01.' + side);
  const elbow = rig.position('lowerarm01.' + side);
  separate(
    v,
    rig.prepared.crease.get('lowerarm01.' + side),
    elbow,
    origin.clone().sub(elbow),
    rig.position('wrist.' + side).sub(elbow),
    size,
  );
  const axis = elbow.clone().sub(origin);
  const length = axis.length();
  axis.normalize();
  const bend = rig
    .position('wrist.' + side)
    .sub(elbow)
    .normalize();
  const dot = axis.dot(bend);
  const s = model.settings;
  const amount = (1 - dot) * 0.5 * s.muscle * (1 - 0.67 * s.weight * (1 - 0.55 * s.relief));
  if (amount < 0.001) return;
  bend.addScaledVector(axis, -dot);
  const radial = new Vector3();
  for (const [j, label] of asset.dominant.entries()) {
    if (!label.startsWith('upperarm') || !label.endsWith(side)) continue;
    const i = j * 3;
    radial.fromArray(v, i).sub(origin);
    const t = radial.dot(axis) / length;
    const mask = Math.max(0, 1 - ((t - 0.57 + 0.085 * amount) / 0.405) ** 2) ** 2;
    if (!mask) continue;
    radial.addScaledVector(axis, -t * length);
    const front = Math.min(1, Math.max(0, radial.dot(bend) / (0.035 * size)));
    const w = mask * amount;
    radial
      .multiplyScalar(w * (0.08 + 0.22 * front))
      .addScaledVector(bend, w * front * 0.015 * size);
    v[i] += radial.x;
    v[i + 1] += radial.y;
    v[i + 2] += radial.z;
  }
}

// Keep neighbouring latitude rings ordered through the compressed front
// of the hip. Follow a curved section from the groin onto the thigh.
export function rollHip(v: Float32Array, rig: Rig, size: number) {
  const { chart } = rig.prepared.asset;
  const root = rig.position('root');
  const up = rig.position('spine03').sub(root).normalize();
  const across = rig.position('upperleg01.L').sub(rig.position('upperleg01.R')).normalize();
  const front = across.clone().cross(up).normalize();
  const legs = ['R', 'L'].map((side) => {
    const hip = rig.position('upperleg01.' + side);
    const axis = rig
      .position('lowerleg01.' + side)
      .sub(hip)
      .normalize();
    const t =
      Math.max(0, Math.min(1, (axis.dot(up) + 0.76) / 0.62)) *
      Math.max(0, Math.min(1, axis.dot(front) / 0.6));
    return { t, normal: up.clone().sub(axis).normalize(), inward: axis.add(up).normalize(), hip };
  });
  const p = new Vector3(),
    n = new Vector3(),
    inward = new Vector3();
  const ramp = (x: number) => {
    const t = Math.min(1, Math.max(0, x));
    return t * t * (3 - 2 * t);
  };
  const spacing =
    0.23 +
    0.25 *
      Math.min(legs[0].t, legs[1].t) *
      ramp((rig.prepared.model.settings.lowerFold - 0.08) / 0.17);
  for (let i = 0; i < v.length; i += 3) {
    const x = chart[i],
      y = chart[i + 1],
      z = chart[i + 2];
    if (y < -0.27 || y > 0.18 || z < 0 || Math.abs(x) > 0.205) continue;
    const [r, l] = legs;
    const side = ramp((x + 0.116) / 0.232);
    const flex = r.t * (1 - side) + l.t * side;
    if (!flex) continue;
    n.copy(r.normal).lerp(l.normal, side).normalize();
    inward.copy(r.inward).lerp(l.inward, side).normalize();
    p.copy(r.hip).lerp(l.hip, side).multiplyScalar(-1);
    p.x += v[i];
    p.y += v[i + 1];
    p.z += v[i + 2];
    const h = p.dot(n) / size,
      d = p.dot(inward) / size;
    const offset = 0.021 + 0.057 * (1 - ramp(Math.abs(x) / 0.122));
    const material = y + offset;
    const excess = d - (0.115 + 0.05 * rig.prepared.model.settings.adipose);
    const center = 1 - ramp(Math.abs(x) / 0.103);
    const divider = -(0.407 + 0.11 * center) * (excess + Math.sqrt(excess * excess + 0.001));
    const target = divider + material * spacing - 0.021 * center;
    const gap = target - h;
    const w =
      flex *
      ramp(z / 0.057) *
      ramp((0.205 - Math.abs(x)) / 0.067) *
      ramp((y + 0.27) / 0.114) *
      ramp((0.155 - y) / 0.126);
    const move =
      w *
      size *
      (material * gap > 0 ? 1 : Math.exp(-((material / 0.044) ** 2))) *
      Math.min(0.092, Math.max(-0.092, gap));
    v[i] += n.x * move;
    v[i + 1] += n.y * move;
    v[i + 2] += n.z * move;
  }

  fairLap(v, rig, size, front, up, Math.max(legs[0].t, legs[1].t));
  tuck(v, rig, size);
}
