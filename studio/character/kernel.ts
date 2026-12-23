import { fairAreola, shapeSkin, unpackForm } from './form.ts';
import { tissueChart, fitTissue, fingerWeights } from '../tissue.ts';
import type { Asset, Model, Pose, Shape } from '../types.ts';
// Browser/Node adapter for NAVER Anny, Apache-2.0. See THIRD_PARTY.md.
// Portions Copyright (C) 2025 NAVER Corporation. Adapted for Still Lab in 2026.
// Shape, rest orientation, FK, and skinning follow the pinned upstream model.
import { Matrix, SingularValueDecomposition } from 'ml-matrix';
import { Matrix4, Quaternion, Vector3 } from 'three';
import config from './config.json' with { type: 'json' };

export { config };
const clamp = (v: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, v));
export function sanitize(input: Shape = {}) {
  const s: Shape = { ...config.defaults };
  for (const k of Object.keys(s)) if (Number.isFinite(input[k])) s[k] = input[k];
  s.gender = clamp(s.gender, 0, 1);
  s.height = clamp(s.height, config.heightRange[0], config.heightRange[1]);
  for (const k of ['muscle', 'weight', 'cupsize']) s[k] = clamp(s[k], 0, 1);
  for (const r of config.regions) s[r.key] = clamp(s[r.key], r.min, r.max);
  return s;
}
export function unpack(meta: typeof import('./anny.json'), buffer: ArrayBuffer) {
  if (buffer.byteLength !== meta.byteLength)
    throw new Error('Character data is incomplete. Reload to try again.');
  const arrays: Record<string, Float32Array | Uint32Array> = {};
  const learned = (name: 'skin' | 'relief') => {
    const { offset, length, slots, points } = meta.form.sections[name];
    return {
      data: new Int16Array(buffer, offset, length),
      slots: new Uint32Array(buffer, slots, points),
    };
  };
  for (const [name, section] of Object.entries(meta.sections)) {
    const Type = section.type === '<u4' ? Uint32Array : Float32Array;
    arrays[name] = new Type(buffer, section.offset, section.length);
  }
  const dominant = Array.from({ length: meta.vertexCount }, (_, i) => {
    const offset = i * meta.influences;
    let best = offset;
    for (let j = offset + 1; j < offset + meta.influences; j++)
      if (arrays.weights[j] > arrays.weights[best]) best = j;
    return meta.boneLabels[arrays.boneIndices[best]];
  });
  const adjacent = Array.from({ length: meta.vertexCount }, () => new Array<number>());
  const pairs: number[] = [];
  const { triangles } = arrays;
  for (let i = 0; i < triangles.length; i++) {
    const a = triangles[i],
      b = triangles[i % 3 === 2 ? i - 2 : i + 1];
    if (a >= b) continue;
    adjacent[a].push(pairs.length);
    adjacent[b].push(pairs.length);
    pairs.push(a * 3, b * 3, 0);
  }
  const rows: number[] = [];
  for (const [i, list] of adjacent.entries()) {
    if (
      !/^(upper|lower|pelvis|spine|root|shoulder|clavicle|finger.-1|metacarpal)/.test(dominant[i])
    )
      continue;
    rows.push(
      i * 3,
      list.length,
      ...list.map((j) => (pairs[j] === i * 3 ? pairs[j + 1] : pairs[j])),
    );
  }
  const chart = tissueChart(meta, arrays);
  return {
    meta,
    chart,
    fairAreola: fairAreola(chart, pairs),
    form: unpackForm(meta.form, { skin: learned('skin'), relief: learned('relief') }),
    sculpt: sculptFields(meta, arrays, adjacent, pairs),
    arrays,
    dominant,
    adjacent,
    pairs: new Float32Array(pairs),
    folds: new Uint32Array(rows),
  };
}

