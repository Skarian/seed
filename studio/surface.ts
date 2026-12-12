import { bindAreas, unfold, supportHand } from './correctives.ts';
import { standingMeasures } from './measure.ts';
import { reliefMap } from './light.ts';
import { settle, tissueMasks, fitNavel } from './tissue.ts';
import type { Prepared, Rig, Pose, Shape } from './types.ts';
import { Vector3, Quaternion } from 'three';
import { evaluatePose, presetPose } from './character/posing.ts';
import { rollHip, flexArm, tissueContact, torsoSections } from './contacts.ts';
import { skinEdges, smoothFolds, separate, innerThighs, chestContact } from './strain.ts';

const smooth = (a: number, b: number, x: number) => {
  const t = Math.max(0, Math.min(1, (x - a) / (b - a)));
  return t * t * (3 - 2 * t);
};

// Cache smooth anatomical masks in the unposed frame. No region splits the skin.
export function weights(prepared: Prepared, headSize: number) {
  const { model, index } = prepared;
  const standing = evaluatePose(prepared, presetPose());
  const { vertices, joints } = standing;
  prepared.measures = standingMeasures(prepared, standing);
  prepared.sections = torsoSections(prepared, standing);
  bindAreas(prepared, vertices);
  prepared.edges = skinEdges(prepared, vertices);
  const size = model.settings.height / 170;
  function legBand(joint: string, radius: number, offset: number) {
    const origin = joints[index[joint]];
    const band: number[] = [];
    for (const [i, label] of prepared.asset.dominant.entries()) {
      if (!/^(pelvis|spine|root|upperleg|lowerleg)/.test(label)) continue;
      const x = vertices[3 * i],
        dy = vertices[3 * i + 1] - origin[1];
      if (Math.abs(dy) > radius || x * origin[0] < 0) continue;
      const influence =
        (offset ? smooth(0.29 * size, 0.168 * size, dy) : 1) *
        smooth(radius, radius * 0.56, Math.abs(dy)) *
        smooth(0.0, 0.079, Math.abs(x) / size) *
        smooth(radius * 0.94, radius * 0.45, Math.abs(x - origin[0]));
      const inset = offset * (1 - smooth(0.03, 0.125, Math.abs(x) / size));
      const height = offset ? (prepared.asset.chart[3 * i + 1] + 0.02) * size : dy;
      band.push(3 * i, height + inset, influence);
    }
    prepared.crease.set(joint, band);
  }
  const points = new Float32Array((model.vertices.length / 3) * 4);
  const { boneIndices, weights: skin } = prepared.asset.arrays;
  const { influences, boneLabels } = prepared.asset.meta;
  const allowed = boneLabels.map((key) => /^(root|spine|pelvis|upperleg|neck|head|eye)/.test(key));
  let crown = -Infinity,
    chin = Infinity,
    floor = Infinity;
  for (let i = 0; i < points.length / 4; i++) {
    let core = 0;
    for (let j = 0; j < influences; j++) {
      const idx = i * influences + j;
      if (allowed[boneIndices[idx]]) core += skin[idx];
    }
    tissueMasks(points, i, prepared.asset.chart, core);
    points[i * 4 + 3] =
      core * smooth(-0.11, -0.025, (vertices[i * 3 + 1] - joints[index.head][1]) / size);
    const h = vertices[i * 3 + 1];
    const y = h + (h - joints[index.head][1]) * points[i * 4 + 3] * (headSize - 1);
    crown = Math.max(crown, y);
    floor = Math.min(floor, y);
    if (prepared.asset.dominant[i] === 'head' && prepared.asset.chart[3 * i + 2] > 0.062)
      chin = Math.min(chin, y);
  }
  prepared.standingHeads = (crown - floor) / (crown - chin);
  // Only tissue patches need a second set of constraints. Use posed edge
  // lengths so that gravity cannot undo the bend at a hip or shoulder.
  const patch = [];
  const mobility = new Float32Array(points.length / 4);
  for (let i = 0; i < mobility.length; i++)
    mobility[i] = Math.max(points[i * 4], points[i * 4 + 1], points[i * 4 + 2]);
  for (let i = 0; i < prepared.edges.length; i += 3) {
    const a = prepared.edges[i],
      b = prepared.edges[i + 1];
    const sum = mobility[a / 3] + mobility[b / 3];
    if (sum > 0.001) patch.push(a, b, mobility[a / 3] / sum, 0);
  }
  prepared.patch = new Float32Array(patch);
  for (const side of ['L', 'R']) {
    legBand('upperleg01.' + side, 0.32 * size, 0.073 * size);
    legBand('lowerleg01.' + side, 0.15 * size, 0);
    const band: number[] = [];
    const name = 'upperarm01.' + side;
    const center = joints[index[name]];
    for (let i = 0; i < prepared.asset.dominant.length; i++) {
      if (!/^(upperarm|shoulder|spine|clavicle)/.test(prepared.asset.dominant[i])) continue;
      const x = vertices[3 * i],
        y = vertices[3 * i + 1];
      if (x * center[0] < 0 || center[1] - y > 0.32 * size || y > center[1]) continue;
      let arm = 0;
      for (let j = 0; j < influences; j++) {
        const k = i * influences + j;
        if (boneLabels[boneIndices[k]].startsWith('upperarm')) arm += skin[k];
      }
      band.push(
        3 * i,
        (0.5 - arm) * 0.155 * size,
        smooth(0.32, 0.24, (center[1] - y) / size) *
          smooth(0.06, 0.149, Math.abs(prepared.asset.chart[i * 3])) *
          smooth(0.15, 0.078, prepared.asset.chart[i * 3 + 2]),
      );
    }
    prepared.crease.set(name, band);
    const elbow: number[] = [];
    for (const [j, label] of prepared.asset.dominant.entries()) {
      if (!label.endsWith(side) || !/^(upperarm|lowerarm)/.test(label)) continue;
      const a = 3 * j,
        c = prepared.asset.chart;
      const offset =
        (0.355 - Math.abs(c[a])) * 0.59 + (c[a + 1] - 0.261) * 0.69 + (0.011 - c[a + 2]) * 0.4;
      elbow.push(a, offset * size, smooth(0.138, 0.066, Math.abs(offset)));
    }
    prepared.crease.set('lowerarm01.' + side, elbow);
  }
  return points;
}

