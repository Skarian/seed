import { Vector3, Quaternion, MathUtils } from 'three';
import type { Prepared, Rig } from './types.ts';
// Precompute rest lengths for the skin around shoulders, hips and other folds.
// Local projections limit a stretched triangle without splitting any edge.
export function skinEdges(prepared: Prepared, standing: Float32Array) {
  const { asset, model, scale } = prepared;
  const edges = asset.pairs.slice();
  for (let i = 0; i < edges.length; i += 3) {
    const a = edges[i],
      b = edges[i + 1];
    const rest = model.vertices;
    const length =
      Math.hypot(rest[a] - rest[b], rest[a + 1] - rest[b + 1], rest[a + 2] - rest[b + 2]) * scale;
    const original = Math.hypot(
      standing[a] - standing[b],
      standing[a + 1] - standing[b + 1],
      standing[a + 2] - standing[b + 2],
    );
    const limit = Math.max(length, original) * 1.35 + 0.0006;
    edges[i + 2] = limit * limit;
  }
  return edges;
}

// Only revisit edges incident to vertices displaced in the preceding sweep.
export function relaxSkin(v: Float32Array, { edges, asset }: Prepared, tolerance = 1) {
  let active = new Uint32Array(edges.length / 3),
    next = active.slice();
  const stamp = new Uint8Array(edges.length);
  let count = 0;
  for (let j = 0; j < edges.length; j += 3) {
    const a = edges[j],
      b = edges[j + 1],
      x = v[a] - v[b],
      y = v[a + 1] - v[b + 1],
      z = v[a + 2] - v[b + 2];
    if (x * x + y * y + z * z > edges[j + 2] * tolerance * tolerance) active[count++] = j;
  }
  for (let pass = 1; pass <= 100 && count; pass++) {
    let moved = 0;
    function enqueue(offset: number) {
      const list = asset.adjacent[offset / 3];
      for (const edge of list) {
        if (stamp[edge] === pass) continue;
        stamp[edge] = pass;
        next[moved++] = edge;
      }
    }
    for (let i = 0; i < count; i++) {
      const j = active[i],
        a = edges[j],
        b = edges[j + 1];
      const x = v[a] - v[b],
        y = v[a + 1] - v[b + 1],
        z = v[a + 2] - v[b + 2];
      const d = x * x + y * y + z * z;
      if (d <= edges[j + 2] * tolerance * tolerance) continue;
      const amount = 0.52 * (1 - tolerance * Math.sqrt(edges[j + 2] / d));
      v[a] -= x * amount;
      v[a + 1] -= y * amount;
      v[a + 2] -= z * amount;
      v[b] += x * amount;
      v[b + 1] += y * amount;
      v[b + 2] += z * amount;
      if (amount < 0.0004) continue;
      enqueue(a);
      enqueue(b);
    }
    count = moved;
    const old = active;
    active = next;
    next = old;
  }
}

