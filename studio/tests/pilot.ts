import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { Type } from 'typebox';
import { Check } from 'typebox/value';
import { Vector3, Triangle, Ray } from 'three';
import { asset, sub, navelDepth, assertClear, enclosed } from './model.ts';
import { prepare } from '../cast.ts';
import { defaults } from '../panel.ts';
import { applyBuild } from '../study.ts';
import { compose } from '../poses.ts';
import { library } from '../library.ts';
import { resolvePalm, surface, yieldArm } from '../surface.ts';
import { evaluatePose, presetPose } from '../character/posing.ts';
import type { Entry } from '../types.ts';

import { trial } from '../correctives.ts';
trial.joints = process.argv.includes('--joints');
trial.contact = process.argv.includes('--contact');
const validation = process.argv.includes('--validation');
function frozenPoses() {
  if (!process.argv.includes('--frozen')) return;
  const bytes = readFileSync(validation ? '.local/val-pose.json' : '.local/dev-pose.json');
  assert.equal(
    createHash('sha256').update(bytes).digest('hex'),
    validation
      ? 'e8287f8c4fc0d3ff5be57ae2f927096878bc0778e10021b981ea8b010165171d'
      : '96dc1843fe78ebd06396290d9d0fd55ec4d1c4faca1e0ee107cbe9b3f47c7e4f',
  );
  const poses: unknown = JSON.parse(bytes.toString());
  const vector = Type.Array(Type.Number());
  assert.ok(
    Check(
      Type.Record(
        Type.String(),
        Type.Object({
          version: Type.Number(),
          position: vector,
          rotations: Type.Record(Type.String(), vector),
        }),
      ),
      poses,
    ),
  );
  return poses;
}
const locked = frozenPoses();
const split = validation ? 1 : 0;
const ids = [
  [1, 16, 15, 13, 17, 21],
  [12, 18, 22],
  [3, 19, 23],
][split];
const {
  chart,
  arrays: { triangles: t },
} = asset;
const regions: number[][] = [[], []];
let target = 0,
  best = Infinity;
for (let i = 0; i < chart.length; i += 3) {
  const dist = (chart[i] - 0.068) ** 2 + (chart[i + 1] - 0.14) ** 2 + (chart[i + 2] - 0.14) ** 2;
  if (dist < best) {
    best = dist;
    target = i;
  }
}
for (let j = 0; j < t.length; j += 3) {
  const i = t[j] * 3,
    x = Math.abs(chart[i]),
    y = chart[i + 1];
  if (x > 0.11 && x < 0.235 && y > 0.34 && y < 0.51) regions[0].push(j);
  if (x < 0.19 && y > -0.16 && y < 0.04) regions[1].push(j);
}
const a = new Vector3(),
  b = new Vector3(),
  c = new Vector3();
