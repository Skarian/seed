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
    if (!/^(upper|lower|pelvis|spine|root|shoulder|clavicle)/.test(dominant[i])) continue;
    rows.push(
      i * 3,
      list.length,
      ...list.map((j) => (pairs[j] === i * 3 ? pairs[j + 1] : pairs[j])),
    );
  }
  return {
    meta,
    arrays,
    dominant,
    adjacent,
    pairs: new Float32Array(pairs),
    folds: new Uint32Array(rows),
  };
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
  meta.knots.forEach(([gender, muscle, weight, cupsize], i) => {
    const w =
      (gender ? s.gender : 1 - s.gender) *
      bracket(s.muscle, muscle) *
      bracket(s.weight, weight) *
      bracket(s.cupsize, cupsize);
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
  return { settings: s, vertices, heads, rest, inverse, reference };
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
  const { meta, arrays: a } = asset,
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
