import { inertia, chestTravel, compressChest } from './dynamics.ts';
import { suspendChest } from './chest.ts';
import {
  indentation,
  bindVolume,
  flux,
  lateralContact,
  recoverVolume,
  conserveTissue,
  volumeConstraint,
  supportVolume,
} from './volume.ts';
import { bindAreas, unfold, supportHand } from './correctives.ts';
import { standingMeasures } from './measure.ts';
import { fairChest, reliefMap } from './relief.ts';
import { smoothFolds, shapeFolds, tuck } from './folds.ts';
import { tissueMasks } from './tissue.ts';
import type { Asset, Prepared, Rig, Pose, Shape } from './types.ts';
import type { Form } from './character/form.ts';
import { Vector3, Quaternion, MathUtils, Triangle } from 'three';
import { evaluatePose, presetPose } from './character/posing.ts';
import { rollHip, flexArm, tissueContact, torsoSections } from './contacts.ts';
import {
  fitNavel,
  settle,
  relaxSkin,
  skinEdges,
  separate,
  innerThighs,
  chestContact,
} from './strain.ts';

const smooth = (a: number, b: number, x: number) => MathUtils.smoothstep((x - a) / (b - a), 0, 1);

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
  // The neutral spine axes coincide with the standing world axes. Bias
  // attachment centers toward mobile tissue, away from the fixed perimeter.
  const centers = prepared.chestCenters.map(() => new Vector3());
  const point = new Vector3(),
    mass = [0, 0];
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
    // Anchor the upper chest and sternum. Store separate static, dynamic
    // and outer-layer weights in material space for the lifetime of a build.
    const j = i * 3,
      { chart } = prepared.asset;
    const x = Math.abs(chart[j]),
      h = chart[j + 1],
      z = chart[j + 2];
    const mobile = smooth(0.102, 0.15, z) * smooth(0.015, 0.066, x);
    const attachment = points[4 * i + 2] * smooth(0.008, 0.046, x) * (1 - smooth(0.386, 0.49, h));
    prepared.chestProfile[j] = attachment * (0.76 + 0.5 * mobile);
    prepared.chestProfile[j + 1] = attachment * (0.5 + 1.18 * mobile);
    prepared.chestProfile[j + 2] = smooth(0.072, 0.145, z) * (1 - smooth(0.32, 0.44, h));

    const side = Number(prepared.asset.chart[i * 3] > 0);
    const w = points[i * 4 + 2] ** 4;
    centers[side].addScaledVector(point.fromArray(vertices, i * 3), w);
    mass[side] += w;
    points[i * 4 + 3] =
      core * smooth(-0.11, -0.025, (vertices[i * 3 + 1] - joints[index.head][1]) / size);
    const stretch = points[i * 4 + 3] * (headSize - 1);
    const head = joints[index.head];
    vertices[i * 3] += (vertices[i * 3] - head[0]) * stretch;
    vertices[i * 3 + 1] += (vertices[i * 3 + 1] - head[1]) * stretch;
    vertices[i * 3 + 2] += (vertices[i * 3 + 2] - head[2]) * stretch;
    const y = vertices[i * 3 + 1];
    crown = Math.max(crown, y);
    floor = Math.min(floor, y);
    if (prepared.asset.dominant[i] === 'head' && prepared.asset.chart[3 * i + 2] > 0.062)
      chin = Math.min(chin, y);
  }
  prepared.standingHeads = (crown - floor) / (crown - chin);
  centers.forEach((c, i) =>
    prepared.chestCenters[i]
      .copy(c)
      .divideScalar(mass[i])
      .sub(point.fromArray(joints[index.spine02])),
  );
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
  smoothFolds(vertices, prepared.asset);
  relaxSkin(vertices, prepared);
  bindVolume(prepared, vertices);
  return points;
}

function gravity(rig: Rig, key: string) {
  const rotation = rig.nodes[key].getWorldQuaternion(new Quaternion());
  const motion = new Vector3(0, 0.68, 0).applyQuaternion(rotation).sub(new Vector3(0, 1, 0));
  if (key !== 'spine02') {
    const normal = new Vector3(0, 0, 1).applyQuaternion(rotation);
    motion.addScaledVector(normal, -0.88 * normal.dot(motion));
  }
  return motion;
}

// Sample the pressure history on the kinematic skin, without feeding the
// previous oscillator response back into the load. Only the delayed part
// travels with the clip. Instantaneous indentation still uses the live skin.
export function contactHistory(rig: Rig, masks: Float32Array, shape: Shape, poses: Pose[]) {
  const history: number[] = [];
  const pressure: [number, number][][] = [];
  const initial = new Vector3();
  for (const [j, pose] of poses.entries()) {
    const tick = inertia(rig, { pose, shape, seated: false }, false, j === 0, (j * 1000) / 120);
    pressure.push([...tick.pressure]);
    surface(rig.prepared, rig, pose, masks, shape, false, {
      pressure: tick.pressure,
      displace() {},
      respond(force, k, soft) {
        initial.copy(force);
        tick.respond(force, k, soft);
        force.sub(initial).toArray(history, 18 * j + 3 * k);
        force.copy(initial);
      },
    });
  }
  return { forces: history, pressure };
}