// Material coordinates from a neutral pair of shapes. These weights stay on
// the same skin vertices when body fat, lengths or rotations change.
function sculptFields(
  meta: typeof import('./anny.json'),
  arrays: Record<string, Float32Array | Uint32Array>,
  adjacent: number[][],
  pairs: number[],
) {
  const indices = meta.knots.flatMap((k, i) =>
    k[4] === config.adultAges[0] && k.slice(1, 4).every((x) => x === 0.5) ? [i] : [],
  );
  const neutral = (data: ArrayLike<number>, n: number) => {
    const out = new Float64Array(n * 3);
    for (const i of indices) blendInto(out, data, i * n * 3, 1 / indices.length);
    return out;
  };
  const skin = neutral(arrays.vertices, meta.vertexCount);
  const joints = neutral(arrays.heads, meta.boneCount);
  const fields: Record<string, Float64Array> = {};
  const field = (key: string) => (fields[key] ??= new Float64Array(skin.length));
  const bell = (t: number) => Math.max(0, 1 - t * t) ** 2;
  const dome = (t: number) =>
    Math.sqrt(Math.max(0, 1 - t * t)) *
    bell(t * 0.62) *
    Math.min(1, Math.max(0, (1 - Math.abs(t)) * 5));
  const ease = (n: number) => {
    const t = clamp(n, 0, 1);
    return t * t * (3 - 2 * t);
  };
  for (let i = 0; i < skin.length; i += 3) {
    const raw = skin[i] - joints[0],
      side = Math.sign(raw),
      x = Math.abs(raw),
      y = skin[i + 2] - joints[2],
      z = joints[1] - skin[i + 1];
    const add = (key: string, dx: number, dy: number, dz: number) => {
      const f = field(key);
      f[i] += side * dx;
      f[i + 1] -= dz;
      f[i + 2] += dy;
    };
    const front = ease((z + 0.015) / 0.116),
      back = ease((0.015 - z) / 0.105);
    const outer = ease(x / 0.155) * ease((0.31 - x) / 0.092);
    const chest = dome((y - 0.36) / 0.141) * dome((x - 0.086) / 0.11) * front;
    add(
      'pecMass',
      0.015 * chest,
      0,
      0.021 * dome((y - 0.419) / 0.132) * dome((x - 0.08) / 0.146) * front,
    );
    add(
      'latMass',
      0.054 * outer * bell((y - 0.305) / 0.179) * bell(x / 0.268) * 2.4,
      0,
      -0.027 * back * bell((y - 0.33) / 0.2) * outer,
    );
    // The axillary fold belongs to both regions. Reduce both offsets
    // where the inner arm and side of the thorax meet.
    const fold = ease((y - 0.212) / 0.185) * ease((x - 0.078) / 0.065);
    const trunk = bell((y - 0.135) / 0.529) * ease((0.303 - x) / 0.116) * (1 - 0.73 * fold);
    add('adipose', 0.047 * trunk * ease(x / 0.156), 0, 0.35 * trunk * z);
    const flank = bell((y - 0.128) / 0.272) * outer * bell(x / 0.32);
    add('flank', 0.064 * flank, 0, -0.043 * flank * back);
    const taper = bell((y - 0.177) / 0.162) * bell(x / 0.295);
    add('cinch', -0.4 * x * taper, 0, -0.23 * z * taper);
    add('highHip', 0.047 * outer * bell((y - 0.027) / 0.144), 0, 0);
    add('outerHip', 0.052 * outer * bell((y + 0.089) / 0.181), 0, 0);
  }
  const segments = [
    ['upperarm01', 'lowerarm01', 'deltMass', 0.11, 0.405, 0.82],
    ['upperarm01', 'lowerarm01', 'armMass', 0.56, 0.61, 0.8],
    ['lowerarm01', 'wrist', 'foreMass', 0.32, 0.65, 0.69],
    ['upperleg01', 'lowerleg01', 'quadMass', 0.46, 0.6, 0.49],
    ['lowerleg01', 'foot', 'calfMass', 0.38, 0.593, 0.55],
  ] as const;
  for (const [a, b, key, center, width, strength] of segments) {
    const leg = a.includes('leg');
    const start = meta.boneLabels.indexOf(a + '.L') * 3,
      end = meta.boneLabels.indexOf(b + '.L') * 3;
    const origin = new Vector3().fromArray(joints, start);
    const axis = new Vector3().fromArray(joints, end).sub(origin);
    const delta = new Vector3();
    for (let i = 0; i < skin.length; i += 3) {
      const sign = Math.sign(skin[i]);
      delta.set(Math.abs(skin[i]), skin[i + 1], skin[i + 2]).sub(origin);
      const t = delta.dot(axis) / axis.lengthSq();
      const w = bell((t - center) / width);
      if (!w) continue;
      delta.addScaledVector(axis, -t);
      const influence =
        w *
        ease(((leg ? 0.168 : 0.117) - delta.length()) / (leg ? 0.059 : 0.042)) *
        ease(Math.abs(skin[i]) / (leg ? 0.083 : 0.172));
      const room = leg ? 1 : 0.18 + 0.82 * ease((delta.x + 0.064) / 0.065 + t * 0.63);
      delta.x *= sign;
      for (let k = 0; k < 3; k++) {
        const d = influence * delta.getComponent(k) * room;
        field(key)[i + k] += d * strength;
        const tissue = leg ? 0.38 : 0.5 * room * (key === 'deltMass' ? 0.55 : 1);
        fields.adipose[i + k] +=
          delta.getComponent(k) *
          tissue *
          Math.sqrt(influence) *
          ease((0.86 - Math.abs(t - 0.45)) / 0.42);
        field(leg ? 'legBias' : 'armBias')[i + k] += d * 0.205 * sign;
      }
    }
  }
  const sculpt: Record<string, Float32Array> = {};
  for (const [key, f] of Object.entries(fields)) {
    const sparse: number[] = [];
    for (let i = 0; i < f.length; i++) {
      const links = adjacent[Math.floor(i / 3)];
      let sum = 0;
      for (const j of links) sum += f[pairs[j] + pairs[j + 1] - i + 2 * (i % 3)];
      const value = 0.6 * f[i] + (0.4 * sum) / links.length;
      if (Math.abs(value) > 1e-8) sparse.push(i, value);
    }
    sculpt[key] = new Float32Array(sparse);
  }
  return sculpt;
}
function bracket(value: number, knot: number) {
  return Math.max(0, 1 - Math.abs(value - knot) * 2);
}
function blendInto(out: Float64Array, array: ArrayLike<number>, offset: number, weight: number) {
  if (!weight) return;
  for (let i = 0; i < out.length; i++) out[i] += array[offset + i] * weight;
}
function rigid(rotation: ArrayLike<number>, translation: ArrayLike<number>) {
  return new Matrix4().set(
    rotation[0],
    rotation[1],
    rotation[2],
    translation[0],
    rotation[3],
    rotation[4],
    rotation[5],
    translation[1],
    rotation[6],
    rotation[7],
    rotation[8],
    translation[2],
    0,
    0,
    0,
    1,
  );
}
function specialProcrustes(values: Float64Array) {
  const matrix = new Matrix([
    Array.from(values.slice(0, 3)),
    Array.from(values.slice(3, 6)),
    Array.from(values.slice(6, 9)),
  ]);
  const svd = new SingularValueDecomposition(matrix);
  const u = svd.leftSingularVectors,
    vt = svd.rightSingularVectors.transpose();
  let r = u.mmul(vt);
  const a = r.to1DArray();
  const det =
    a[0] * (a[4] * a[8] - a[5] * a[7]) -
    a[1] * (a[3] * a[8] - a[5] * a[6]) +
    a[2] * (a[3] * a[7] - a[4] * a[6]);
  if (det < 0) {
    for (let i = 0; i < 3; i++) u.set(i, 2, -u.get(i, 2));
    r = u.mmul(vt);
  }
  return r.to1DArray();
}
function rotateVector(degrees: number[]) {
  const v = new Vector3(...degrees).multiplyScalar(Math.PI / 180);
  const angle = v.length();
  return new Matrix4().makeRotationFromQuaternion(
    angle ? new Quaternion().setFromAxisAngle(v.divideScalar(angle), angle) : new Quaternion(),
  );
}
export function createRestModel(asset: Asset, input: Shape) {
  const s = sanitize(input),
    { meta, arrays: a } = asset,
    n = meta.vertexCount * 3,
    b = meta.boneCount;
  const vertices = new Float64Array(n),
    heads = new Float64Array(b * 3),
    covariance = new Float64Array(b * 9);
  meta.knots.forEach(([gender, muscle, weight, , age], i) => {
    const w =
      (age === config.adultAges[0] ? 1 - s.maturity : s.maturity) *
      (gender ? s.gender : 1 - s.gender) *
      bracket(s.muscle, muscle) *
      bracket(s.weight, weight);
    blendInto(vertices, a.vertices, i * n, w);
    blendInto(heads, a.heads, i * b * 3, w);
    blendInto(covariance, a.covariance, i * b * 9, w);
  });
  for (const r of config.regions)
    for (const label of r.targets) {
      const v = s[r.key],
        j = meta.localLabels.indexOf(label) * 2 + (v < 0 ? 1 : 0),
        w = Math.abs(v);
      if (j < 0)
        throw new Error('The character data needs to be refreshed. Please reload the workbench.');
      blendInto(vertices, a.localVertices, j * n, w);
      blendInto(heads, a.localHeads, j * b * 3, w);
      blendInto(covariance, a.localCovariance, j * b * 9, w);
    }
  for (const [key, field] of Object.entries(asset.sculpt)) {
    if (!s[key]) continue;
    for (let i = 0; i < field.length; i += 2) vertices[field[i]] += field[i + 1] * s[key];
  }
  fitTissue(asset, vertices, heads, s);
  asset.fairAreola(vertices, 60);
  shapeSkin(asset.form, vertices, s);
  asset.fairAreola(vertices, 14);
  const rest: Matrix4[] = [],
    inverse: Matrix4[] = [],
    reference: Matrix4[] = [],
    refTransforms = [];
  for (let i = 0; i < b; i++) {
    rest[i] = rigid(
      specialProcrustes(covariance.subarray(i * 9, i * 9 + 9)),
      heads.subarray(i * 3, i * 3 + 3),
    );
    inverse[i] = rest[i].clone().invert();
    const parent = meta.parents[i];
    const t = parent < 0 ? rest[i].clone() : refTransforms[parent].clone().multiply(rest[i]);
    reference[i] = rigid(a.referenceOrientations.subarray(i * 9, i * 9 + 9), [
      t.elements[12],
      t.elements[13],
      t.elements[14],
    ]);
    refTransforms[i] = reference[i].clone().multiply(inverse[i]);
  }
  return {
    settings: s,
    vertices,
    heads,
    rest,
    inverse,
    reference,
    skin: fingerWeights(asset, vertices, heads),
  };
}
function forwardKinematics(asset: Asset, model: Model, poseName: Pose | string) {
  const pose: { rotations: Record<string, number[]> } =
    typeof poseName === 'string'
      ? poseName === 'seated'
        ? config.poses.seated
        : config.poses.standing
      : poseName;
  if (!pose) throw new Error('Unknown pose');
  const { meta } = asset,
    transforms: Matrix4[] = [],
    poses: Matrix4[] = [],
    referenceInverse = model.reference.map((x) => x.clone().invert());
  const base = referenceInverse[0];
  for (let i = 0; i < meta.boneCount; i++) {
    const r = model.reference[i].clone();
    r.setPosition(0, 0, 0);
    const value = pose.rotations[meta.boneLabels[i]] || [0, 0, 0];
    const delta =
      value.length === 4
        ? new Matrix4().makeRotationFromQuaternion(new Quaternion(...value).normalize())
        : rotateVector(value);
    const local = r.clone().invert().multiply(delta).multiply(r);
    const parent = meta.parents[i];
    poses[i] = (parent < 0 ? base.clone() : transforms[parent].clone())
      .multiply(model.reference[i])
      .multiply(local);
    transforms[i] = poses[i].clone().multiply(referenceInverse[i]);
  }
  return poses;
}
export function poseModel(asset: Asset, model: Model, poseName: Pose | string) {
  const { meta } = asset;
  const a = model.skin,
    poses = forwardKinematics(asset, model, poseName);
  const skinMatrices = poses.map((p, i) => p.clone().multiply(model.inverse[i]));

  // Anny's native dual-quaternion skinning preserves volume under joint bends.
  // Keep its exact antipodal convention (real AND dual parts in the dot product).
  const dual = skinMatrices.map((m) => {
    const q = new Quaternion().setFromRotationMatrix(m).normalize();
    const e = m.elements,
      d = new Quaternion(e[12] * 0.5, e[13] * 0.5, e[14] * 0.5, 1).multiply(q);
    return [
      [q.x, q.y, q.z, q.w],
      [d.x, d.y, d.z, d.w],
    ];
  });
  const vertices = new Float32Array(meta.vertexCount * 3),
    influences = meta.influences;
  for (let i = 0; i < meta.vertexCount; i++) {
    const p = i * 3,
      x = model.vertices[p],
      y = model.vertices[p + 1],
      z = model.vertices[p + 2];

    const q = [0, 0, 0, 0],
      d = [0, 0, 0, 0],
      first = dual[a.boneIndices[i * influences]];
    for (let j = 0; j < influences; j++) {
      const k = i * influences + j,
        w = a.weights[k];
      if (!w) continue;
      const [r, t] = dual[a.boneIndices[k]];
      let dot = 0;
      for (let c = 0; c < 4; c++) dot += r[c] * first[0][c] + t[c] * first[1][c];
      const signed = w * (dot >= 0 ? 1 : -1);
      for (let c = 0; c < 4; c++) {
        q[c] += r[c] * signed;
        d[c] += t[c] * signed;
      }
    }
    const length = Math.hypot(...q);
    for (let c = 0; c < 4; c++) {
      q[c] /= length;
      d[c] /= length;
    }
    const [qx, qy, qz, qw] = q,
      [dx, dy, dz, dw] = d;
    const tx = 2 * (qy * z - qz * y),
      ty = 2 * (qz * x - qx * z),
      tz = 2 * (qx * y - qy * x);
    const ox = x + qw * tx + qy * tz - qz * ty + 2 * (-dw * qx + dx * qw - dy * qz + dz * qy);
    const oy = y + qw * ty + qz * tx - qx * tz + 2 * (-dw * qy + dx * qz + dy * qw - dz * qx);
    const oz = z + qw * tz + qx * ty - qy * tx + 2 * (-dw * qz - dx * qy + dy * qx + dz * qw);
    vertices[p] = ox;
    vertices[p + 1] = oy;
    vertices[p + 2] = oz;
  }
  return { vertices, poses };
}
