import type { Vector3 } from 'three';
import type { Prepared } from './types.ts';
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
export function smoothFolds(v: Float32Array, rows: Uint32Array) {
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
      if (delta <= sq * n * 0.016) continue;
      const w = (0.72 * (1 - Math.sqrt((sq * n * 0.016) / delta))) / n;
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
    const rest = dy * 0.15;
    const delta = rest - signed;
    if (delta * dy <= 0) continue;
    const push =
      Math.max(-0.052 * scale, Math.min(0.052 * scale, delta)) *
      band[i + 2] *
      amount *
      Math.min(1, depth / (0.045 * scale));
    v[a] += along.x * push;
    v[a + 1] += along.y * push;
    v[a + 2] += along.z * push;
  }
}
