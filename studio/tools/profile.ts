import type { Asset } from '../types.ts';

// Horizontal support at the front and oblique camera angles. Exclude
// arms from the tissue measurement but keep them in the framing bounds.
export function chestSections(asset: Asset, v: Float32Array) {
  let top = -Infinity,
    bottom = Infinity,
    near = -Infinity,
    far = Infinity;
  for (let i = 0; i < v.length; i += 3) {
    top = Math.max(top, v[i + 1]);
    bottom = Math.min(bottom, v[i + 1]);
    const d = v[i + 2] - v[i];
    near = Math.max(near, d);
    far = Math.min(far, d);
  }
  const scale = 500 / (top - bottom);
  const front = Array<number>(41).fill(0),
    diagonal = front.slice();
  const { pairs, dominant } = asset;
  for (let i = 0; i < pairs.length; i += 3) {
    const a = pairs[i],
      b = pairs[i + 1];
    const y = (top - v[a + 1]) * scale - 120,
      z = (top - v[b + 1]) * scale - 120;
    if (
      Math.min(y, z) > 40 ||
      Math.max(y, z) < 0 ||
      y === z ||
      /arm|wrist/.test(dominant[a / 3]) ||
      /arm|wrist/.test(dominant[b / 3])
    )
      continue;
    for (
      let row = Math.max(0, Math.ceil(Math.min(y, z)));
      row <= Math.min(40, Math.max(y, z));
      row++
    ) {
      const t = (row - y) / (z - y);
      const x = v[a] + t * (v[b] - v[a]);
      const depth = v[a + 2] + t * (v[b + 2] - v[a + 2]);
      front[row] = Math.max(front[row], Math.abs(x) * scale);
      diagonal[row] = Math.max(
        diagonal[row],
        (depth - x - (near + far) / 2) * scale * Math.SQRT1_2,
      );
    }
  }
  return { front, diagonal };
}
// Sample at 0.2% height intervals on the subdivided surface. Measure the
// chest from 18-36% of standing height and the seat from 38-60%.
export function silhouette(v: Float32Array, faces: ArrayLike<number>, region: 'seat' | 'chest') {
  const chest = region === 'chest',
    offset = chest ? 90 : 190,
    last = chest ? 90 : 110;
  let top = -Infinity,
    bottom = Infinity,
    near = -Infinity,
    far = Infinity;
  for (let i = 1; i < v.length; i += 3) {
    top = Math.max(top, v[i]);
    bottom = Math.min(bottom, v[i]);
    near = Math.max(near, v[i + 1]);
    far = Math.min(far, v[i + 1]);
  }
  const scale = 500 / (top - bottom),
    center = (near + far) / 2;
  const edge = Array<number>(last + 1).fill(-Infinity);
  for (let i = 0; i < faces.length; i++) {
    const a = 3 * faces[i],
      b = 3 * faces[i % 3 === 2 ? i - 2 : i + 1];
    const start = (top - v[a + 1]) * scale - offset,
      end = (top - v[b + 1]) * scale - offset;
    // Only descending edges are needed on a closed mesh.
    if (end <= start || end < 0 || start > last) continue;
    for (let j = Math.max(0, Math.ceil(start)); j <= Math.min(last, end); j++) {
      const z = v[a + 2] + ((v[b + 2] - v[a + 2]) * (j - start)) / (end - start);
      edge[j] = Math.max(edge[j], (chest ? z - center : center - z) * scale);
    }
  }
  return edge;
}

// Smooth before differentiating. The steepest return below the apex is
// a silhouette landmark, not a measurement of an occluded skin crease.
export function landmarks(samples: number[]) {
  const chest = samples.length === 91;
  const edge = samples.map((_, i) => {
    let sum = 0,
      total = 0;
    for (let j = Math.max(0, i - 7); j <= Math.min(samples.length - 1, i + 7); j++) {
      const w = Math.exp(-0.1 * (j - i) ** 2);
      sum += samples[j] * w;
      total += w;
    }
    return sum / total;
  });
  const slope = edge.map((_, i) => ((edge[i + 1] ?? edge[i]) - (edge[i - 1] ?? edge[i])) / 2);
  let peak = chest ? 21 : 10;
  for (let i = peak + 1; i < (chest ? 61 : 67); i++) if (edge[i] > edge[peak]) peak = i;
  let fold = peak + 5;
  for (let i = fold + 1; i < (chest ? 86 : 98); i++) if (slope[i] < slope[fold]) fold = i;
  return { edge, slope, peak, fold };
}