export function surface(
  prepared: Prepared,
  rig: Rig,
  pose: Pose,
  masks: Float32Array,
  shape: Shape,
  seated: boolean | undefined,
  motion?: Pick<ReturnType<typeof inertia>, 'displace' | 'respond' | 'pressure'> & {
    moving?: (distance: number) => void;
  },
  partner?: Rig,
  inspect?: (step: string, points: Float32Array) => void,
  supportOffset = 0,
) {
  const result = evaluatePose(prepared, pose);
  const { vertices: v } = result;

  inspect?.('skin', v);
  const anchor = v.slice();
  rig.apply(pose);
  const head = rig.position('head'),
    root = rig.position('root');
  const factor = shape.height / 170;
  const { travel, restraint } = chestTravel(shape);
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
  const outward = new Vector3(load * 0.51 + 0.078 * travel * factor, 0, 0).applyQuaternion(thorax);
  // Limit combined gravity and rest-pose compensation when inverted.
  const support = 1 / Math.sqrt(1 + (layers[2].length() / (0.032 * factor)) ** 2);
  const inverted = smooth(0.28, 0.95, chestNormal.y);
  layers[2].multiplyScalar(support * (1 - 0.34 * inverted));
  outward.multiplyScalar(1 - 0.3 * inverted);
  for (let i = 0, j = 0; i < v.length; i += 3, j += 4) {
    const stretch = masks[j + 3] * (shape.headSize - 1);
    v[i] += (v[i] - head.x) * stretch;
    v[i + 1] += (v[i + 1] - head.y) * stretch;
    v[i + 2] += (v[i + 2] - head.z) * stretch;
    for (let k = 0; k < 3; k++) {
      const w = k === 2 ? prepared.chestProfile[i] : masks[j + k];
      v[i] += layers[k].x * w;
      v[i + 1] += layers[k].y * w;
      v[i + 2] += layers[k].z * w;
      motion?.displace(v, i, k, w, restraint);
    }
    const flow = prepared.chestProfile[i] * Math.tanh(prepared.asset.chart[i] / 0.063);
    v[i] += outward.x * flow;
    v[i + 1] += outward.y * flow;
    v[i + 2] += outward.z * flow;
  }
  settle(v, anchor, prepared.patch);
  conserveTissue(rig, anchor, v, masks, factor);
  let bottom = Infinity;
  for (let i = 0, j = 1; i < v.length; i += 3, j += 4)
    if (masks[j] > 0.18) bottom = Math.min(bottom, v[i + 1]);
  inspect?.('gravity', v);
  const seat =
    seated && Number.isFinite(bottom)
      ? bottom + factor * (0.006 + 0.026 * shape.gluteSoft) + supportOffset
      : null;
  supportVolume(rig, v, shape, seat, bottom, smooth(0.7, 0.98, chestNormal.y));
  inspect?.('support', v);
  for (const side of ['L', 'R']) {
    const pivot = rig.position('upperarm01.' + side);
    const clavicle = rig.position('clavicle.' + side);
    const inward = clavicle.clone().sub(pivot).normalize();
    const down = root.clone().sub(clavicle).normalize();
    const arm = rig.position('lowerarm01.' + side);
    flexArm(v, rig, side, factor);
    const angle = arm.sub(pivot).normalize().dot(down);
    if (angle > 0.32) {
      const spread = inward.addScaledVector(down, -inward.dot(down)).normalize();
      const axis = arm.clone().add(down).normalize();
      const normal = down.clone().sub(arm);
      normal.addScaledVector(spread, Math.max(0.34, 0.68 - normal.dot(spread)));
      separate(
        v,
        prepared.crease.get('upperarm01.' + side),
        pivot.clone().addScaledVector(spread, 0.032 * factor),
        axis.clone().add(normal),
        axis.sub(normal),
        factor,
        0,
        smooth(0.32, 0.53, angle),
        smooth(0.65, 0.91, angle) *
          smooth(1, 0.45, shape.latMass) *
          (0.7 + 0.14 * shape.adipose + 0.08 * shape.muscle),
        shape.gender * smooth(0.21, 0.57, shape.cupsize),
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
  anchor.set(v);
  tissueContact(v, rig, masks, shape, motion?.respond, partner);
  conserveTissue(rig, anchor, v, masks, factor, 'contact');
  inspect?.('pressure', v);
  rollHip(v, rig, factor);
  innerThighs(v, rig, factor);
  chestContact(v, rig, factor);
  inspect?.('folds', v);
  anchor.set(v);
  smoothFolds(v, prepared.asset, rig);
  fairChest(v, prepared.asset, shape, thorax, prepared.chestLoft);
  conserveTissue(rig, anchor, v, masks, factor, 'folds');
  inspect?.('cleanup', v);
  unfold(prepared, v);
  const settled = supportHand(v, rig, partner, masks, shape, seat);
  shapeFolds(v, rig, factor);
  recoverVolume(rig, v, seat);
  tuck(v, rig, factor, true);
  fitNavel(v, prepared.asset.chart, factor);
  suspendChest(v, prepared.asset.chart, prepared.chestLoft, thorax, shape);
  // Bound the settled fold before support and contact apply pressure.
  relaxSkin(v, prepared, 1.2);
  compressChest(rig, anchor, v, thorax, shape, restraint);
  const compressed = lateralContact(v, rig, factor, anchor, motion?.pressure, motion?.moving);
  if (compressed && !partner) {
    const depth = [0, 0, 0, 0, 0, 0];
    const chart = prepared.asset.chart;
    for (let i = 0; i < v.length; i += 3)
      if (chart[i + 1] < 0.49 && chart[i + 1] > -0.34 && Math.abs(chart[i]) < 0.24) {
        const side =
          Number(chart[i] < 0) + (chart[i + 1] < -0.08 ? 0 : chart[i + 1] < 0.21 ? 2 : 4);
        depth[side] = Math.max(
          depth[side],
          (v[i] - anchor[i]) ** 2 +
            (v[i + 1] - anchor[i + 1]) ** 2 +
            (v[i + 2] - anchor[i + 2]) ** 2,
        );
      }
    const load = depth.map((d, i) =>
      i >= 4
        ? MathUtils.smoothstep(Math.sqrt(d) / factor, 0.001, 0.008)
        : MathUtils.smoothstep(Math.sqrt(d) / factor, 0.009, 0.027),
    );
    if (load.some(Boolean)) {
      // Record only this stage's displacement. Later edits such as breathing
      // must affect both sides of the display-volume comparison equally.
      const delta = new Float32Array(v.length);
      for (let i = 0; i < v.length; i++) delta[i] = v[i] - anchor[i];
      flankPress.set(v, { delta, load });
    }
  }
  // Resolve pad pressure after whole-arm contact. Use the same solve on
  // the unloaded mesh so display volume recovery excludes grip changes.
  prepared.model.skin.spread(v, factor);
  if (compressed) prepared.model.skin.spread(anchor, factor);
  const clear = !partner || resolvePalm(v, rig, partner, masks, shape);
  const height = supportHeight(v, prepared, root.z, factor, seat);
  return {
    ...result,
    pattern: prepared.pattern,
    unloaded: compressed ? anchor : v,
    unloadedSeat: compressed ? supportHeight(anchor, prepared, root.z, factor, seat) : height,
    settings: { ...result.settings, gluteSoft: shape.gluteSoft },
    supportPlane: seat,
    settled: settled && clear,
    seat: height,
  };
}

const contactSkin = new WeakMap<Float32Array, ReturnType<typeof contactPatch>>();

// Two rings supply the surrounding faces for relief normals and the
// neighboring base vertices for Loop stencils. Never query the cut edge.
function contactPatch(body: Prepared, tissue: Float32Array) {
  const {
    chart,
    arrays: { triangles: t },
  } = body.asset;
  // Extend only the contact response down the front of both thighs.
  // The soft abdomen mask stops at the front of the rib cage. Allow a
  // broad press to carry the adjacent flank along without extending the
  // gravity or inertia fields into the back.
  const masks = tissue.slice();
  for (let i = 0; i < chart.length; i += 3) {
    const bone = body.asset.dominant[i / 3];
    if (/^(upperleg|pelvis|root|spine)/.test(bone)) {
      const front = MathUtils.smoothstep(chart[i + 2], -0.008, 0.063);
      const amount =
        front *
        MathUtils.smoothstep(chart[i + 1], -0.4, -0.28) *
        (1 - MathUtils.smoothstep(chart[i + 1], -0.03, 0.065));
      masks[(4 * i) / 3] = Math.max(masks[(4 * i) / 3], amount);
    }
    if (!bone.startsWith('spine')) continue;
    const x = Math.abs(chart[i]),
      y = chart[i + 1],
      z = chart[i + 2];
    const flank =
      MathUtils.smoothstep(x, 0.04, 0.112) *
      MathUtils.smoothstep(y, 0.01, 0.14) *
      (1 - MathUtils.smoothstep(y, 0.26, 0.345)) *
      MathUtils.smoothstep(z, -0.096, -0.016);
    masks[(i / 3) * 4] = Math.max(masks[(i / 3) * 4], 0.16 * flank);
  }
  const faces = new Set<number>(),
    points = new Set<number>();
  for (let j = 0; j < t.length; j += 3) {
    if (masks[4 * t[j]] > 0.01 || masks[4 * t[j + 1]] > 0.01 || masks[4 * t[j + 2]] > 0.01)
      faces.add(j);
  }
  const end = faces.size * 12;
  for (let ring = 0; ring < 2; ring++) {
    for (const j of faces) for (let i = j; i < j + 3; i++) points.add(t[i]);
    for (let j = 0; j < t.length; j += 3)
      if (points.has(t[j]) || points.has(t[j + 1]) || points.has(t[j + 2])) faces.add(j);
  }
  const remap = new Map<number, number>(),
    source: number[] = [],
    indices: number[] = [];
  for (const j of faces)
    for (let i = j; i < j + 3; i++) {
      const id = t[i];
      let index = remap.get(id);
      if (index === undefined) {
        index = remap.size;
        remap.set(id, index);
        source.push(3 * id, 3 * id + 1, 3 * id + 2);
      }
      indices.push(index);
    }
  const local = Float32Array.from(source, (i) => chart[i]);

  const { pairs, adjacent } = body.asset;
  const links = Array.from(remap.keys(), (i) =>
    adjacent[i].map((e) => {
      const other = (pairs[e] + pairs[e + 1]) / 3 - i;
      return 3 * (remap.get(other) ?? -1);
    }),
  );
  const { edge } = refinement(t, chart, body.asset.form);
  const mesh = refinement(indices, local, body.asset.form, { points: [...remap.keys()], edge });
  // Average the material coordinate over each refined triangle before
  // the first pose overwrites the chart. A press can span the hip crease.
  const legWeight = new Float32Array(end / 3);
  for (let j = 0; j < end; j += 3) {
    const { triangles, positions } = mesh;
    const y =
      (positions[3 * triangles[j] + 1] +
        positions[3 * triangles[j + 1] + 1] +
        positions[3 * triangles[j + 2] + 1]) /
      3;
    legWeight[j / 3] = MathUtils.smoothstep(-y, 0.01, 0.105);
  }
  return {
    end,
    legWeight,
    masks,
    source,
    local,
    links,
    weights: new Float64Array(local.length),
    direction: new Float32Array(mesh.positions.length),
    restore: new Float32Array(local.length),
    area: new Float32Array(mesh.positions.length),
    baseline: new Float32Array(mesh.positions.length),
    faces: Uint32Array.from(mesh.triangles, (i) => 3 * i),
    ...mesh,
    update(v: Float32Array, shape: Shape) {
      for (let i = 0; i < source.length; i++) local[i] = v[source[i]];
      mesh.refine(local);
      mesh.displace(mesh.positions, shape);
    },
  };
}

// A wrist can enter between samples, and skin relaxation can erase the
// indentation. Measure the residual against the same surface the artist sees.
export function resolvePalm(
  v: Float32Array,
  rig: Rig,
  partner: Rig,
  tissue: Float32Array,
  shape: Shape,
) {
  const { chart } = rig.prepared.asset;
  let mesh = contactSkin.get(chart);
  if (!mesh) {
    mesh = contactPatch(rig.prepared, tissue);
    contactSkin.set(chart, mesh);
  }
  const { masks } = mesh;
  const scale = shape.height / 170;
  const radius = (0.022 * partner.prepared.model.settings.height) / 170;
  const mobile: number[] = [];
  let near = false;
  const wrists = ['L', 'R'].map((side) => ({
    wrist: partner.position('wrist.' + side),
    elbow: partner.position('lowerarm01.' + side),
    near: false,
    axis: new Vector3(),
    pole: new Vector3(),
    thigh: 0,
    mass: 0,
    prior: 0,
    travel: 0,
  }));
  const p = new Vector3();
  for (let i = 0; i < v.length; i += 3) {
    if (masks[4 * (i / 3)] < 0.001) continue;
    p.fromArray(v, i);
    const dl = p.distanceToSquared(wrists[0].wrist),
      dr = p.distanceToSquared(wrists[1].wrist);
    const d = Math.min(dl, dr);
    const range = (radius + 0.2 * scale) ** 2;
    if (dl < range) wrists[0].near = true;
    if (dr < range) wrists[1].near = true;
    if (d < (radius + 0.086 * scale) ** 2) near = true;
    if (d < (radius + 0.25 * scale) ** 2) mobile.push(i);
  }

  // An incoming wrist may meet a resting forearm before reaching the
  // thigh. Limit the response at a rigid joint and report blocked poses.
  let free = true;
  const tri = new Triangle(),
    away = new Vector3();
  for (const { vertices, faces } of armRegions(rig.prepared))
    for (const { wrist } of wrists) {
      if (
        !vertices.some(
          (i) => p.fromArray(v, 3 * i).distanceToSquared(wrist) < (radius + 0.032 * scale) ** 2,
        )
      )
        continue;
      const normal = new Vector3(),
        pole = new Vector3();
      let best = Infinity,
        sign = 0;
      for (let j = 0; j < faces.length; j += 3) {
        tri.a.fromArray(v, faces[j]);
        if (tri.a.distanceToSquared(wrist) > (radius + 0.068 * scale) ** 2) continue;
        tri.b.fromArray(v, faces[j + 1]);
        tri.c.fromArray(v, faces[j + 2]);
        tri.closestPointToPoint(wrist, p);
        const distance = p.distanceToSquared(wrist);
        const w = Math.max(0, 1 - distance / (radius + 0.021 * scale) ** 2);
        tri.getNormal(away);
        normal.addScaledVector(away, w ** 3 * tri.getArea());
        if (distance >= best) continue;
        best = distance;
        pole.copy(p);
        sign = Math.sign(away.dot(p.sub(wrist)));
      }
      if (!normal.lengthSq()) continue;
      const overlap = radius + sign * Math.sqrt(best);
      if (overlap <= 0) continue;
      normal.normalize().negate();
      const depth = Math.min(0.009 * scale, 1.09 * overlap);
      if (overlap > 0.0085 * scale) free = false;
      // Integrate a divergence-free field. Inward travel at the pole
      // spreads into the rim and decays towards the opposite skin.
      for (const i of vertices) {
        p.fromArray(v, 3 * i);
        if (p.distanceToSquared(pole) > (0.15 * scale) ** 2) continue;
        for (let pass = 0; pass < 4; pass++) {
          away.subVectors(p, pole);
          const z = away.dot(normal);
          away.addScaledVector(normal, -z);
          const d = away.lengthSq() / (0.046 * scale) ** 2;
          const home = (0.034 * scale) ** 2;
          const amount = 0.25 * depth * Math.exp(-d - (z * z) / home);
          p.addScaledVector(normal, amount * (1 - d)).addScaledVector(away, (z * amount) / home);
        }
        p.toArray(v, 3 * i);
      }
    }
  if (!near) return free;
  const width = scale * (0.042 + 0.027 * shape.bellySoft);
  const start = v.slice(),
    arm = new Vector3();
  const forward = new Vector3(0, 0, 1).transformDirection(rig.nodes.spine03.matrixWorld);
  const side = new Vector3(1, 0, 0).transformDirection(rig.nodes.root.matrixWorld);
  const { baseline, source, local, area, faces } = mesh;
  const { restore } = mesh;
  const returnNormal = new Vector3();

  // Diffuse vectors over connected skin. During indentation the central
  // contact is pinned. During return the boundary absorbs displacement.
  const diffuse = (recovery: boolean) => {
    const weights = mesh.weights;
    for (let j = 0; j < source.length; j += 3) {
      const i = source[j],
        m = masks[(i / 3) * 4];
      let weight = 0.74 * MathUtils.smoothstep(m, 0.001, 0.065);
      if (!recovery) {
        p.fromArray(start, i);
        const d = Math.min(p.distanceTo(wrists[0].wrist), p.distanceTo(wrists[1].wrist));
        weight =
          0.72 * MathUtils.smoothstep(d / scale, 0, 0.052) * MathUtils.smoothstep(m, 0.001, 0.08);
      }
      weights[j] = weight;
    }
    for (let k = 0; k < (recovery ? 5 : 6); k++) {
      for (let j = 0; j < source.length; j += 3) {
        const edges = mesh.links[j / 3],
          weight = weights[j];
        const keep = recovery ? 0.26 : 1 - weight;
        let x = 0,
          y = 0,
          z = 0;
        if (weight)
          for (let e = 0; e < edges.length; e++) {
            const next = edges[e];
            if (next < 0) continue;
            x += restore[next];
            y += restore[next + 1];
            z += restore[next + 2];
          }
        local[j] = keep * restore[j] + (weight * x) / edges.length;
        local[j + 1] = keep * restore[j + 1] + (weight * y) / edges.length;
        local[j + 2] = keep * restore[j + 2] + (weight * z) / edges.length;
      }
      restore.set(local);
    }
  };
  let loaded = false;
  for (let pass = 0; pass < 10; pass++) {
    // The broad forearm pass often leaves the skin untouched. The wrist
    // can query that same refined surface until a load actually lands.
    if (pass !== 1 || loaded) mesh.update(v, shape);
    const { triangles: f, positions: x } = mesh;
    if (!pass) baseline.set(x);
    let depth = 0;
    for (const probe of wrists) {
      if (!probe.near) continue;
      const { wrist, axis, pole, elbow } = probe;
      let best = (pass ? radius + 0.012 * scale : 0.086 * scale) ** 2;
      const q = new Vector3(),
        n = new Vector3();
      const reach = pass ? radius + 0.012 * scale : 0.091 * scale;
      const lo = wrist.y - reach,
        hi = wrist.y + reach;
      for (let j = 0; j < mesh.end; j += 3) {
        const y0 = x[3 * f[j] + 1],
          y1 = x[3 * f[j + 1] + 1],
          y2 = x[3 * f[j + 2] + 1];
        if ((y0 < lo && y1 < lo && y2 < lo) || (y0 > hi && y1 > hi && y2 > hi)) continue;
        const a = 3 * f[j],
          b = 3 * f[j + 1],
          c = 3 * f[j + 2];
        if (
          (x[a] < wrist.x - reach && x[b] < wrist.x - reach && x[c] < wrist.x - reach) ||
          (x[a] > wrist.x + reach && x[b] > wrist.x + reach && x[c] > wrist.x + reach) ||
          (x[a + 2] < wrist.z - reach &&
            x[b + 2] < wrist.z - reach &&
            x[c + 2] < wrist.z - reach) ||
          (x[a + 2] > wrist.z + reach && x[b + 2] > wrist.z + reach && x[c + 2] > wrist.z + reach)
        )
          continue;
        tri.a.fromArray(x, a);
        tri.b.fromArray(x, b);
        tri.c.fromArray(x, c);
        tri.closestPointToPoint(wrist, p);
        const d = p.distanceToSquared(wrist);
        if (pass === 0) {
          const a = tri.getMidpoint(away).distanceToSquared(wrist) / (0.091 * scale) ** 2;
          if (a < 1) {
            // A folded lap puts abdominal normals inside the same search
            // radius. Give the skin directly beneath the wrist priority.
            const core = mesh.legWeight[j / 3] * Math.max(0, 1 - 4 * a) ** 3;
            const w = tri.getArea() * (1 - a) ** 3 * (1 + 8 * core);
            probe.mass += w;
            probe.thigh += w * mesh.legWeight[j / 3];
            axis.addScaledVector(tri.getNormal(away), w);
          }
        }
        if (d >= best) continue;
        best = d;
        q.copy(p);
        tri.getNormal(n);
      }
      // Resolve the arm against the incoming skin before narrowing the
      // search to the wrist. The contact frame is fixed for the solve.
      if (!pass) {
        if (axis.lengthSq() < 1e-14) continue;
        probe.thigh /= probe.mass;
        axis.normalize();
        const dir = arm.subVectors(elbow, wrist).normalize();
        const tilt = axis.dot(dir);
        const load =
          (1 - MathUtils.smoothstep(Math.sqrt(best) / scale, 0.021, 0.085)) *
          (1 - MathUtils.smoothstep(tilt, -0.1, 0.35)) *
          MathUtils.smoothstep(tilt, -0.98, -0.75);
        if (!load) continue;
        const push = axis.clone().addScaledVector(dir, -tilt).normalize();
        const cross = push.clone().cross(dir);
        const tangent = dir.clone().addScaledVector(axis, -tilt).normalize();
        // Let the flank slide around a tapered forearm. Integrate in
        // short steps to avoid folding the skin across the contact line.
        const slide = push
          .clone()
          .addScaledVector(axis, -0.81 * push.dot(axis))
          .normalize();
        for (const i of mobile) {
          const weight = (load * MathUtils.smoothstep(masks[(4 * i) / 3], 0.001, 0.14)) / 5;
          for (let j = 0; j < 5; j++) {
            p.fromArray(v, i).sub(wrist);
            const along = p.dot(dir),
              h = p.dot(axis);
            const radial = Math.max(0, p.lengthSq() - h * h);
            const heel =
              weight *
              MathUtils.clamp(0.6 * (h + 1.75 * radius), 0, 0.015 * scale) *
              MathUtils.smoothstep(-p.dot(tangent), 0, 0.025 * scale) *
              Math.max(0, 1 - radial / (0.162 * scale) ** 2) ** 4;
            const reach =
              radius * (0.034 / 0.022) +
              0.09 * along +
              0.014 * scale * MathUtils.smoothstep(along, 0.05 * scale, 0.12 * scale);
            const travel =
              weight *
              MathUtils.clamp(2.35 * (reach + p.dot(push)), 0, 0.071 * scale) *
              MathUtils.smoothstep(along, 0.016 * scale, 0.074 * scale) *
              (1 - MathUtils.smoothstep(along, 0.174 * scale, 0.238 * scale)) *
              Math.max(0, 1 - (p.dot(cross) / (0.16 * scale)) ** 2) ** 4;
            if (!heel && !travel) break;
            depth = Math.max(depth, heel, travel);
            p.fromArray(v, i)
              .addScaledVector(axis, -heel)
              .addScaledVector(slide, -travel)
              .toArray(v, i);
          }
        }
        continue;
      }
      if (!n.lengthSq()) continue;
      if (pass === 1 || !axis.lengthSq()) {
        if (!axis.lengthSq()) axis.copy(n);
        axis.normalize();
        pole.copy(wrist).addScaledVector(axis, away.subVectors(q, wrist).dot(axis));
      }
      away.subVectors(wrist, q);
      const overlap = radius - (away.dot(n) < 0 ? -1 : 1) * Math.sqrt(best);
      if (overlap <= 0) continue;
      depth = Math.max(depth, overlap);
      arm.subVectors(elbow, wrist).normalize();
      // Broaden the first wrist correction at shallow approach angles.
      const tilt = arm.dot(axis);
      arm.addScaledVector(axis, -tilt);
      const pressure =
        pass > 1
          ? 0
          : MathUtils.smoothstep(arm.length(), 0.12, 0.55) *
            (1 - MathUtils.smoothstep(tilt, -0.12, 0.37));

      // The axial response uses the fitted abdominal decay length.
      // Blend it out for a glancing forearm, which loads a broader patch.
      const direct = MathUtils.smoothstep(tilt, 0.4, 0.85);
      const spacing = radius / 24;
      const profile =
        pass === 1 && direct
          ? indentation(
              overlap,
              0.03 * scale,
              spacing,
              radius,
              Math.ceil((radius + 0.1 * scale) / spacing),
            )
          : null;
      // Bound the secant step when the closest triangle changes.
      const gain =
        pass > 2 && probe.prior > overlap
          ? MathUtils.clamp(probe.travel / (probe.prior - overlap), 1, 2.5)
          : 1;
      const step = Math.min(0.03 * scale, overlap) * (pass === 1 ? 0.84 : gain);
      probe.prior = overlap;
      probe.travel = step;
      for (const i of mobile) {
        p.fromArray(v, i).sub(pole);
        const d2 = p.addScaledVector(axis, p.dot(axis) * 0.32).lengthSq();
        let palm = Math.max(0, 1 - d2 / (4 * width * width * (1 + 2.86 * pressure))) ** 4;

        // Only the initial normal press displaces the surrounding membrane.
        // Subsequent steps correct the residual directly under the tip.
        if (direct) {
          const r = away.fromArray(start, i).sub(pole).length() / spacing;
          p.lerp(away, direct);
          const j = Math.floor(r);
          const response = !profile
            ? Math.exp(-0.5 * ((r * spacing) / (radius * (1 + 0.6 * probe.thigh))) ** 2)
            : j + 1 < profile.length
              ? (profile[j] + (profile[j + 1] - profile[j]) * (r - j)) / profile[0]
              : 0;
          palm += direct * (response - palm);
          // Distribute a thigh load across the quadriceps rather than
          // concentrating the residual in one ring of skin.
          if (probe.thigh) {
            const spread = Math.exp(-0.5 * ((r * spacing) / (1.75 * radius)) ** 2);
            palm += probe.thigh * direct * (spread - palm);
          }
        }
        if (!palm) continue;
        const weight = MathUtils.smoothstep(masks[4 * (i / 3)], 0, 0.27);
        const travel = step * weight * palm;
        p.addScaledVector(axis, -p.dot(axis))
          .multiplyScalar((0.08 * travel) / width)
          .addScaledVector(axis, -travel);
        v[i] += p.x;
        v[i + 1] += p.y;
        v[i + 2] += p.z;
      }
    }

    if (!pass) {
      loaded = depth > 0;
      continue;
    }
    if (pass === 1) {
      if (!depth && !loaded) return free;
      for (let j = 0; j < source.length; j++) restore[j] = v[source[j]] - start[source[j]];
      diffuse(false);
      for (let j = 0; j < source.length; j++) v[source[j]] = start[source[j]] + restore[j];
    }
    // Return a thigh load locally along the posed surface normals.
    // The abdomen shares one pressure across its two flanks. Measure
    // the swept volume after relief and refine its return direction
    // through the same stencil. Keep pressure off the loaded skin.
    // Keep the first volume solve coupled to the broad press. Let
    // subsequent small wrist corrections settle before integrating
    // again, reserving the final three passes for volume and contact.
    if (pass >= 2 && depth > 0.0001 * scale && pass < 7) continue;
    if (depth || pass === 1) mesh.update(v, shape);
    flux(baseline, x, faces, area);
    let error = 0;
    for (let i = 0; i < x.length; i++) error += (x[i] - baseline[i]) * area[i];
    if (depth < 0.0001 * scale && Math.abs(error) < 0.000003) return free;
    if (pass === 9) return free && depth < 0.0005 * scale && Math.abs(error) < 0.000012;
    // Freeze the direction of volume recovery in the incoming frame.
    // Recomputing from partially restored skin creates positive feedback
    // near the edge of the dent when the hand advances.
    if (pass === 1)
      for (let j = 0; j < source.length; j += 3) {
        const i = source[j],
          a = chart[i],
          y = chart[i + 1],
          z = chart[i + 2];

        let clearance = 1,
          leg = 0,
          nearby = 0;
        for (const { wrist, elbow, thigh, travel } of wrists) {
          p.fromArray(start, i).sub(wrist);
          if (travel && thigh) {
            leg = Math.max(leg, thigh);
            nearby = Math.max(
              nearby,
              thigh * (1 - MathUtils.smoothstep(p.length() / scale, 0.09, 0.21)),
            );
          }
          arm.subVectors(elbow, wrist).normalize();
          p.addScaledVector(arm, -MathUtils.clamp(p.dot(arm), -0.03 * scale, 0.205 * scale));
          clearance = Math.min(clearance, p.length() / scale);
        }
        const w =
          MathUtils.smoothstep(masks[4 * (i / 3)], 0.002, 0.15) *
          MathUtils.smoothstep(clearance, 0.049, 0.195) *
          MathUtils.smoothstep(Math.abs(a), -0.05, 0.112) *
          MathUtils.smoothstep(z, -0.084, 0.014) *
          MathUtils.smoothstep(y, -0.09, 0.055) *
          MathUtils.smoothstep(0.32 - y, 0, 0.14);
        p.copy(forward)
          .addScaledVector(side, Math.tanh(a / 0.122))
          .multiplyScalar(w * (1 - leg));
        if (nearby) {
          const norm = returnNormal.fromArray(area, j).normalize();
          const strength =
            nearby *
            MathUtils.smoothstep(clearance, 0.036, 0.085) *
            MathUtils.smoothstep(masks[(4 * i) / 3], 0.01, 0.28);
          p.addScaledVector(norm, strength);
        }
        p.toArray(restore, j);
      }
    if (pass === 1) {
      diffuse(true);
      mesh.refine(restore);
      mesh.direction.set(x);
    }
    let slope = 0;
    for (let j = 0; j < x.length; j++) slope += mesh.direction[j] * area[j];
    if (slope <= 1e-6) return false;
    const amount = MathUtils.clamp(-error / slope, -0.06 * scale, 0.06 * scale);
    for (let j = 0; j < source.length; j++) v[source[j]] += amount * restore[j];
  }
  return false;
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
      minimum = Math.min(minimum, v[i + 1] - prepared.relief[i / 3]);
  return Number.isFinite(minimum) ? minimum : seat;
}
// A cut-out names the body vertex of each point and finds its split edges.
type Patch = { points: number[]; edge: (a: number, b: number) => number };
// Loop subdivision with shared edge indices. Build the stencil once for every pose.
function refinement(indices: ArrayLike<number>, chart: Float32Array, form: Form, patch?: Patch) {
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
  const offsets = new Uint32Array(edges.length * 4);
  for (let i = 0; i < edges.length; i++) {
    const [a, b, c, d = c] = edges[i];
    offsets.set([3 * a, 3 * b, 3 * c, 3 * d], 4 * i);
  }
  const positions = new Float32Array((count + edges.length) * 3);
  function refine(input: Float32Array, region?: { old: Uint32Array; edges: Uint32Array }) {
    const oldCount = region?.old.length ?? count;
    for (let j = 0; j < oldCount; j++) {
      const i = region ? region.old[j] : j;
      const list = stencils[i];
      const weight = list.length === 3 ? 3 / 16 : 3 / (8 * list.length);
      let x = 0,
        y = 0,
        z = 0;
      for (let j = 0; j < list.length; j++) {
        const n = list[j];
        x += input[n];
        y += input[n + 1];
        z += input[n + 2];
      }
      const keep = 1 - list.length * weight,
        p = i * 3;
      positions[p] = input[p] * keep + x * weight;
      positions[p + 1] = input[p + 1] * keep + y * weight;
      positions[p + 2] = input[p + 2] * keep + z * weight;
    }
    const end = region ? region.edges.length : offsets.length / 4;
    for (let k = 0; k < end; k++) {
      const edge = region ? region.edges[k] : k;
      const i = edge * 4,
        p = (count + edge) * 3;
      const a = offsets[i],
        b = offsets[i + 1],
        c = offsets[i + 2],
        d = offsets[i + 3];
      positions[p] = (input[a] + input[b]) * 0.375 + (input[c] + input[d]) * 0.125;
      positions[p + 1] =
        (input[a + 1] + input[b + 1]) * 0.375 + (input[c + 1] + input[d + 1]) * 0.125;
      positions[p + 2] =
        (input[a + 2] + input[b + 2]) * 0.375 + (input[c + 2] + input[d + 2]) * 0.125;
    }
  }
  refine(chart);
  const ids = patch && [
    ...patch.points,
    ...edges.map(([a, b]) => patch.edge(patch.points[a], patch.points[b])),
  ];
  const displace = reliefMap(form, triangles, ids);
  const edge = (a: number, b: number) =>
    count + (lookup.get(Math.min(a, b) * count + Math.max(a, b)) ?? 0);
  return { refine, displace, positions, triangles, edge };
}
// A pose evaluation owns a fresh vertex buffer. Unloaded controls, copied
// meshes and unrelated renders must not inherit a previous frame's dent.
const flankPress = new WeakMap<Float32Array, { delta: Float32Array; load: number[] }>();
export function subdivision({ arrays, chart, form }: Asset) {
  const { refine, displace, positions, triangles } = refinement(arrays.triangles, chart, form);
  const contact = volumeConstraint(positions, triangles, true);
  const before = new Float32Array(positions.length),
    area = before.slice();
  const free: number[] = [];
  for (let i = 0; i < positions.length; i += 3) {
    const x = Math.abs(positions[i]),
      y = positions[i + 1];
    // Use a separate return region above the pelvis for hand contact
    // on the abdomen. Keep the navel, spine and hip fold stationary.
    const thigh = y < -0.08;
    const upper = y >= 0.23;
    const w = upper
      ? MathUtils.smoothstep(y, 0.23, 0.32) *
        (1 - MathUtils.smoothstep(y, 0.44, 0.51)) *
        MathUtils.smoothstep(x, 0.03, 0.085) *
        (1 - MathUtils.smoothstep(x, 0.19, 0.26)) *
        (1 - MathUtils.smoothstep(positions[i + 2], -0.04, 0.015))
      : MathUtils.smoothstep(x, 0.035, 0.085) *
        (thigh
          ? MathUtils.smoothstep(y, -0.4, -0.3) * (1 - MathUtils.smoothstep(y, -0.17, -0.08))
          : MathUtils.smoothstep(y, 0, 0.075) *
            (1 - MathUtils.smoothstep(y, 0.15, 0.23)) *
            (1 - MathUtils.smoothstep(x, 0.155, 0.19)));
    if (w) {
      free.push(i, w, Number(positions[i] < 0) + (thigh ? 0 : upper ? 4 : 2));
      area[i] = 1;
    }
  }
  const patch: number[] = [];
  for (let j = 0; j < triangles.length; j += 3) {
    const a = 3 * triangles[j],
      b = 3 * triangles[j + 1],
      c = 3 * triangles[j + 2];
    if (area[a] || area[b] || area[c]) patch.push(a, b, c);
  }

  const offsets = Uint32Array.from(patch);
  // Find every display point influenced by the typical contact region.
  // Subdivision weights are positive, so refining a binary mask gives
  // its exact support. Include one ring for the relief normal, another
  // for incident volume triangles and a last ring for boundary normals.
  const mask = new Float32Array(chart.length);
  for (let i = 0; i < chart.length; i += 3)
    if (Math.abs(chart[i]) < 0.51 && chart[i + 1] < 0.53 && chart[i + 1] > -0.6) mask[i] = 1;
  area.fill(0);
  refine(mask);
  const region: number[] = [];
  for (let ring = 0; ring < 3; ring++) {
    for (let i = 0; i < triangles.length; i += 3) {
      const a = triangles[i],
        b = triangles[i + 1],
        c = triangles[i + 2];
      if (positions[3 * a] || positions[3 * b] || positions[3 * c]) {
        area[3 * a] = area[3 * b] = area[3 * c] = 1;
        if (ring === 1) region.push(a, b, c);
      }
    }
    positions.set(area);
  }
  const old: number[] = [],
    edges: number[] = [];
  for (let i = 0; i < positions.length; i += 3)
    if (area[i]) {
      if (i < chart.length) old.push(i / 3);
      else edges.push((i - chart.length) / 3);
    }
  const partial = { old: Uint32Array.from(old), edges: Uint32Array.from(edges) };
  const active = Uint32Array.from(region);
  refine(chart);

  // Six times signed volume, matching the scale of the flux gradient.
  function volume(v: Float32Array, triangles: Uint32Array) {
    let sum = 0;
    for (let j = 0; j < triangles.length; j += 3) {
      const a = 3 * triangles[j],
        b = 3 * triangles[j + 1],
        c = 3 * triangles[j + 2];
      sum +=
        v[a] * (v[b + 1] * v[c + 2] - v[b + 2] * v[c + 1]) +
        v[a + 1] * (v[b + 2] * v[c] - v[b] * v[c + 2]) +
        v[a + 2] * (v[b] * v[c + 1] - v[b + 1] * v[c]);
    }
    return sum;
  }
  return {
    triangles,
    positions,
    update(input: Float32Array, shape?: Shape, seat: number | null = null, root?: Vector3) {
      const press = shape && flankPress.get(input);
      let sample = active;
      if (press && shape) {
        for (let i = 0; i < input.length; i += 3)
          if (!mask[i] && (press.delta[i] || press.delta[i + 1] || press.delta[i + 2])) {
            sample = triangles;
            break;
          }
        for (let i = 0; i < input.length; i++) before[i] = input[i] - press.delta[i];
        refine(before, sample === active ? partial : undefined);
        displace(positions, shape);
        before.set(positions);
      }
      refine(input);
      if (!shape) return;
      displace(positions, shape);
      if (press) {
        // Loop smoothing removes volume, while normal relief on stretched
        // triangles adds it. Return the net difference on unloaded skin of
        // the affected regions, leaving the fingertip contact area alone.
        flux(positions, positions, offsets, area);
        const change = volume(positions, sample) - volume(before, sample);
        let derivative = 0;
        for (let j = 0; j < free.length; j += 3) {
          const i = free[j],
            normal = Math.hypot(area[i], area[i + 1], area[i + 2]);
          const d =
            ((before[i] - positions[i]) * area[i] +
              (before[i + 1] - positions[i + 1]) * area[i + 1] +
              (before[i + 2] - positions[i + 2]) * area[i + 2]) /
            (normal || 1);
          const w =
            press.load[free[j + 2]] * free[j + 1] * (1 - MathUtils.smoothstep(d, 0.002, 0.01));
          derivative += w * normal;
          before[i] = w / (normal || 1);
        }
        const step = MathUtils.clamp(change / Math.max(derivative, 0.001), -0.001, 0.001);
        for (let j = 0; j < free.length; j += 3) {
          const i = free[j];
          for (let k = i; k < i + 3; k++) positions[k] -= step * before[i] * area[k];
        }
      }
      if (seat === null || !root) return;
      contact.seat(positions, shape, seat, root);
    },
  };
}

const forearms = new WeakMap<
  Float32Array,
  { side: string; vertices: number[]; faces: number[] }[]
>();
function armRegions({ asset }: Prepared) {
  let arms = forearms.get(asset.chart);
  if (!arms) {
    const t = asset.arrays.triangles;
    arms = ['L', 'R'].map((side) => {
      const vertices = asset.dominant.flatMap((bone, i) =>
        bone.endsWith(side) && /^(lowerarm|wrist|metacarpal|finger)/.test(bone) ? [i] : [],
      );
      const region = new Set(vertices),
        faces: number[] = [];
      for (let j = 0; j < t.length; j += 3)
        if (region.has(t[j]) && region.has(t[j + 1]) && region.has(t[j + 2]))
          faces.push(3 * t[j], 3 * t[j + 1], 3 * t[j + 2]);
      return { side, vertices, faces };
    });
    forearms.set(asset.chart, arms);
  }
  return arms;
}
// Fit a smooth pressure field along the forearm. Each transverse section
// shortens along the load and widens across it with unit area determinant.
export function yieldArm(
  arm: Rig,
  skin: Float32Array,
  torso: Rig,
  shape: Shape,
  body: Float32Array,
  mask: Float32Array,
) {
  const { chart } = torso.prepared.asset;
  let mesh = contactSkin.get(chart);
  if (!mesh) {
    mesh = contactPatch(torso.prepared, mask);
    contactSkin.set(chart, mesh);
  }
  mesh.update(body, shape);

  const scale = arm.prepared.model.settings.height / 170;
  const p = new Vector3(),
    n = new Vector3();
  for (const { side, vertices } of armRegions(arm.prepared)) {
    const wrist = arm.position('wrist.' + side),
      axis = arm.position('lowerarm01.' + side).sub(wrist);
    const length = axis.length() / scale;
    axis.normalize();
    const samples = [];
    for (let j = 0; j < mesh.positions.length; j += 3) {
      p.fromArray(mesh.positions, j)
        .sub(wrist)
        .multiplyScalar(1 / scale);
      const t = p.dot(axis);
      if (t < -0.065 || t > length) continue;
      p.addScaledVector(axis, -t);
      if (p.lengthSq() < 0.065 ** 2) samples.push({ t, r: p.clone() });
    }
    if (!samples.length) continue;
    // Only sections within 55 mm can contribute to the support radius.
    // Preserve the original skin order for displacement accumulation.
    const bins = Array.from(
      { length: Math.ceil((length + 0.11) / 0.055) + 2 },
      () => [] as number[],
    );
    const points: { i: number; t: number; r: Vector3; penalty: number }[] = [];
    for (const i of vertices) {
      p.fromArray(skin, 3 * i)
        .sub(wrist)
        .multiplyScalar(1 / scale);
      const t = p.dot(axis);
      if (t < -0.09 || t > length) continue;
      p.addScaledVector(axis, -t);
      if (p.lengthSq() < 0.09 ** 2) {
        const bin = Math.floor(t / 0.055) + 2;
        bins[bin].push(points.length);
        points.push({
          i,
          t,
          r: p.clone(),
          penalty: 0.06 * MathUtils.smoothstep(p.length(), 0.062, 0.09),
        });
      }
    }
    let active = 0;
    for (const sample of samples) {
      const d = sample.r.length();
      n.copy(sample.r).normalize();
      let radius = 0;
      const bin = Math.floor(sample.t / 0.055) + 2;
      for (let j = Math.max(0, bin - 1); j <= bin + 1; j++)
        for (const index of bins[j]) {
          const point = points[index];
          const dt = point.t - sample.t;
          if (Math.abs(dt) < 0.055)
            radius = Math.max(
              radius,
              Math.min(0.06, point.r.dot(n)) - (dt * dt) / 0.05 - point.penalty,
            );
        }
      const influence =
        MathUtils.smoothstep(sample.t, -0.065, -0.025) *
        (1 - MathUtils.smoothstep(sample.t, length * 0.86, length)) *
        MathUtils.smoothstep(d, 0, 0.009) *
        (1 - MathUtils.smoothstep(d, 0.055, 0.065));
      sample.r.copy(n).multiplyScalar(-influence * MathUtils.clamp(radius - d - 0.0002, 0, 0.019));
      if (sample.r.lengthSq()) samples[active++] = sample;
    }
    samples.length = active;
    if (!active) continue;
    for (const { i, t, r } of points) {
      n.setScalar(0);
      let weight = 0;
      for (const sample of samples) {
        if (Math.abs(sample.t - t) >= 0.057) continue;
        const a = 1 - ((sample.t - t) / 0.057) ** 2;
        const w = a ** 3 * sample.r.lengthSq();
        n.addScaledVector(sample.r, w);
        weight += w;
      }
      const fade =
        (1 - MathUtils.smoothstep(r.length(), 0.057, 0.09)) *
        MathUtils.smoothstep(t, -0.078, -0.018) *
        (1 - MathUtils.smoothstep(t, length * 0.66, length * 0.96));
      if (!weight || !fade) continue;
      n.multiplyScalar(fade / (weight + 0.000001));
      const shift = n.length();
      if (!shift) continue;
      n.normalize();
      const k = Math.min(0.23, shift / (0.044 + 0.135 * Math.max(0, t)));
      const x = r.dot(n);
      p.copy(r)
        .addScaledVector(n, -x)
        .multiplyScalar(k / (1 - k))
        .addScaledVector(n, 0.69 * shift - k * x);
      p.multiplyScalar(scale)
        .add(n.fromArray(skin, 3 * i))
        .toArray(skin, 3 * i);
    }
  }
}
