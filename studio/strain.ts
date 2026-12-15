import { Matrix, pseudoInverse } from 'ml-matrix';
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

// All builds on the same mesh share edge indexing. These queues are
// scratch space for one synchronous solve, with no history between poses.
const queues = new WeakMap<Prepared['asset'], [Uint32Array, Uint32Array, Uint8Array]>();

// Only revisit edges incident to vertices displaced in the preceding sweep.
export function relaxSkin(v: Float32Array, { edges, asset }: Prepared, tolerance = 1) {
  let scratch = queues.get(asset);
  if (!scratch || scratch[2].length !== edges.length) {
    scratch = [
      new Uint32Array(edges.length / 3),
      new Uint32Array(edges.length / 3),
      new Uint8Array(edges.length),
    ];
    queues.set(asset, scratch);
  }
  let [active, next] = scratch;
  const stamp = scratch[2];
  let count = 0;
  for (let j = 0; j < edges.length; j += 3) {
    const a = edges[j],
      b = edges[j + 1],
      x = v[a] - v[b],
      y = v[a + 1] - v[b + 1],
      z = v[a + 2] - v[b + 2];
    if (x * x + y * y + z * z > edges[j + 2] * tolerance * tolerance) active[count++] = j;
  }
  if (!count) return;
  stamp.fill(0);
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
  wrap = 0,
) {
  if (!band) return;
  up.normalize();
  down.normalize();
  const amount = blend * Math.min(1, Math.max(0, (up.dot(down) + 0.72) * 2.2));
  if (!amount) return;
  const along = up.clone().sub(down).normalize(),
    inside = up.add(down).normalize();
  // The axillary separator only spans the arm. Tissue in front of the
  // humerus must remain free to wrap around the rib cage.
  const across = new Vector3().crossVectors(along, inside);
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
    const distance = Math.abs(x * across.x + y * across.y + z * across.z) / scale;
    // Release the wrap continuously as the arm opens.
    const local =
      dy > 0
        ? 1 -
          MathUtils.smoothstep(closure, 0, 0.12) *
            wrap *
            MathUtils.smoothstep(distance, 0.055, 0.105)
        : 1;
    const push =
      local *
      Math.max(-0.115 * scale, Math.min(0.115 * scale, shift)) *
      band[i + 2] *
      amount *
      Math.min(1, depth / (0.045 * scale));
    v[a] += along.x * push;
    v[a + 1] += along.y * push;
    v[a + 2] += along.z * push;
  }
}

// Shared material coordinates and scratch buffers for the two adductors.
const saddles = new WeakMap<
  Float32Array,
  { rows: number[]; start: Float32Array; next: Float32Array }
>();

