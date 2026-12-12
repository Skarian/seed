import { Vector3, Quaternion } from 'three';
import type { Prepared, Rig, Shape } from './types.ts';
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
export function relaxSkin(v: Float32Array, { edges, asset }: Prepared) {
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
    if (x * x + y * y + z * z > edges[j + 2]) active[count++] = j;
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
      if (d <= edges[j + 2]) continue;
      const amount = 0.52 * (1 - Math.sqrt(edges[j + 2] / d));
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

// Remove narrow folds in skinning where the one-ring centroid has moved
// an unusually long way from its vertex. Preserve the broader muscle forms.
export function smoothFolds(v: Float32Array, { folds: rows, chart }: Prepared['asset']) {
  for (let pass = 0; pass < 6; pass++) {
    for (let i = 0; i < rows.length;) {
      const a = rows[i++],
        n = rows[i++];
      let dx = 0,
        dy = 0,
        dz = 0,
        sq = 0;
      for (let j = 0; j < n; j++) {
        const b = rows[i++],
          x = v[b] - v[a],
          y = v[b + 1] - v[a + 1],
          z = v[b + 2] - v[a + 2];
        dx += x;
        dy += y;
        dz += z;
        sq += x * x + y * y + z * z;
      }
      const delta = dx * dx + dy * dy + dz * dz;
      const axilla = Math.max(
        0,
        1 -
          ((Math.abs(chart[a]) - 0.163) / 0.065) ** 2 -
          ((chart[a + 1] - 0.394) / 0.078) ** 2 -
          (chart[a + 2] / 0.099) ** 2,
      );
      const lap =
        Math.max(0, 1 - ((chart[a + 1] - 0.018) / 0.211) ** 2 - (chart[a] / 0.219) ** 2) *
        Math.min(1, Math.max(0, chart[a + 2] / 0.049));
      const limit = sq * n * 0.016 * (1 - axilla) ** 3 * (1 - lap) ** 5;
      if (delta <= limit) continue;
      const w = (0.72 * (1 - Math.sqrt(limit / delta))) / n;
      v[a] += w * dx;
      v[a + 1] += w * dy;
      v[a + 2] += w * dz;
    }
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
) {
  if (!band) return;
  up.normalize();
  down.normalize();
  const amount = Math.min(1, Math.max(0, (up.dot(down) + 0.72) * 2.2));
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
    const rest = dy * 0.095 - roll;
    const delta = rest - signed;
    if (delta * dy <= 0) continue;
    const push =
      Math.max(-0.115 * scale, Math.min(0.115 * scale, delta)) *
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
export function innerThighs(v: Float32Array, rig: Rig, scale: number) {
  const { chart, dominant } = rig.prepared.asset;
  const left = rig.position('upperleg01.L');
  const right = rig.position('upperleg01.R');
  const axisL = rig.position('lowerleg01.L').sub(left);
  const axisR = rig.position('lowerleg01.R').sub(right);
  const n = new Vector3(),
    center = new Vector3(),
    p = new Vector3();
  for (let i = 0; i < chart.length; i += 3) {
    if (!dominant[i / 3].startsWith('upperleg')) continue;
    const t = Math.min(1, Math.max(0, (-chart[i + 1] - 0.014) / 0.418));
    const side = Math.sign(chart[i]);
    center.copy(left).addScaledVector(axisL, t);
    n.copy(center).sub(right).addScaledVector(axisR, -t);
    if (n.lengthSq() < 0.0025 * scale * scale) continue;
    center.addScaledVector(n, -0.5);
    n.normalize().multiplyScalar(side);
    p.fromArray(v, i).sub(center);
    const gap = p.dot(n);
    const blend = Math.min(1, Math.max(0, (t - 0.11) * 6), (1 - t) * 6);
    const lift = 0.5 * (Math.sqrt(gap * gap + 0.000048 * scale * scale) - gap);
    p.addScaledVector(n, lift * blend * blend * (3 - 2 * blend))
      .add(center)
      .toArray(v, i);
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

// Sculpt in material space at the subdivided resolution. Store the relief
// once, then follow the actual surface normals under twist and flexion.
export function reliefMap(chart: Float32Array, indices: Uint32Array) {
  const bell = (x: number) => Math.exp(-x * x);
  const ramp = (t: number) => Math.max(0, Math.min(1, t));
  const marks: number[] = [];
  const active = new Uint8Array(chart.length / 3);
  for (let i = 0; i < chart.length; i += 3) {
    const x = Math.abs(chart[i]),
      y = chart[i + 1],
      z = chart[i + 2];
    if (y < -0.883 || y > 0.551 || x > 0.474) continue;
    const front = ramp((z - 0.018) / 0.083),
      rear = ramp((-z - 0.008) / 0.072);
    const line = x - 0.043;
    // Paired rectus bellies, obliques and the inguinal transition.
    const wall = bell((y - 0.194) / 0.16) * bell(x / 0.118);
    const abs =
      bell((line + 0.008 * bell((y - 0.09) / 0.066)) / 0.041) *
      (bell((y - 0.264 + line * 0.23) / 0.03) +
        bell((y - 0.204 + line * 0.12) / 0.031) +
        0.93 * bell((y - 0.144 - line * 0.09) / 0.032) +
        0.66 * bell((y - 0.075 - line * 0.19) / 0.052));
    const oblique = bell((x - 0.112 - 0.19 * (y - 0.18)) / 0.034) * bell((y - 0.174) / 0.106);
    const hip = bell((y - 0.025 - 0.68 * (x - 0.072)) / 0.021) * bell((x - 0.12) / 0.057);
    const abdomen =
      front * (0.011 * abs + 0.008 * oblique - 0.004 * hip - 0.0035 * wall * bell(x / 0.014));
    // A curved inferior border and central groove separate the pectorals.
    const edge = 0.315 + 0.041 * bell((x - 0.175) / 0.055);
    const pec =
      front *
      bell((x - 0.076) / 0.106) *
      (0.018 * bell((y - 0.407) / 0.078) -
        0.005 * bell((y - edge) / 0.019) -
        0.012 * bell(x / 0.016) * bell((y - 0.39) / 0.078));
    const collar = front * 0.005 * bell((y - 0.464 - 0.16 * x) / 0.015) * bell((x - 0.08) / 0.072);
    const back =
      rear *
      (0.011 * bell((x - 0.047) / 0.037) * bell((y - 0.169) / 0.24) -
        0.007 * bell(x / 0.021) * bell((y - 0.246) / 0.227) +
        0.012 * bell((x - 0.112) / 0.061) * bell((y - 0.338) / 0.109));
    const thigh =
      ramp((z + 0.01) / 0.09) *
      (0.011 * bell((x - 0.119 + 0.044 * (y + 0.29)) / 0.048) * bell((y + 0.235) / 0.122) +
        0.008 * bell((x - 0.089) / 0.032) * bell((y + 0.349) / 0.055) -
        0.004 * bell((x - 0.075 + 0.14 * (y + 0.245)) / 0.02) * bell((y + 0.247) / 0.088));

    // Bony landmarks remain visible at low muscle tone. Coordinates follow
    // the neutral material chart, so changing limb length carries them along.
    const knee = x - 0.143 + 0.09 * (y + 0.433);
    const shin = ramp((z - 0.019) / 0.052) * bell(knee / 0.036);
    const patella = shin * (0.007 * bell((y + 0.422) / 0.038) - 0.002 * bell((y + 0.461) / 0.019));
    const tibia = shin * 0.003 * bell((y + 0.574) / 0.124) * bell(knee / 0.019);
    const ankle =
      0.004 *
      bell((Math.abs(x - 0.175) - 0.031) / 0.018) *
      bell((y + 0.846 + 0.3 * (x - 0.175)) / 0.026) *
      bell((z + 0.014) / 0.029);
    const elbow =
      0.005 * bell((x - 0.356) / 0.036) * bell((y - 0.257) / 0.032) * ramp((0.01 - z) / 0.03);
    const socket = 0.004 * bell((x - 0.171) / 0.031) * bell((y - 0.499) / 0.027) * bell(z / 0.048);
    const notch = 0.003 * bell(x / 0.021) * bell((y - 0.477) / 0.021) * front;
    const bone = patella + tibia + ankle + elbow + socket + collar - notch;
    const radial = x - 0.218 + 0.89 * (y - 0.41);
    const delt =
      0.008 * bell((radial - 0.048) / 0.052) * bell((y - 0.427) / 0.077) * bell(z / 0.066);
    const forearm =
      0.005 * bell((x - 0.395) / 0.054) * bell((y - 0.217) / 0.055) * bell((z - 0.081) / 0.053);
    const tone = abdomen + back + thigh + delt + forearm;
    if (Math.abs(tone) + Math.abs(pec) + Math.abs(bone) < 0.000045) continue;
    marks.push(i, tone, pec, bone);
    active[i / 3] = 1;
  }
  const faces: number[] = [];
  for (let i = 0; i < indices.length; i += 3) {
    const a = indices[i],
      b = indices[i + 1],
      c = indices[i + 2];
    if (active[a] + active[b] + active[c]) faces.push(a * 3, b * 3, c * 3);
  }
  const normals = new Float32Array(chart.length);
  return (v: Float32Array, s: Shape) => {
    const force =
      (s.relief *
        (0.29 + 0.95 * s.muscle) *
        (1 - 0.77 * s.weight) *
        (1 - 0.55 * s.adipose) *
        s.height) /
      170;
    const landmark = (s.height / 170) * (1 - 0.45 * s.weight - 0.28 * s.adipose);
    normals.fill(0);
    const a = new Vector3(),
      b = new Vector3(),
      c = new Vector3();
    for (let i = 0; i < faces.length; i += 3) {
      a.fromArray(v, faces[i]);
      b.fromArray(v, faces[i + 1]);
      c.fromArray(v, faces[i + 2]);
      b.sub(a).cross(c.sub(a));
      for (let k = 0; k < 3; k++) {
        const j = faces[i + k];
        normals[j] += b.x;
        normals[j + 1] += b.y;
        normals[j + 2] += b.z;
      }
    }
    const flat = 1 - ramp((s.cupsize - 0.45) * 2 + s.gender * 0.76 + s.projection);
    for (let i = 0; i < marks.length; i += 4) {
      const j = marks[i];
      const d = force * (marks[i + 1] + flat * marks[i + 2]) + landmark * marks[i + 3];
      a.fromArray(v, j).addScaledVector(b.fromArray(normals, j).normalize(), d).toArray(v, j);
    }
  };
}
