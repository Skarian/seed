import { lineup } from '../lineup.ts';
import { applyBuild } from '../study.ts';
import { defaults } from '../panel.ts';
import { Ray, Vector3 } from 'three';
import { subdivision } from '../surface.ts';
import { createHash } from 'node:crypto';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { gunzipSync } from 'node:zlib';
import { config, unpack } from '../character/kernel.ts';
import meta from '../character/anny.json' with { type: 'json' };
const bytes = gunzipSync(readFileSync(new URL('../public/character/anny.bin.gz', import.meta.url)));
assert.equal(createHash('sha256').update(bytes).digest('hex'), meta.sha256);
export const asset = unpack(
  meta,
  bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.length),
);

export const sub = subdivision(asset);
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
// Skin may crumple inside a closed crease on one side of the body: the armpit,
// the groin, or an arm at rest on the flank. Parts further apart must never pass through.
const creased = (a: number, b: number) =>
  chart[a] * chart[b] > -0.0004 &&
  Math.hypot(chart[a] - chart[b], chart[a + 1] - chart[b + 1], chart[a + 2] - chart[b + 2]) < 0.19;
export function assertClear(zone: 'Hip' | 'Chest' | 'Body' = 'Chest') {
  let folded = 0;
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
        if (creased(a.indices[0], b.indices[0]) && ++folded <= 300) continue;
        else assert.fail(zone + ' crossing at ' + a.indices + ' and ' + b.indices);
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

export const builds = [
  defaults,
  ...config.survey.map((_, i) => applyBuild(defaults, config.builds.length + i)),
  ...config.builds.flatMap((_, index) =>
    [0, 1].map((gender) => applyBuild({ ...defaults, gender, height: gender ? 154 : 194 }, index)),
  ),
];
if (process.argv.includes('--stress')) {
  for (let i = 0; i < config.builds.length; i++)
    for (const gender of [0, 1]) builds.push(applyBuild({ ...defaults, gender, maturity: 1 }, i));
}
export const studies = lineup.map((_, i) => applyBuild(defaults, 'lineup' + i));
builds.push(...studies);
export const presetCount = builds.length;
if (process.argv.includes('--stress')) {
  for (const [i, profile] of config.profiles.entries()) {
    if (!Object.keys(profile.values).length) continue;
    for (const gender of [0, 1])
      builds.push(applyBuild(applyBuild({ ...defaults, gender }, 0), 'region' + i));
  }
  const groups = new Set([...config.regions.map((r) => r.group), 'All']);
  const ends = [0, 1].flatMap((gender) =>
    (['min', 'max'] as const).map((limit) => ({ gender, limit })),
  );
  for (const { gender, limit } of ends)
    for (const group of groups) {
      const max = limit === 'max';
      const shape = applyBuild({ ...defaults, gender }, 0);
      for (const r of config.regions.filter((item) => group === 'All' || item.group === group))
        shape[r.key] = r[limit];
      if (group === 'All' || group === 'Bust')
        Object.assign(shape, { cupsize: Number(max), bustSoft: Number(max) });
      if (group === 'All')
        Object.assign(shape, {
          height: max ? 265 : 95,
          headSize: max ? 1.65 : 0.78,
          weight: Number(max),
          muscle: Number(max),
          gluteSoft: Number(max),
          bellySoft: Number(max),
        });
      builds.push(shape);
    }
  let seed = 83;
  const random = () => (seed = (Math.imul(1664525, seed) + 1013904223) >>> 0) / 4294967296;
  for (let i = 0; i < 72; i++) {
    const shape: Record<string, number> = {
      ...defaults,
      gender: random(),
      weight: random(),
      muscle: random(),
      cupsize: random(),
      height: 95 + 170 * random(),
      headSize: 0.78 + random() * 0.87,
      bustSoft: random(),
      bellySoft: random(),
      gluteSoft: random(),
    };
    for (const { key, min, max } of config.regions) shape[key] = min + (max - min) * random();
    builds.push(shape);
  }
}

// Independent check in millilitres via signed tetrahedra on the closed mesh.
export function enclosed(v: Float32Array, indices: ArrayLike<number>) {
  let sum = 0;
  for (let t = 0; t < indices.length; t += 3) {
    const a = 3 * indices[t],
      b = 3 * indices[t + 1],
      c = 3 * indices[t + 2];
    sum +=
      v[a] * (v[b + 1] * v[c + 2] - v[b + 2] * v[c + 1]) +
      v[a + 1] * (v[b + 2] * v[c] - v[b] * v[c + 2]) +
      v[a + 2] * (v[b] * v[c + 1] - v[b + 1] * v[c]);
  }
  return (sum * 1e6) / 6;
}
