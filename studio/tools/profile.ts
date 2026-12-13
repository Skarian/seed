// Sample the rear outline at 0.2% height intervals from crown to sole,
// over the 38-60% band. Work on the subdivided mesh used by the viewer.
export function posterior(v: Float32Array, faces: ArrayLike<number>) {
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
  const edge = Array<number>(111).fill(-Infinity);
  for (let i = 0; i < faces.length; i++) {
    const a = 3 * faces[i],
      b = 3 * faces[i % 3 === 2 ? i - 2 : i + 1];
    const start = (top - v[a + 1]) * scale - 190,
      end = (top - v[b + 1]) * scale - 190;
    // Only descending edges are needed on a closed mesh.
    if (end <= start || end < 0 || start > 110) continue;
    for (let j = Math.max(0, Math.ceil(start)); j <= Math.min(110, end); j++) {
      const z = v[a + 2] + ((v[b + 2] - v[a + 2]) * (j - start)) / (end - start);
      edge[j] = Math.max(edge[j], (center - z) * scale);
    }
  }
  return edge;
}

// Smooth before differentiating. The steepest return below the apex is
// a silhouette landmark, not a measurement of an occluded skin crease.
export function landmarks(samples: number[]) {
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
  let peak = 10;
  for (let i = 11; i < 67; i++) if (edge[i] > edge[peak]) peak = i;
  let fold = peak + 5;
  for (let i = fold + 1; i < 98; i++) if (slope[i] < slope[fold]) fold = i;
  return { edge, slope, peak, fold };
}
