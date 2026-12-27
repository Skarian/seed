import { Quaternion, Vector3 } from 'three';
import type { Prepared, Rig } from '../types.ts';

export type Skin = ReturnType<typeof bindSkin>;

// Dual-quaternion skinning relative to a settled standing surface. The bind
// shape is the finished sculpt, so an upright figure reproduces it exactly.
export function bindSkin(prepared: Prepared, rig: Rig) {
  const { meta } = prepared.asset;
  const { boneIndices, weights } = prepared.model.skin;
  const bones = meta.boneLabels.map((key) => {
    const node = rig.nodes[key];
    return {
      key,
      node,
      turn: node.getWorldQuaternion(new Quaternion()).invert(),
      origin: node.getWorldPosition(new Vector3()),
    };
  });
  const start = new Uint32Array(meta.vertexCount + 1),
    indices: number[] = [],
    shares: number[] = [];
  for (let i = 0; i < meta.vertexCount; i++) {
    const order = Array.from({ length: meta.influences }, (_, j) => i * meta.influences + j)
      .filter((k) => weights[k] > 0.004)
      .sort((a, b) => weights[b] - weights[a]);
    const total = order.reduce((sum, k) => sum + weights[k], 0);
    for (const k of order) {
      indices.push(boneIndices[k]);
      shares.push(weights[k] / total);
    }
    start[i + 1] = indices.length;
  }
  const bone = Uint16Array.from(indices),
    weight = Float64Array.from(shares);
  const dual = new Float64Array(bones.length * 8),
    blend = new Float64Array(meta.vertexCount * 8);
  const q = new Quaternion(),
    p = new Vector3(),
    o = new Vector3();
  return {
    blend,
    // Read the rig's current world transforms and blend them for every vertex.
    read() {
      for (const [i, { node, turn, origin }] of bones.entries()) {
        node.matrixWorld.decompose(p, q, o);
        q.multiply(turn).normalize();
        p.sub(o.copy(origin).applyQuaternion(q));
        const k = i * 8;
        dual[k] = q.x;
        dual[k + 1] = q.y;
        dual[k + 2] = q.z;
        dual[k + 3] = q.w;
        dual[k + 4] = 0.5 * (p.x * q.w + p.y * q.z - p.z * q.y);
        dual[k + 5] = 0.5 * (p.y * q.w + p.z * q.x - p.x * q.z);
        dual[k + 6] = 0.5 * (p.z * q.w + p.x * q.y - p.y * q.x);
        dual[k + 7] = -0.5 * (p.x * q.x + p.y * q.y + p.z * q.z);
      }
      for (let v = 0, at = 0; at < blend.length; v++, at += 8) {
        const first = bone[start[v]] * 8;
        const ax = dual[first],
          ay = dual[first + 1],
          az = dual[first + 2],
          aw = dual[first + 3];
        let b0 = 0,
          b1 = 0,
          b2 = 0,
          b3 = 0,
          b4 = 0,
          b5 = 0,
          b6 = 0,
          b7 = 0;
        for (let j = start[v]; j < start[v + 1]; j++) {
          const k = bone[j] * 8;
          const dot = dual[k] * ax + dual[k + 1] * ay + dual[k + 2] * az + dual[k + 3] * aw;
          const w = dot < 0 ? -weight[j] : weight[j];
          b0 += w * dual[k];
          b1 += w * dual[k + 1];
          b2 += w * dual[k + 2];
          b3 += w * dual[k + 3];
          b4 += w * dual[k + 4];
          b5 += w * dual[k + 5];
          b6 += w * dual[k + 6];
          b7 += w * dual[k + 7];
        }
        const n = 1 / Math.sqrt(b0 * b0 + b1 * b1 + b2 * b2 + b3 * b3);
        blend[at] = b0 * n;
        blend[at + 1] = b1 * n;
        blend[at + 2] = b2 * n;
        blend[at + 3] = b3 * n;
        blend[at + 4] = b4 * n;
        blend[at + 5] = b5 * n;
        blend[at + 6] = b6 * n;
        blend[at + 7] = b7 * n;
      }
    },
  };
}

// Move bind points by their vertex weights. `owner` maps each point to the
// skin vertex that supplies its weights. `up` receives the rotated Y axis.
export function skinPoints(
  { blend }: Skin,
  bind: Float64Array,
  owner: Uint32Array | null,
  out: Float32Array | Float64Array,
  up?: Float64Array,
) {
  for (let i = 0, p = 0; p < bind.length; i++, p += 3) {
    const v = 8 * (owner ? owner[i] : i);
    const x = blend[v],
      y = blend[v + 1],
      z = blend[v + 2],
      w = blend[v + 3],
      dx = blend[v + 4],
      dy = blend[v + 5],
      dz = blend[v + 6],
      dw = blend[v + 7];
    const px = bind[p],
      py = bind[p + 1],
      pz = bind[p + 2];
    const tx = 2 * (y * pz - z * py),
      ty = 2 * (z * px - x * pz),
      tz = 2 * (x * py - y * px);
    out[p] = px + w * tx + y * tz - z * ty + 2 * (w * dx - dw * x + y * dz - z * dy);
    out[p + 1] = py + w * ty + z * tx - x * tz + 2 * (w * dy - dw * y + z * dx - x * dz);
    out[p + 2] = pz + w * tz + x * ty - y * tx + 2 * (w * dz - dw * z + x * dy - y * dx);
    if (up) {
      up[p] = 2 * (x * y - w * z);
      up[p + 1] = 1 - 2 * (x * x + z * z);
      up[p + 2] = 2 * (y * z + w * x);
    }
  }
}