function area(v: Float32Array, j: number) {
  a.fromArray(v, t[j] * 3);
  b.fromArray(v, t[j + 1] * 3);
  c.fromArray(v, t[j + 2] * 3);
  return b.sub(a).cross(c.sub(a)).length();
}
const warning = (value: number, limit: number) => Number(value > limit) + Number(value > 2 * limit);
const seatScore = (gap: number) => warning(gap, 5) + warning(-gap, 3);
const landmark = (depth: number) => Number(depth < 0.5 || depth > 16);
function score(rest: Float32Array, v: Float32Array) {
  return regions.map((list) => {
    let count = 0;
    for (const j of list) if (area(v, j) < 0.25 * area(rest, j)) count++;
    return warning(count / list.length, 0.02);
  });
}
assert.deepEqual(
  score(
    chart,
    chart.map((x) => x * 0.3),
  ),
  [2, 2],
);
assert.deepEqual(score(chart, chart), [0, 0]);
assert.deepEqual(
  [seatScore(-8), seatScore(7), landmark(-1), landmark(6), warning(7, 3)],
  [2, 1, 1, 0, 2],
);
function conditions(delta: number) {
  const neutral: Entry = { name: 'Neutral', group: 'Standing', joints: {} };
  const squat: Entry = { ...neutral, name: 'Squat', joints: { spine03: [21] } };
  for (const side of ['L', 'R']) {
    const sign = side === 'L' ? 1 : -1;
    squat.joints['upperleg01.' + side] = [-90 + delta, 0, 15 * sign];
    squat.joints['lowerleg01.' + side] = [118 - delta];
    squat.joints['foot.' + side] = [-28];
    squat.joints['upperarm01.' + side] = [-62, 0, 10 * sign];
  }
  return [
    neutral,
    library[2],
    { ...neutral, name: 'Bend', joints: { spine05: [24], spine03: [26], spine02: [12] } },
    squat,
    library[11],
    library[10],
    library[3],
    library[9],
    library[12],
    library[8],
  ].map((entry, i) =>
    i ? { ...entry, joints: { ...entry.joints, spine04: [delta, delta / 2] } } : entry,
  );
}
// Supplemental test includes edge vertices and face interiors after shading relief.
sub.update(chart);
const skin: number[] = [];
for (let j = 0; j < sub.triangles.length; j += 3) {
  const i = 3 * sub.triangles[j];
  if (
    sub.positions[i + 1] > -0.06 &&
    sub.positions[i + 1] < 0.32 &&
    Math.abs(sub.positions[i]) < 0.21 &&
    sub.positions[i + 2] > 0.025
  )
    skin.push(j);
}
function clearance(wrist: Vector3, scale: number) {
  const tri = new Triangle(),
    nearest = new Vector3();
  let d = Infinity;
  for (const j of skin) {
    tri.a.fromArray(sub.positions, sub.triangles[j] * 3);
    tri.b.fromArray(sub.positions, sub.triangles[j + 1] * 3);
    tri.c.fromArray(sub.positions, sub.triangles[j + 2] * 3);
    d = Math.min(d, tri.closestPointToPoint(wrist, nearest).distanceTo(wrist));
  }
  return d * 1000 - 22 * scale;
}
const summary: Record<string, number[]> = {};
function contactMetrics(
  mask: Float32Array,
  root: Vector3,
  wrist: Vector3,
  scale: number,
  seat: number | null,
) {
  let minimum = Infinity,
    distance = Infinity;
  for (let i = 0; i < chart.length; i += 3) {
    a.fromArray(sub.positions, i);
    if (mask[(i / 3) * 4] > 0.16) distance = Math.min(distance, a.distanceTo(wrist));
    if (
      /^(pelvis|root|upperleg)/.test(asset.dominant[i / 3]) &&
      Math.abs(a.z - root.z) < 0.211 * scale
    )
      minimum = Math.min(minimum, a.y);
  }
  const gap = seat === null ? 0 : (minimum - seat) * 1000;

  return { distance, gap };
}
// Estimate embedded area on the partner's displayed arm. A nearest normal
// on the cropped abdomen can flip sign at its boundary. Use the entire
// closed receiving mesh for both parity and distance. At this pose neither
// actor sits, so the two subdivisions have no seat correction.
function embeddedArm(receiver: Float32Array, wrist: Vector3, scale: number) {
  const { triangles, positions } = sub;
  const ray = new Ray(new Vector3(), new Vector3(0, 0, 1));
  const point = ray.origin,
    hit = new Vector3();
  const rows = new Map<number, Triangle[]>();
  const row = (y: number) => Math.floor(y * 100);
  const faces: { face: Triangle; center: Vector3; radius: number; lower: number }[] = [];
  for (let i = 0; i < triangles.length; i += 3) {
    const face = new Triangle();
    const { a, b, c } = face;
    a.fromArray(receiver, 3 * triangles[i]);
    b.fromArray(receiver, 3 * triangles[i + 1]);
    c.fromArray(receiver, 3 * triangles[i + 2]);
    const center = face.getMidpoint(new Vector3());
    const radius = Math.max(center.distanceTo(a), center.distanceTo(b), center.distanceTo(c));
    faces.push({ face, center, radius, lower: center.distanceTo(wrist) - radius });
    for (let k = row(Math.min(a.y, b.y, c.y)); k <= row(Math.max(a.y, b.y, c.y)); k++) {
      const list = rows.get(k);
      if (list) list.push(face);
      else rows.set(k, [face]);
    }
  }
  faces.sort((a, b) => a.lower - b.lower);
  const depth = new Map<number, number>();
  const hand = { peakMm: 0, areaCm2: 0, integralMl: 0 };
  const forearm = { ...hand };
  const tri = new Triangle();
  for (let i = 0; i < triangles.length; i += 3) {
    const bone = asset.dominant[t[Math.floor(i / 12) * 3]];
    if (!/^(wrist|finger|metacarpal|lowerarm).*\.R$/.test(bone)) continue;
    const part = bone.startsWith('lowerarm') ? forearm : hand;
    tri.a.fromArray(positions, 3 * triangles[i]);
    tri.b.fromArray(positions, 3 * triangles[i + 1]);
    tri.c.fromArray(positions, 3 * triangles[i + 2]);
    const area = (tri.getArea() * 1e4) / 3;
    for (let j = i; j < i + 3; j++) {
      const index = triangles[j];
      point.fromArray(positions, 3 * index);
      const offset = point.distanceTo(wrist);
      if (offset > 0.18 * scale) continue;
      let d = depth.get(index);
      if (d === undefined) {
        let crossings = 0;
        for (const { a, b, c } of rows.get(row(point.y)) ?? []) {
          if (ray.intersectTriangle(a, b, c, false, hit)) crossings++;
        }
        d = 0;
        if (crossings % 2) {
          let best = Infinity;
          for (const { face, center, radius, lower } of faces) {
            if (lower > offset + best) break;
            if (center.distanceToSquared(point) > (radius + best) ** 2) continue;
            best = Math.min(best, face.closestPointToPoint(point, hit).distanceTo(point));
          }
          d = best * 1000;
        }
        depth.set(index, d);
      }
      if (d > 0) {
        part.peakMm = Math.max(part.peakMm, d);
        part.areaCm2 += area;
        part.integralMl += (area * d) / 10;
      }
    }
  }
  assert.ok(depth.size > 0);
  return { hand, forearm };
}
function evaluate(k: number, id: number) {
  let seed = 0x43d24 + split * 701 + k * 191;
  const rand = () => {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    return seed / 2 ** 32;
  };
  const shape = applyBuild({ ...defaults, gender: Number(k !== 1 || split !== 0) }, id);
  shape.height = [163, 187, 171, 171, 176, 165][k] + Math.round(6 * rand() - 3);
  shape.maturity = k === 3 ? 0.91 : 0.12 + 0.37 * rand();
  shape.bellySoft = 0.38 + 0.59 * rand();
  shape.gluteSoft = 0.35 + 0.61 * rand();
  shape.bustSoft = 0.32 + 0.65 * rand();
  shape.firmness = 0.12 + 0.78 * rand();
  const scale = shape.height / 170;
  const { prepared, mask, rig } = prepare(asset, { shape });
  const rest = evaluatePose(prepared, presetPose()).vertices;
  const other = prepare(asset, { shape }).rig;
  const delta = (rand() - 0.5) * 5 + split * 4;
  const azimuth = 25 + rand() * 15 + split * 16;
  const load = 13 + rand() * 6 + split * 2;
  for (const [index, entry] of conditions(delta).entries()) {
    if (process.argv.includes('--arm') && index !== 9) continue;
    const { contact, joints } = trial;
    trial.contact = trial.joints = false;
    const pose = locked ? locked[id + ' ' + index] : compose(prepared, entry, shape, mask);
    assert.ok(pose);
    const partner = index === 9;
    const base = surface(prepared, rig, pose, mask, shape, entry.seat);
    Object.assign(trial, { contact, joints });
    if (entry.seat) testSupport({ prepared, rig, mask }, pose, shape, k, index);
    const anchor = new Vector3().fromArray(base.vertices, target);
    const arm = structuredClone(pose);
    let held: Float32Array | undefined;
    const sweep = partner && process.argv.includes('--sweep');
    let previous: Float32Array | undefined, lastArm: Float32Array | undefined;
    let torsoPeak = 0,
      armPeak = 0;
    const depths = sweep
      ? Array.from({ length: 116 }, (_, i) => i - 95)
      : [-500, load / 2, load, load, -500];
    for (const pressure of partner ? depths : [0]) {
      if (partner) {
        other.apply(arm);
        arm.position = anchor
          .clone()
          .add(new Vector3(0, 0, ((22 - pressure) * scale) / 1000))
          .sub(other.position('wrist.R'))
          .add(new Vector3(...arm.position))
          .toArray();
        other.apply(arm);
      }
      const stages: Record<string, number[]> = {};
      const result = surface(
        prepared,
        rig,
        pose,
        mask,
        shape,
        entry.seat,
        undefined,
        partner ? other : undefined,
        (step, v) => {
          stages[step] = score(rest, v);
        },
      );
      if (!result.settled) console.log('CAP', k, index, pressure);
      const v = result.vertices;
      assert.ok(v.every(Number.isFinite));
      if (sweep) {
        assert.ok(result.settled);
        // Remove rigid travel from the pressing arm. The receiver stays fixed.
        const skin = surface(other.prepared, other, arm, mask, shape, false).vertices;
        const offset = skin.slice();
        yieldArm(other, skin, rig, shape, v, mask);
        for (let i = 0; i < skin.length; i++) offset[i] = skin[i] - offset[i];
        if (previous && lastArm) {
          const change = (a: Float32Array, b: Float32Array, i: number) =>
            Math.hypot(a[i] - b[i], a[i + 1] - b[i + 1], a[i + 2] - b[i + 2]) * 1000;
          for (let i = 0; i < v.length; i += 3) {
            torsoPeak = Math.max(torsoPeak, change(v, previous, i));
            armPeak = Math.max(armPeak, change(offset, lastArm, i));
          }
        }
        previous = v.slice();
        lastArm = offset;
        if (pressure === 20) {
          console.log('SWEEP', JSON.stringify({ id, stepMm: scale, torsoPeak, armPeak }));
          assert.ok(torsoPeak < 1.5 && armPeak < 1.5);
        }
        continue;
      }
      sub.update(v, shape, result.seat, rig.position('root'));
      const wrist = partner ? other.position('wrist.R') : rig.position('wrist.L');
      const { distance, gap } = contactMetrics(
        mask,
        rig.position('root'),
        wrist,
        scale,
        result.seat,
      );
      const depth = (navelDepth() * 1000) / scale;
      const overlap = index >= 8 ? Math.max(0, 22 * scale - distance * 1000) : 0;
      const clearanceMm = clearance(wrist, scale);
      checkCrossing(k, index);
      const final = [...score(rest, v), seatScore(gap), warning(overlap, 3), landmark(depth)];
      if (partner && pressure === load) {
        if (held) {
          assert.ok(held.every((x, i) => Math.abs(x - v[i]) < 1e-6));
          continue;
        }
        held = v.slice();
      }
      if (partner && process.argv.includes('--arm')) {
        const receiver = sub.positions.slice();
        const otherBody = surface(other.prepared, other, arm, mask, shape, false);
        if (pressure === load && process.argv.includes('--timing')) {
          // Time only the paired correction from fixed unloaded bodies.
          // Keep the input copies and the audit subdivision outside the timer.
          const times = [];
          for (let i = 0; i < 100; i++) {
            const abdomen = base.vertices.slice(),
              forearm = otherBody.vertices.slice();
            const start = performance.now();
            const settled = resolvePalm(abdomen, rig, other, mask, shape);
            yieldArm(other, forearm, rig, shape, abdomen, mask);
            const elapsed = performance.now() - start;
            assert.ok(settled);
            if (i >= 20) times.push(elapsed);
          }
          times.sort((a, b) => a - b);
          console.log('TIMING', JSON.stringify({ id, medianMs: times[39], p95Ms: times[75] }));
        }
        sub.update(otherBody.vertices, otherBody.settings);
        let armMl = 0;
        if (process.argv.includes('--paired')) {
          const before = enclosed(sub.positions, sub.triangles);
          const original = otherBody.vertices.slice();
          yieldArm(other, otherBody.vertices, rig, shape, v, mask);
          if (pressure < 0) assert.deepEqual(otherBody.vertices, original);
          sub.update(otherBody.vertices, otherBody.settings);
          if (process.argv.includes('--crossings')) assertClear('Body');
          armMl = enclosed(sub.positions, sub.triangles) - before;
        }
        const measured = embeddedArm(receiver, wrist, scale);
        sub.update(base.vertices, base.settings);
        const driftMl = enclosed(receiver, sub.triangles) - enclosed(sub.positions, sub.triangles);
        if (pressure > 0) {
          // Select on the unloaded surface so moving a ridge cannot move
          // its triangles out of the measurement. Measure both folding
          // across edges and stretch within each triangle.
          const { triangles: t, positions: rest } = sub;
          const edges = new Map<number, [Vector3, Vector3]>();
          const bends: number[] = [],
            areas: number[] = [];
          const triangle = new Triangle();
          for (let j = 0; j < t.length; j += 3) {
            const read = (p: Float32Array) => {
              triangle.a.fromArray(p, 3 * t[j]);
              triangle.b.fromArray(p, 3 * t[j + 1]);
              triangle.c.fromArray(p, 3 * t[j + 2]);
              return triangle.getArea();
            };
            const original = read(rest);
            if (triangle.getMidpoint(new Vector3()).distanceTo(wrist) > 0.23 * scale) continue;
            const a = triangle.getNormal(new Vector3());
            const ratio = read(receiver) / original;
            assert.ok(Number.isFinite(ratio) && ratio > 0);
            areas.push(ratio);
            const b = triangle.getNormal(new Vector3());
            for (let k = 0; k < 3; k++) {
              const u = t[j + k],
                v2 = t[j + ((k + 1) % 3)];
              const key = Math.min(u, v2) * rest.length + Math.max(u, v2);
              const neighbor = edges.get(key);
              if (neighbor)
                bends.push(
                  (Math.abs(b.angleTo(neighbor[1]) - a.angleTo(neighbor[0])) * 180) / Math.PI,
                );
              else edges.set(key, [a, b]);
            }
          }
          bends.sort((a, b) => a - b);
          areas.sort((a, b) => a - b);
          console.log(
            'STRAIN',
            JSON.stringify({
              id,
              pressure,
              p99: bends[Math.floor(0.99 * bends.length)],
              max: bends.at(-1),
              minArea: areas[0],
              maxArea: areas.at(-1),
            }),
          );
        }
        console.log(
          'ARM',
          JSON.stringify({ id, pressure, clearanceMm, armMl, driftMl, ...measured }),
        );
        sub.update(v, shape);
      }
      if (partner && pressure !== load) {
        if (pressure < 0) assert.deepEqual(v, base.vertices);
        continue;
      }
      stages.final = final;
      for (const [step, values] of Object.entries(stages)) {
        const sum = (summary[step] ??= values.map(() => 0));
        values.forEach((n, i) => (sum[i] += n));
      }
      console.log(
        'CASE',
        JSON.stringify({
          k,
          id,
          index,
          azimuth,
          delta,
          pressure,
          gap,
          overlap,
          requested: result.supportPlane,
          actual: result.seat,
          clearanceMm,
          depth,
          stages,
        }),
      );
    }
  }
}
for (const [k, id] of ids.entries()) evaluate(k, id);
console.log('PILOT', JSON.stringify(summary));
function checkCrossing(k: number, index: number) {
  if (process.argv.includes('--crossings')) {
    try {
      assertClear('Body');
    } catch (error) {
      if (!(error instanceof assert.AssertionError)) throw error;
      console.log('CROSS', k, index, error.message);
    }
    if (locked) console.log('CHECKED', k, index);
  }
}

function testSupport(
  { prepared, rig, mask }: ReturnType<typeof prepare>,
  pose: ReturnType<typeof compose>,
  shape: typeof defaults,
  k: number,
  index: number,
) {
  const scale = shape.height / 170;
  for (const offset of [-0.007, 0.007].map((x) => x * scale * (1 + split * 0.25))) {
    const supported = surface(
      prepared,
      rig,
      pose,
      mask,
      shape,
      true,
      undefined,
      undefined,
      undefined,
      offset,
    );
    assert.ok(supported.supportPlane !== null);
    sub.update(supported.vertices, shape, supported.seat, rig.position('root'));
    const { gap } = contactMetrics(
      mask,
      rig.position('root'),
      rig.position('wrist.L'),
      scale,
      supported.supportPlane,
    );
    console.log('SEAT', k, index, offset, gap);
  }
}