// As a joint folds, keep the two sides of the inside crease in their
// original order along the bisector. Only compress the inward-facing arc.
export function separate(
  v: Float32Array,
  band: number[] | undefined,
  pivot: Vector3,
  up: Vector3,
  down: Vector3,
  scale: number,
  support = 0,
  blend = 1,
  closure = 0,
) {
  if (!band) return;
  up.normalize();
  down.normalize();
  const amount = blend * Math.min(1, Math.max(0, (up.dot(down) + 0.72) * 2.2));
  if (!amount) return;
  const along = up.clone().sub(down).normalize(),
    inside = up.add(down).normalize();
  for (let i = 0; i < band.length; i += 3) {
    const a = band[i],
      dy = band[i + 1];
    const x = v[a] - pivot.x,
      y = v[a + 1] - pivot.y,
      z = v[a + 2] - pivot.z;
    const depth = x * inside.x + y * inside.y + z * inside.z;
    if (depth <= 0) continue;
    const signed = x * along.x + y * along.y + z * along.z;
    // At a folded hip the abdomen can rest on the thigh. Roll the
    // separator towards the thigh beyond the radius of the upper leg.
    const excess = depth - support;
    const roll = support
      ? 0.4 * (excess + Math.sqrt(excess * excess + 0.00045 * scale * scale))
      : 0;
    // In adduction the soft sides of the axilla meet below the shoulder.
    // Compress distances about the dividing plane, with a strictly positive
    // slope so opposed surfaces stay ordered. Fade out above the elbow.
    const contact =
      closure *
      Math.max(0, Math.min(1, (0.205 - depth / scale) / 0.04, (depth / scale - 0.055) / 0.04)) *
      Math.exp(-(((depth / scale - 0.139) / 0.109) ** 2));
    const rest = dy * 0.095 * (1 - 0.94 * contact) - roll;
    const delta = rest - signed;
    if (delta * dy <= 0 && !contact) continue;
    const carry = -signed * contact * Math.exp(-((signed / (0.056 * scale)) ** 2));
    const shift = dy > 0 ? Math.max(carry, delta) : Math.min(carry, delta);
    const push =
      Math.max(-0.115 * scale, Math.min(0.115 * scale, shift)) *
      band[i + 2] *
      amount *
      Math.min(1, depth / (0.045 * scale));
    v[a] += along.x * push;
    v[a + 1] += along.y * push;
    v[a + 2] += along.z * push;
  }
}

// A plane following corresponding points on both femurs separates inner
// thigh tissue. Blend out towards the perineum and knee. This leaves the
// pose and skeleton untouched when an artist brings the legs together.
export function innerThighs(v: Float32Array, rig: Rig, scale: number, clearanceOnly = false) {
  const { chart, dominant } = rig.prepared.asset;
  const left = rig.position('upperleg01.L');
  const right = rig.position('upperleg01.R');
  const axisL = rig.position('lowerleg01.L').sub(left);
  const axisR = rig.position('lowerleg01.R').sub(right);
  const s = rig.prepared.model.settings;
  // As the legs split, the adductors lengthen and lose transverse bulk.
  const parallel = Math.max(0, Math.cos(axisL.angleTo(axisR)));
  const close = MathUtils.smoothstep(parallel, 0.96, 1);
  const mass =
    scale *
    parallel ** 4 *
    Math.max(0, 0.044 * Math.tanh(2.7 * s.thighs) + 0.012 * s.weight + 0.008 * s.adipose);
  for (let i = 0; i < chart.length; i += 3) {
    if (!dominant[i / 3].startsWith('upperleg')) continue;
    const t = Math.min(1, Math.max(0, (-chart[i + 1] - 0.014) / 0.418));
    const blend = Math.min(1, Math.max(0, (t - 0.11) * 6), (1 - t) * 6);
    if (blend <= 0) continue;
    const x = left.x + t * axisL.x,
      y = left.y + t * axisL.y,
      z = left.z + t * axisL.z;
    const dx = x - right.x - t * axisR.x,
      dy = y - right.y - t * axisR.y,
      dz = z - right.z - t * axisR.z;
    const length = Math.hypot(dx, dy, dz);
    if (length < 0.05 * scale) continue;
    const inverse = Math.sign(chart[i]) / length;
    const gap =
      ((v[i] - x + 0.5 * dx) * dx +
        (v[i + 1] - y + 0.5 * dy) * dy +
        (v[i + 2] - z + 0.5 * dz) * dz) *
      inverse;
    // Add adductor volume before limiting against the opposite leg.
    const inner = 1 - MathUtils.smoothstep(Math.abs(chart[i]), 0, 0.101);
    const attachment = MathUtils.smoothstep(t, 0.25 - 0.14 * close, 0.38 - 0.13 * close);
    const fullness = clearanceOnly
      ? 0
      : attachment * mass * inner * Math.exp(-(((t - 0.385) / 0.29) ** 2));
    const free = gap - fullness;
    const lift = 0.5 * (Math.sqrt(free * free + 0.000048 * scale * scale) - free) - fullness;
    const shift = lift * blend * blend * (3 - 2 * blend) * inverse;
    v[i] += dx * shift;
    v[i + 1] += dy * shift;
    v[i + 2] += dz * shift;
  }
}

