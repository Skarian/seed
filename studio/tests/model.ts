import { Ray, Vector3 } from 'three';
import { subdivision } from '../surface.ts';
import { createHash } from 'node:crypto';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { gunzipSync } from 'node:zlib';
import { unpack } from '../character/kernel.ts';
import meta from '../character/anny.json' with { type: 'json' };
const bytes = gunzipSync(readFileSync(new URL('../public/character/anny.bin.gz', import.meta.url)));
assert.equal(createHash('sha256').update(bytes).digest('hex'), meta.sha256);
export const asset = unpack(
  meta,
  bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.length),
);

export const sub = subdivision(asset.arrays.triangles, asset.chart);
// Check the actual shaded surface, including subdivision and muscle relief.
// Sweep the triangle bounds and test each candidate in both directions.
const chart = (() => {
  sub.update(asset.chart);
  return sub.positions.slice();
})();
const faces: { region: boolean; indices: number[] }[] = [];
for (let i = 0; i < sub.triangles.length; i += 3) {
  const a = sub.triangles[i] * 3;
  if (chart[a + 1] < -0.46 || chart[a + 1] > 0.625) continue;
  const region =
    Math.abs(chart[a]) < 0.21 &&
    chart[a + 1] > 0.16 &&
    chart[a + 1] < 0.505 &&
    chart[a + 2] > -0.07;
  faces.push({ region, indices: [a, sub.triangles[i + 1] * 3, sub.triangles[i + 2] * 3] });
}
const ray = new Ray(),
  point = new Vector3();
function pierces(segment: Vector3[], triangle: Vector3[]) {
  for (let k = 0; k < 3; k++) {
    const start = segment[k],
      end = segment[(k + 1) % 3];
    ray.origin.copy(start);
    ray.direction.subVectors(end, start).normalize();
    if (!ray.intersectTriangle(triangle[0], triangle[1], triangle[2], false, point)) continue;
    const along = start.distanceToSquared(point);
    if (along > 1e-14 && along < start.distanceToSquared(end) - 1e-14) return true;
  }
  return false;
}
export function assertClear(zone: 'Hip' | 'Chest' | 'Body' = 'Chest') {
  const bounds = faces
    .filter(
      ({ indices: [a] }) =>
        zone === 'Body' || (chart[a + 1] >= -0.24 && Math.abs(chart[a]) <= 0.51),
    )
    .map(({ region, indices }) => {
      const verts = indices.map((i) => new Vector3().fromArray(sub.positions, i));
      const [a, b, c] = verts;
      const lo = a.clone().min(b).min(c),
        hi = a.clone().max(b).max(c);
      const i = indices[0];
      const hip =
        Math.abs(chart[i]) < 0.196 &&
        chart[i + 1] < 0.165 &&
        chart[i + 1] > -0.16 &&
        chart[i + 2] > 0.014;
      return { region: zone === 'Body' || (zone === 'Hip' ? hip : region), indices, lo, hi, verts };
    })
    .sort((a, b) => a.lo.y - b.lo.y);
  for (let i = 0; i < bounds.length; i++) {
    const a = bounds[i];
    for (let j = i + 1; j < bounds.length; j++) {
      const b = bounds[j];
      if (a.hi.y < b.lo.y) break;
      if (!a.region && !b.region) continue;
      if (a.hi.x < b.lo.x || a.lo.x > b.hi.x || a.hi.z < b.lo.z || a.lo.z > b.hi.z) continue;
      if (a.indices.some((k) => b.indices.includes(k))) continue;
      if (pierces(a.verts, b.verts) || pierces(b.verts, a.verts))
        assert.fail(zone + ' crossing at ' + a.indices + ' and ' + b.indices);
    }
  }
}

// Sample the final render mesh. The local skin normal follows the torso
// through rotation, including when the figure is lying on its back.
const ring = [
  [0, 0.14],
  [-0.017, 0.14],
  [0.017, 0.14],
  [0, 0.122],
  [0, 0.158],
].map(([x, y]) => {
  let distance = Infinity,
    index = -1;
  for (let i = 0; i < chart.length; i += 3) {
    if (chart[i + 2] < 0.07) continue;
    const d = (chart[i] - x) ** 2 + (chart[i + 1] - y) ** 2;
    if (d < distance) {
      index = i;
      distance = d;
    }
  }
  return index;
});
export function navelDepth() {
  const [center, left, right, lower, upper] = ring.map((i) =>
    new Vector3().fromArray(sub.positions, i),
  );
  const mean = left.clone().add(right).add(lower).add(upper).multiplyScalar(0.25);
  return mean.sub(center).dot(right.sub(left).cross(upper.sub(lower)).normalize());
}