function gravity(rig: Rig, key: string) {
  const rotation = rig.nodes[key].getWorldQuaternion(new Quaternion());
  return new Vector3(0, 0.68, 0).applyQuaternion(rotation).sub(new Vector3(0, 1, 0));
}

export function surface(
  prepared: Prepared,
  rig: Rig,
  pose: Pose,
  masks: Float32Array,
  shape: Shape,
  seated: boolean | undefined,
  motion?: { offsets: Vector3[]; respond: (force: Vector3, k: number, soft: number) => void },
  partner?: Rig,
  inspect?: (step: string, points: Float32Array) => void,
  supportOffset = 0,
) {
  const result = evaluatePose(prepared, pose);
  const { vertices: v } = result;

  inspect?.('skin', v);
  const anchor = v.slice();
  rig.apply(pose);
  const head = rig.position('head');
  const root = rig.position('root');
  const factor = shape.height / 170;
  const fullness =
    shape.gender * shape.cupsize + 0.68 * shape.projection + Math.max(0, shape.cupsize - 0.5);
  const travel =
    (0.028 + 0.037 * Math.min(1, fullness)) * shape.bustSoft * (1.18 - 0.47 * shape.firmness);
  const layers = [
    gravity(rig, 'spine03').multiplyScalar(0.06 * shape.bellySoft * factor),
    gravity(rig, 'root').multiplyScalar(0.047 * shape.gluteSoft * factor),
    gravity(rig, 'spine02').multiplyScalar(travel * factor),
  ];
  // In supine poses the ribcage bears the load. Only part of the
  // normal component compresses tissue and the remainder spreads outward.
  const thorax = rig.nodes.spine02.getWorldQuaternion(new Quaternion());
  const chestNormal = new Vector3(0, 0, 1).applyQuaternion(thorax);
  const load = Math.max(0, -layers[2].dot(chestNormal));
  layers[2].addScaledVector(chestNormal, 0.76 * load);
  const outward = new Vector3(1, 0, 0)
    .applyQuaternion(thorax)
    .multiplyScalar(load * 0.51 + 0.078 * travel * factor);
  motion?.offsets.forEach((delta, k) => layers[k].add(delta));
  const response = [1, 1, 1];
  let bottom = Infinity;
  for (let i = 0, j = 0; i < v.length; i += 3, j += 4) {
    const stretch = masks[j + 3] * (shape.headSize - 1);
    v[i] += (v[i] - head.x) * stretch;
    v[i + 1] += (v[i + 1] - head.y) * stretch;
    v[i + 2] += (v[i + 2] - head.z) * stretch;
    // Keep the upper attachment and sternum comparatively stationary.
    // Tissue farthest from the rib cage travels farther under the same load.
    const chart = prepared.asset.chart;
    const mobile = smooth(0.102, 0.15, chart[i + 2]) * smooth(0.015, 0.066, Math.abs(chart[i]));
    response[2] = 0.41 + 1.23 * mobile;
    for (let k = 0; k < 3; k++) {
      const w = masks[j + k] * response[k];
      v[i] += layers[k].x * w;
      v[i + 1] += layers[k].y * w;
      v[i + 2] += layers[k].z * w;
    }
    const flow = masks[j + 2] * response[2] * Math.tanh(chart[i] / 0.063);
    v[i] += outward.x * flow;
    v[i + 1] += outward.y * flow;
    v[i + 2] += outward.z * flow;
    if (masks[j + 1] > 0.18) bottom = Math.min(bottom, v[i + 1]);
  }
  settle(v, anchor, prepared.patch);
  inspect?.('gravity', v);
  const supine = smooth(0.7, 0.98, chestNormal.y);
  const seat =
    seated && Number.isFinite(bottom)
      ? bottom + factor * (0.006 + 0.026 * shape.gluteSoft) + supportOffset
      : null;
  if (seat !== null) compress(seat, 1, 0.03, v, root, prepared, masks, shape);
  else if (supine > 0)
    compress(
      bottom + factor * supine * (0.006 + 0.03 * shape.gluteSoft),
      supine,
      0,
      v,
      root,
      prepared,
      masks,
      shape,
    );
  inspect?.('support', v);
  for (const side of ['L', 'R']) {
    const humerus = 'upperarm01.' + side;
    const pivot = rig.position(humerus);
    const clavicle = rig.position('clavicle.' + side);
    const inward = clavicle.clone().sub(pivot).normalize();
    const down = root.clone().sub(clavicle).normalize();
    const arm = rig.position('lowerarm01.' + side);
    arm.sub(pivot).normalize();
    flexArm(v, rig, side, factor);
    const angle = arm.dot(down);
    if (angle > 0.32) {
      const spread = inward.addScaledVector(down, -inward.dot(down)).normalize();
      const axis = arm.clone().add(down).normalize();
      const normal = down.clone().sub(arm);
      normal.addScaledVector(spread, Math.max(0.34, 0.68 - normal.dot(spread)));
      separate(
        v,
        prepared.crease.get(humerus),
        pivot.clone().addScaledVector(spread, 0.032 * factor),
        axis.clone().add(normal),
        axis.sub(normal),
        factor,
        0,
        smooth(0.32, 0.53, angle),
      );
    }
    const hip = 'upperleg01.' + side,
      knee = 'lowerleg01.' + side;
    const upper = rig.position(hip),
      lower = rig.position(knee);
    separate(
      v,
      prepared.crease.get(hip),
      upper,
      rig.position('spine03').sub(root),
      lower.clone().sub(upper),
      factor,
      factor *
        (0.11 + 0.032 * shape.adipose + 0.024 * Math.max(0, shape.quadMass) + 0.015 * shape.weight),
    );
    separate(
      v,
      prepared.crease.get(knee),
      lower,
      upper.clone().sub(lower),
      rig.position('foot.' + side).sub(lower),
      factor,
    );
  }

  inspect?.('joints', v);
  tissueContact(v, rig, masks, shape, motion?.respond, partner);
  inspect?.('pressure', v);
  rollHip(v, rig, factor);
  innerThighs(v, rig, factor);
  chestContact(v, rig, factor);
  inspect?.('folds', v);
  smoothFolds(v, prepared.asset);
  inspect?.('cleanup', v);
  unfold(prepared, v);
  fitNavel(v, prepared.asset.chart, factor);
  const settled = supportHand(v, rig, partner, masks, shape, seat);
  return {
    ...result,
    settings: { ...result.settings, gluteSoft: shape.gluteSoft },
    supportPlane: seat,
    settled,
    seat: supportHeight(v, prepared, root.z, factor, seat),
  };
}
function compress(
  plane: number,
  pressure: number,
  offset: number,
  v: Float32Array,
  root: Vector3,
  prepared: Prepared,
  masks: Float32Array,
  shape: Shape,
) {
  const factor = shape.height / 170;
  for (let i = 0; i < v.length; i += 3) {
    const dx = v[i] - root.x,
      dz = v[i + 2] - root.z;
    if (Math.abs(dx) > 0.43 * factor || Math.abs(dz) > 0.305 * factor) continue;
    const depth = (v[i + 1] - plane) / factor;
    if (depth < -0.11 || depth > 0.09) continue;
    if (!/^(spine|pelvis|root|upperleg)/.test(prepared.asset.dominant[i / 3])) continue;
    const lift = (Math.sqrt(depth * depth + 0.000004) - depth) * 0.5;
    v[i + 1] += lift * factor * smooth(0.305, 0.215, Math.abs(dz) / factor);
    // The compressed pad spreads along the contact surface around
    // each ischial support, including skin just outside the footprint.
    const softness = shape.gluteSoft;
    const radius = 0.049 + 0.04 * softness;
    const spread = smooth(radius, -0.025, depth) * (0.006 + 0.026 * softness) * pressure;
    const side = Math.tanh(prepared.asset.chart[i] / 0.04);
    const radial = dx / factor - side * 0.069;
    const rear = dz / factor + offset;
    const pad = masks[4 * (i / 3) + 1];
    const amount = spread * factor * (0.25 + 0.59 * softness) * Math.sqrt(pad);
    v[i] += Math.tanh(radial / 0.072) * amount;
    v[i + 2] += Math.tanh(rear / 0.09) * amount;
  }
}
function supportHeight(
  v: Float32Array,
  prepared: Prepared,
  z: number,
  factor: number,
  seat: number | null,
) {
  if (seat === null) return null;
  let minimum = Infinity;
  for (let i = 0; i < v.length; i += 3)
    if (
      /^(pelvis|root|upperleg)/.test(prepared.asset.dominant[i / 3]) &&
      Math.abs(v[i + 2] - z) < 0.211 * factor
    )
      minimum = Math.min(minimum, v[i + 1]);
  return Number.isFinite(minimum) ? minimum : seat;
}
// Loop subdivision with shared edge indices. Build the stencil once for every pose.
export function subdivision(indices: ArrayLike<number>, chart: Float32Array) {
  const count = chart.length / 3;
  const neighbors = Array.from({ length: count }, () => new Set<number>());
  const lookup = new Map<number, number>(),
    edges: number[][] = [];
  function midpoint(a: number, b: number, opposite: number) {
    neighbors[a].add(b);
    neighbors[b].add(a);
    const key = Math.min(a, b) * count + Math.max(a, b);
    const idx = lookup.get(key);
    if (idx !== undefined) {
      const index = idx;
      edges[index].push(opposite);
      return count + index;
    }
    lookup.set(key, edges.length);
    edges.push([a, b, opposite]);
    return count + edges.length - 1;
  }
  const triangles = new Uint32Array(indices.length * 4);
  for (let i = 0; i < indices.length; i += 3) {
    const a = indices[i],
      b = indices[i + 1],
      c = indices[i + 2];
    const ab = midpoint(a, b, c),
      bc = midpoint(b, c, a),
      ca = midpoint(c, a, b);
    triangles.set([a, ab, ca, ab, b, bc, ca, bc, c, ab, bc, ca], i * 4);
  }
  const stencils = neighbors.map((set) => Array.from(set, (n) => 3 * n));
  const offsets = edges.map((row) => row.map((n) => 3 * n));
  const positions = new Float32Array((count + edges.length) * 3);
  function refine(input: Float32Array) {
    for (let i = 0; i < count; i++) {
      const list = stencils[i];
      const weight = list.length === 3 ? 3 / 16 : 3 / (8 * list.length);
      for (let axis = 0; axis < 3; axis++) {
        let value = 0;
        for (const n of list) value += input[n + axis];
        positions[i * 3 + axis] = input[i * 3 + axis] * (1 - list.length * weight) + value * weight;
      }
    }
    for (let i = 0; i < offsets.length; i++) {
      const [a, b, c, d] = offsets[i];
      for (let k = 0; k < 3; k++)
        positions[3 * (count + i) + k] =
          (input[a + k] + input[b + k]) * 0.375 + (input[c + k] + input[d + k]) * 0.125;
    }
  }
  refine(chart);
  const displace = reliefMap(positions, triangles);
  // Capture material coordinates before refine reuses the position buffer.
  const pads: number[] = [];
  for (let i = 0; i < positions.length; i += 3) {
    const x = positions[i],
      y = positions[i + 1];
    if (Math.abs(x) < 0.26 && y > -0.34 && y < 0.16) pads.push(i, Math.tanh(x / 0.055));
  }
  return {
    triangles,
    positions,
    update(input: Float32Array, shape?: Shape, seat: number | null = null, root?: Vector3) {
      refine(input);
      if (!shape) return;
      displace(positions, shape);
      if (seat === null || !root) return;
      // Sculpting after subdivision can push the contact patch back into
      // the support. Spread the displaced pad locally along the seat.
      const scale = shape.height / 170;
      for (let j = 0; j < pads.length; j += 2) {
        const i = pads[j],
          h = (positions[i + 1] - seat) / scale;
        if (h > 0.1) continue;
        const x = (positions[i] - root.x) / scale,
          z = (positions[i + 2] - root.z) / scale;
        const edge = smooth(0.43, 0.41, Math.abs(x)) * smooth(0.215, 0.195, Math.abs(z));
        const lift = 0.5 * (Math.hypot(h, 0.002) - h) * scale * edge;
        const load = edge * shape.gluteSoft * smooth(0.1, 0, h);
        const flatten = 0.62 * load * (h * scale + lift);
        const travel = lift * (0.15 + 0.47 * shape.gluteSoft) + 0.8 * flatten;
        positions[i + 1] += lift - flatten;
        positions[i] += travel * Math.tanh((x - 0.068 * pads[j + 1]) / 0.067);
        positions[i + 2] += travel * Math.tanh((z + 0.03) / 0.08);
      }
    },
  };
}