// Estimate two support planes from the skin above and below the fold.
// Applying equal and opposite pressure on the torso and chest avoids
// locking either patch to a hard-coded height, particularly when seated.
export function chestContact(v: Float32Array, rig: Rig, scale: number) {
  const { chart } = rig.prepared.asset;
  const rotation = rig.nodes.spine02.getWorldQuaternion(new Quaternion());
  const lateral = new Vector3(1, 0, 0).applyQuaternion(rotation);
  const normal = new Vector3(0, 1, 0.49).normalize().applyQuaternion(rotation);
  const origin = rig.position('spine02');
  const p = new Vector3();
  const low = [Infinity, Infinity],
    high = [-Infinity, -Infinity];
  const clamp = (x: number) => Math.max(0, Math.min(1, x));
  const points: number[] = [];
  for (let i = 0; i < v.length; i += 3) {
    const x = chart[i],
      y = chart[i + 1],
      z = chart[i + 2];
    if (y < 0.14 || y > 0.47 || z < 0.016 || Math.abs(x) > 0.196) continue;
    p.fromArray(v, i).sub(origin);
    const side = x >= 0 ? 1 : 0;
    const h = p.dot(normal);
    const weight = clamp((z - 0.016) / 0.062) * clamp((0.196 - Math.abs(x)) / 0.06);
    const t = y - 0.289;
    if (weight > 0.8 && Math.abs(x) > 0.018) {
      if (t < -0.008) high[side] = Math.max(high[side], h);
      if (t > 0.008) low[side] = Math.min(low[side], h);
    }
    points.push(i, h, weight, t);
    const sign = Math.sign(x);
    const overlap = 0.0018 * scale - sign * p.dot(lateral);
    if (overlap > 0) {
      const d = sign * overlap * weight * clamp(Math.abs(x) / 0.013);
      v[i] += lateral.x * d;
      v[i + 1] += lateral.y * d;
      v[i + 2] += lateral.z * d;
    }
  }
  for (let j = 0; j < points.length; j += 4) {
    const i = points[j],
      h = points[j + 1],
      w = points[j + 2],
      t = points[j + 3];
    const x = chart[i];
    const side = x >= 0 ? 1 : 0;
    const overlap = high[side] - low[side] + 0.004 * scale;
    if (overlap <= 0) continue;
    const boundary = (high[side] + low[side]) * 0.5;
    const d = boundary + scale * t * 0.09 - h;
    if (t * d <= 0) continue;
    const pressure =
      w *
      clamp(overlap / (0.012 * scale)) *
      clamp((0.155 - Math.abs(t)) / 0.067) *
      clamp((Math.abs(x) + 0.038) / 0.066);
    const push = Math.sign(d) * Math.min(0.06 * scale, Math.abs(d)) * pressure;
    v[i] += normal.x * push;
    v[i + 1] += normal.y * push;
    v[i + 2] += normal.z * push;
  }
}

export function settle(v: Float32Array, rest: Float32Array, patch: Float32Array) {
  for (let pass = 0; pass < 5; pass++) {
    for (let i = 0; i < patch.length; i += 4) {
      const a = patch[i],
        b = patch[i + 1],
        share = patch[i + 2];
      if (!pass)
        patch[i + 3] = Math.hypot(
          rest[a] - rest[b],
          rest[a + 1] - rest[b + 1],
          rest[a + 2] - rest[b + 2],
        );
      const x = v[a] - v[b],
        y = v[a + 1] - v[b + 1],
        z = v[a + 2] - v[b + 2];
      const length = Math.sqrt(x * x + y * y + z * z);
      if (length < 1e-7) continue;
      const amount = 0.42 * (1 - patch[i + 3] / length);
      for (let k = 0; k < 3; k++) {
        const delta = (v[a + k] - v[b + k]) * amount;
        v[a + k] -= delta * share;
        v[b + k] += delta * (1 - share);
      }
    }
  }
}