// A plane following corresponding points on both femurs separates inner
// thigh tissue. Carry the final guard past the knee. This leaves the
// pose and skeleton untouched when an artist brings the legs together.
export function innerThighs(
  v: Float32Array,
  rig: Rig,
  scale: number,
  clearance?: 'fold' | 'guard',
) {
  const { chart, dominant } = rig.prepared.asset;
  const left = rig.position('upperleg01.L');
  const right = rig.position('upperleg01.R');
  const axisL = rig.position('lowerleg01.L').sub(left);
  const axisR = rig.position('lowerleg01.R').sub(right);
  const s = rig.prepared.model.settings;
  // As the legs split, the adductors lengthen and lose transverse bulk.
  const parallel = Math.max(0, Math.cos(axisL.angleTo(axisR)));
  // On flexed, nearly parallel legs, matching rest rows need not meet at
  // the same height. Evaluate both sides against the same posed section.
  const mid = left.clone().lerp(right, 0.5);
  const path = axisL.clone().lerp(axisR, 0.5);
  const invLength = 1 / Math.max(1e-8, path.lengthSq());
  const aligned = clearance ? MathUtils.smoothstep(parallel, 0.85, 0.96) : 0;
  const point = new Vector3();
  const close = MathUtils.smoothstep(parallel, 0.96, 1);
  const mass =
    scale *
    parallel ** 4 *
    Math.max(0, 0.044 * Math.tanh(2.7 * s.thighs) + 0.012 * s.weight + 0.008 * s.adipose);
  for (let i = 0; i < chart.length; i += 3) {
    const knee = clearance && chart[i + 1] < -0.36 && chart[i + 1] > -0.59;
    const bone = dominant[i / 3];
    if (!bone.startsWith('upperleg') && !(knee && bone.startsWith('lowerleg'))) continue;
    const t = Math.min(1, Math.max(0, (-chart[i + 1] - 0.014) / 0.418));
    const blend = Math.min(
      1,
      Math.max(0, (t - 0.11) * 6),
      knee ? (0.59 + chart[i + 1]) * 12 : (1 - t) * 6,
    );
    if (blend <= 0) continue;
    const distal = MathUtils.smoothstep(t, 0.28, 0.61);
    const h = aligned
      ? MathUtils.lerp(
          t,
          MathUtils.clamp(point.fromArray(v, i).sub(mid).dot(path) * invLength, 0, 1),
          aligned * distal,
        )
      : t;
    const x = left.x + h * axisL.x,
      y = left.y + h * axisL.y,
      z = left.z + h * axisL.z;
    const dx = x - right.x - h * axisR.x,
      dy = y - right.y - h * axisR.y,
      dz = z - right.z - h * axisR.z;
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
    const fullness = clearance
      ? 0
      : attachment * mass * inner * Math.exp(-(((t - 0.385) / 0.29) ** 2));
    const free = gap - fullness;
    // Recovery can refill the narrow gap between nearly parallel legs.
    // Enforce minimum separation without inflating an already clear gap.
    // Subdivision adds the quadriceps relief after contact. Reserve that
    // thickness at the distal thigh even when the base skin already clears.
    const pad = clearance ? distal * (rig.prepared.relief[i / 3] + 0.002 * scale) : 0;
    const lift =
      clearance === 'guard'
        ? Math.max(0, Math.max(0.002 * scale, pad) - gap)
        : 0.5 * (Math.sqrt(free * free + 0.000048 * scale * scale) - free) - fullness;
    const travel = clearance === 'fold' ? Math.max(lift, pad - gap) : lift;
    const shift = travel * blend * blend * (3 - 2 * blend) * inverse;
    v[i] += dx * shift;
    v[i + 1] += dy * shift;
    v[i + 2] += dz * shift;
  }
  if (clearance) return;
  // In a stride, opposite points on the two thighs can belong to very
  // different rest rows. Project onto a common section of the posed legs.
  // Relax the shared root during projection, before volume recovery.
  let patch = saddles.get(chart);
  if (!patch) {
    const rows: number[] = [];
    const ramp = MathUtils.smoothstep;
    for (let i = 0; i < chart.length; i += 3) {
      const x = Math.abs(chart[i]),
        y = -chart[i + 1],
        z = Math.abs(chart[i + 2]);
      const fair =
        ramp(y, 0.04, 0.105) *
        (1 - ramp(y, 0.156, 0.225)) *
        (1 - ramp(x, 0.034, 0.081)) *
        (1 - ramp(z, 0.05, 0.109));
      const w =
        ramp(y, 0.06, 0.121) *
        (1 - ramp(y, 0.405, 0.46)) *
        ramp(x, 0, 0.009) *
        (1 - ramp(x, 0.09, 0.15)) *
        (1 - ramp(z, 0.073, 0.12));
      if (!w && !fair) continue;
      const pad = 0.003 + 0.007 * ramp(x, 0, 0.04) * (1 - ramp(y, 0.09, 0.18));
      rows.push(i, w, 0.7 * fair, ramp(y, 0.055, 0.18), pad);
    }
    patch = { rows, start: new Float32Array(rows.length), next: new Float32Array(rows.length) };
    saddles.set(chart, patch);
  }
  const { rows, start, next } = patch;
  const across = left.clone().sub(right),
    turn = axisL.clone().sub(axisR),
    normal = new Vector3();
  let depth = 0;
  for (let j = 0; j < rows.length; j += 5) {
    const i = rows[j],
      x = Math.abs(chart[i]),
      y = -chart[i + 1];
    if (x < 0.018 || x > 0.092 || y < 0.122 || y > 0.38) continue;
    const h = MathUtils.clamp(point.fromArray(v, i).sub(mid).dot(path) * invLength, 0, 1);
    normal.copy(across).addScaledVector(turn, h).normalize();
    depth = Math.max(
      depth,
      -Math.sign(chart[i]) * rows[j + 1] * point.addScaledVector(path, -h).dot(normal),
    );
  }
  // A fast stride can unload 5 mm in one 120 Hz tick. Limit the slope
  // of the response. Full projection can open a gap under compression.
  // As knee spacing closes relative to hip spacing along the pelvic
  // axis, the legs can bear against each other over the full patch.
  const convergence = -turn.dot(across) / Math.max(1e-8, across.lengthSq());
  const load = MathUtils.lerp(
    0.88 * Math.tanh(depth / (0.015 * scale)),
    MathUtils.smoothstep(depth / scale, 0, 0.018),
    MathUtils.smoothstep(convergence, 0.1, 0.45),
  );
  if (!load) return;
  const { adjacent, pairs } = rig.prepared.asset;
  for (let j = 0; j < rows.length; j += 5) point.fromArray(v, rows[j]).toArray(start, j);
  for (let pass = 0; pass < 12; pass++) {
    for (let j = 0; j < rows.length; j += 5) {
      const i = rows[j];
      point.fromArray(v, i);
      if (rows[j + 2]) {
        const ring = adjacent[i / 3];
        normal.set(0, 0, 0);
        for (const k of ring) {
          const n = pairs[k] + pairs[k + 1] - i;
          normal.x += v[n];
          normal.y += v[n + 1];
          normal.z += v[n + 2];
        }
        point.lerp(normal.multiplyScalar(1 / ring.length), rows[j + 2]);
      }
      const h = MathUtils.clamp(point.sub(mid).dot(path) * invLength, 0, 1);
      normal
        .copy(across)
        .addScaledVector(turn, h * rows[j + 3])
        .normalize()
        .multiplyScalar(Math.sign(chart[i]));
      const gap = point.dot(normal) - path.dot(normal) * h;
      point.add(mid).addScaledVector(normal, rows[j + 1] * Math.max(0, rows[j + 4] * scale - gap));
      normal.fromArray(start, j);
      point
        .sub(normal)
        .clampLength(0, 0.032 * scale)
        .add(normal)
        .toArray(next, j);
    }
    for (let j = 0; j < rows.length; j += 5) point.fromArray(next, j).toArray(v, rows[j]);
  }
  for (let j = 0; j < rows.length; j += 5)
    point.fromArray(start, j).lerp(normal.fromArray(next, j), load).toArray(v, rows[j]);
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

// Relax the mobile surface after shaping. Integrating depth against projected
// triangle area makes the volume linear in depth for a fixed footprint.
export function roundChest(
  asset: Prepared['asset'],
  v: Float64Array,
  work: Float64Array,
  weight: Float64Array,
) {
  const {
    folds,
    arrays: { triangles },
  } = asset;
  const before = v.slice();
  work.set(v);
  for (let pass = 0; pass < 4; pass++) {
    for (let j = 0; j < folds.length;) {
      const i = folds[j++],
        n = folds[j++];
      if (!weight[i]) {
        j += n;
        continue;
      }
      for (let k = 0; k < 3; k++) {
        let sum = 0;
        for (let a = j; a < j + n; a++) sum += v[folds[a] + k];
        work[i + k] = v[i + k] + 0.64 * weight[i] * (sum / n - v[i + k]);
      }
      j += n;
    }
    v.set(work);
  }
  let loss = 0,
    area = 0;
  for (let t = 0; t < triangles.length; t += 3) {
    const a = 3 * triangles[t],
      b = 3 * triangles[t + 1],
      c = 3 * triangles[t + 2];
    const w = weight[a] + weight[b] + weight[c];
    if (!w) continue;
    const proj = (p: Float64Array) =>
      (p[b] - p[a]) * (p[c + 2] - p[a + 2]) - (p[c] - p[a]) * (p[b + 2] - p[a + 2]);
    const d = proj(v);
    area += w * d;
    loss +=
      proj(before) * (before[a + 1] + before[b + 1] + before[c + 1]) -
      d * (v[a + 1] + v[b + 1] + v[c + 1]);
  }
  if (Math.abs(area) < 1e-8) return;
  const fill = MathUtils.clamp(loss / area, -0.012, 0.012);
  for (let i = 0; i < v.length; i += 3) v[i + 1] += fill * weight[i];
}
// Fit a local quadratic to the surrounding abdominal wall. The central
// loops are deliberately excluded from the fit, so a compressed fold
// cannot flip the normal that defines the direction of the recess.
const navelFits = new WeakMap<
  Float32Array,
  { support: number[]; basis: number[][]; patch: number[][] }
>();
export function fitNavel(v: Float32Array, chart: Float32Array, scale: number) {
  let fit = navelFits.get(chart);
  if (!fit) {
    const support: number[] = [],
      rows: number[][] = [],
      patch: number[][] = [];
    for (let i = 0; i < chart.length; i += 3) {
      const x = chart[i] / 0.078,
        y = (chart[i + 1] - 0.14) / 0.083;
      const r = Math.hypot(x, y);
      if (r > 1.18 || chart[i + 2] < 0.06) continue;
      const row = [1, x, y, x * x, x * y, y * y];
      if (r > 0.345) {
        support.push(i);
        rows.push(row);
      }
      if (r >= 1) continue;
      const depth = Math.exp(-((x / 0.124) ** 2) - (y / 0.177) ** 2);
      patch.push([i, MathUtils.smoothstep(1 - r, 0, 0.55), depth, ...row]);
    }
    fit = { support, basis: pseudoInverse(new Matrix(rows)).to2DArray(), patch };
    navelFits.set(chart, fit);
  }
  const { support, basis, patch } = fit;
  const controls = basis.map((row) => {
    const p = new Vector3();
    for (const [j, i] of support.entries()) {
      p.x += row[j] * v[i];
      p.y += row[j] * v[i + 1];
      p.z += row[j] * v[i + 2];
    }
    return p;
  });
  const normal = controls[1].clone().cross(controls[2]).normalize();
  // Compensate for a convex wall bowing outward across the local rim.
  const bow = Math.max(0, -0.024 * (controls[3].dot(normal) + controls[5].dot(normal)));
  const depth = Math.min(
    0.008 * scale + 0.9 * bow,
    0.0115 * scale,
    0.18 * controls[1].length(),
    0.21 * controls[2].length(),
  );
  const p = new Vector3();
  for (const row of patch) {
    const [i, w, indent] = row;
    p.copy(normal).multiplyScalar(-depth * indent);
    for (let j = 0; j < 6; j++) p.addScaledVector(controls[j], row[3 + j]);
    v[i] += w * (p.x - v[i]);
    v[i + 1] += w * (p.y - v[i + 1]);
    v[i + 2] += w * (p.z - v[i + 2]);
  }
}
