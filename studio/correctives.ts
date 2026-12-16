import { reliefMap } from './relief.ts';
import { relaxSkin } from './strain.ts';
import { Vector3, Quaternion } from 'three';
import type { Prepared, Rig, Shape } from './types.ts';

export const trial = { joints: false, contact: false, compare: false };
const reliefCache = new WeakMap<Float32Array, ReturnType<typeof reliefMap>>();
const thickness = new WeakMap<Prepared, Float32Array>();
const restAreas = new WeakMap<Prepared, Float32Array>();
export function bindAreas(body: Prepared, v: Float32Array) {
  if (trial.contact || trial.compare) {
    const { chart, arrays } = body.asset;
    let relief = reliefCache.get(chart);
    if (!relief) {
      relief = reliefMap(chart, Uint32Array.from(arrays.triangles));
      reliefCache.set(chart, relief);
    }
    const layer = new Float32Array(v.length / 3);
    relief(v, body.model.settings, layer);
    thickness.set(body, layer);
  }
  if (!trial.joints && !trial.compare) return;
  const {
    chart,
    arrays: { triangles },
  } = body.asset;
  const rows: number[] = [];
  const a = new Vector3(),
    b = new Vector3(),
    c = new Vector3();
  for (let j = 0; j < triangles.length; j += 3) {
    const i = 3 * triangles[j],
      x = Math.abs(chart[i]),
      y = chart[i + 1];
    if (!(x < 0.195 && y > -0.17 && y < 0.05) && !(x > 0.105 && x < 0.24 && y > 0.33 && y < 0.52))
      continue;
    const k = 3 * triangles[j + 1],
      l = 3 * triangles[j + 2];
    a.fromArray(v, i);
    b.fromArray(v, k);
    c.fromArray(v, l);
    rows.push(i, k, l, b.sub(a).cross(c.sub(a)).length());
  }
  restAreas.set(body, Float32Array.from(rows));
}

// Project compressed triangles along their area gradients. Equal vertex
// masses preserve the centroid, with no pull toward the original pose.
export function unfold(body: Prepared, v: Float32Array) {
  if (!trial.joints) return;
  const rows = restAreas.get(body);
  if (!rows) return;
  const a = new Vector3(),
    b = new Vector3(),
    c = new Vector3(),
    n = new Vector3();
  const ga = new Vector3(),
    gb = new Vector3(),
    gc = new Vector3();
  for (let pass = 0; pass < 5; pass++) {
    let count = 0;
    for (let j = 0; j < rows.length; j += 4) {
      const i = rows[j],
        k = rows[j + 1],
        l = rows[j + 2];
      a.fromArray(v, i);
      b.fromArray(v, k);
      c.fromArray(v, l);
      n.crossVectors(gb.subVectors(b, a), gc.subVectors(c, a));
      const area = n.length(),
        limit = rows[j + 3] * 0.36;
      if (area >= limit || area < 1e-12) continue;
      n.divideScalar(area);
      ga.subVectors(b, c).cross(n);
      gb.subVectors(c, a).cross(n);
      gc.subVectors(a, b).cross(n);
      const norm = ga.lengthSq() + gb.lengthSq() + gc.lengthSq();
      const step = Math.min((0.78 * (limit - area)) / norm, 0.0012 / Math.sqrt(norm));
      a.addScaledVector(ga, step).toArray(v, i);
      b.addScaledVector(gb, step).toArray(v, k);
      c.addScaledVector(gc, step).toArray(v, l);
      count++;
    }
    if (!count) break;
  }
}

// Carry a neighborhood with a loaded palm. The pressure center moves
// inward while skin beside it can slide outward along the surface.
export function supportHand(
  v: Float32Array,
  rig: Rig,
  partner: Rig | undefined,
  mask: Float32Array,
  s: Shape,
  seat: number | null,
) {
  relaxSkin(v, rig.prepared);
  if (!trial.contact) return true;
  if (seat !== null) loadSeat(v, rig, s, seat);
  for (let sweep = 0; sweep < 5; sweep++) {
    let moved = solve(v, rig, rig, mask, s);
    if (partner) moved += solve(v, rig, partner, mask, s);
    if (!moved) return true;
    relaxSkin(v, rig.prepared);
  }
  return false;
}
function solve(v: Float32Array, rig: Rig, source: Rig, mask: Float32Array, s: Shape) {
  const scale = s.height / 170;
  const layer = thickness.get(rig.prepared);
  if (!layer) return 0;
  let moved = 0;
  const radius = (0.022 * source.prepared.model.settings.height) / 170;
  const delta = new Vector3(),
    center = new Vector3(),
    axis = new Vector3();
  const turn = new Quaternion();
  for (const side of ['L', 'R']) {
    const wrist = source.position('wrist.' + side);
    const palm = source.position('finger3-1.' + side).sub(wrist);
    const inv = 1 / Math.max(1e-8, palm.lengthSq());
    const { active, probes } = samples(v, mask, rig, wrist, palm, inv, scale);
    if (!probes.length) continue;
    const sample = new Vector3();
    for (let pass = 0; pass < 18; pass++) {
      let peak = -1,
        depth = 0;
      for (const { i, ring, weight } of probes) {
        delta.fromArray(v, i).multiplyScalar(1 - weight * ring.length);
        for (const n of ring) delta.addScaledVector(sample.fromArray(v, n), weight);
        sample.copy(delta);
        delta.sub(wrist);
        delta.addScaledVector(palm, -Math.min(1, Math.max(0, delta.dot(palm) * inv)));
        const j = (i / 3) * 4;
        const freedom = Math.min(1, 3 * Math.max(mask[j], mask[j + 1], mask[j + 2]));
        const load = (radius + 0.00065 * scale + layer[i / 3] - delta.length()) * freedom;
        if (load > depth) {
          peak = i;
          center.copy(sample);
          depth = load;
          axis.copy(delta);
        }
      }
      if (peak < 0 || depth < 0.00035 * scale) break;

      moved++;
      const j = (peak / 3) * 4;
      const k =
        mask[j + 2] > mask[j] && mask[j + 2] > mask[j + 1] ? 2 : Number(mask[j + 1] > mask[j]);
      const soft = [s.bellySoft, s.gluteSoft, s.bustSoft * (1 - 0.5 * s.firmness)][k];
      rig.nodes[k === 2 ? 'spine02' : 'spine05'].getWorldQuaternion(turn);
      const { chart } = rig.prepared.asset;
      const lateral = k === 0 ? chart[peak] / 0.14 : 0;
      const normal = new Vector3(-lateral, 0, k === 1 ? 1 : -Math.max(0.16, 1 - lateral * lateral))
        .normalize()
        .applyQuaternion(turn);
      axis.normalize();
      axis.lerp(normal, axis.dot(normal) < 0 ? 0.85 : 0.32).normalize();
      const width = scale * (0.053 + 0.028 * soft);
      const compliance = Math.max(0.15, Math.min(1, mask[j + k] * 3));
      const move = Math.min(0.006 * scale, depth / compliance + 0.0008 * scale);
      for (const i of active) {
        const w = Math.min(1, mask[(i / 3) * 4 + k] * 5);
        if (!w) continue;
        delta.fromArray(v, i).sub(center);
        const r = delta.lengthSq() / (width * width);
        if (r >= 4) continue;
        const travel = w * move * (1 - r / 4) ** 4;
        delta
          .addScaledVector(axis, -delta.dot(axis))
          .multiplyScalar((0.32 * soft) / width)
          .add(axis);
        v[i] += travel * delta.x;
        v[i + 1] += travel * delta.y;
        v[i + 2] += travel * delta.z;
      }
    }
  }
  return moved;
}

function samples(
  v: Float32Array,
  mask: Float32Array,
  rig: Rig,
  wrist: Vector3,
  palm: Vector3,
  inv: number,
  scale: number,
) {
  const delta = new Vector3();
  const active: number[] = [];
  const edges = rig.prepared.edges;
  for (let j = 0, i = 0; i < v.length; i += 3, j += 4) {
    const w = Math.max(mask[j], mask[j + 1], mask[j + 2]);
    if (w < 0.005) continue;
    delta.fromArray(v, i).sub(wrist);
    delta.addScaledVector(palm, -Math.min(1, Math.max(0, delta.dot(palm) * inv)));
    if (delta.lengthSq() < 0.032 * scale * scale) active.push(i);
  }

  const probes = [];
  for (const i of active) {
    delta.fromArray(v, i).sub(wrist);
    delta.addScaledVector(palm, -Math.min(1, Math.max(0, delta.dot(palm) * inv)));
    if (delta.lengthSq() > 0.004 * scale * scale) continue;
    // Test exactly the same vertex stencil the renderer uses for Loop subdivision.
    const ring = rig.prepared.asset.adjacent[i / 3].map((e) => edges[e] + edges[e + 1] - i);
    probes.push({ i, ring, weight: ring.length === 3 ? 3 / 16 : 3 / (8 * ring.length) });
    for (const n of ring) if (n > i) probes.push({ i, ring: [n], weight: 0.5 });
  }
  return { active, probes };
}

// Allow a settling pad to reach the support again after fold and edge
// smoothing. Anchor the upper pelvis and taper into the unsupported thigh.
function loadSeat(v: Float32Array, rig: Rig, s: Shape, plane: number) {
  const size = s.height / 170;
  const root = rig.position('root');
  const { dominant, chart } = rig.prepared.asset;
  const support: number[] = [];
  for (let i = 0; i < v.length; i += 3) {
    if (!/^(pelvis|root|upperleg)/.test(dominant[i / 3])) continue;
    if (Math.abs(v[i + 2] - root.z) < 0.33 * size) support.push(i);
  }
  const layer = thickness.get(rig.prepared);
  if (!layer) return;
  const depth = 0.115 + 0.06 * s.gluteSoft;
  // Broaden the footprint as the mobile pad yields. The centre stays
  // anchored at the plane and displaced tissue follows the outer rim.
  let bottom = Infinity;
  for (const i of support)
    if (Math.abs(v[i + 2] - root.z) < 0.211 * size) bottom = Math.min(bottom, v[i + 1]);
  if (!Number.isFinite(bottom)) return;
  for (const i of support) {
    const h = (v[i + 1] - bottom) / size;
    const z = (v[i + 2] - root.z) / size;
    const rim = Math.max(0, Math.min(1, (0.31 - Math.abs(z)) / 0.106));
    if (h < 0 || h > 0.16) continue;
    const range = 0.021 + 0.024 * s.gluteSoft;
    const weight =
      rim * rim * (3 - 2 * rim) * (0.52 + 0.4 * s.gluteSoft) * Math.exp(-((h / range) ** 2));
    const side = Math.tanh(chart[i] / 0.05);
    const radius = (v[i] - root.x) / size - 0.071 * side;
    const allowance = layer[i / 3] * Math.exp(-((h / range) ** 2)) * rim;
    v[i + 1] -= size * h * weight - allowance;
    const spread = size * weight * range * 0.21;
    v[i] += spread * Math.tanh(radius / 0.06);
    v[i + 2] += spread * Math.tanh((z + 0.035) / 0.078);
  }
  relaxSkin(v, rig.prepared);
  for (let step = 0; step < 4; step++) {
    let low = Infinity;
    for (const i of support) {
      if (Math.abs(v[i + 2] - root.z) < 0.211 * size) low = Math.min(low, v[i + 1]);
    }
    const gap = (low - plane) / size;
    if (!Number.isFinite(low) || Math.abs(gap) < 0.00035) break;
    const travel = Math.min(0.012, Math.max(-0.012, gap));
    for (const i of support) {
      const z = (v[i + 2] - root.z) / size;
      const side = Math.tanh(chart[i] / 0.05);
      const d = (v[i + 1] - low) / size;
      const taper = Math.max(0, Math.min(1, (0.33 - Math.abs(z)) / 0.119));
      const w = taper * taper * (3 - 2 * taper) * Math.exp(-((d / depth) ** 2) * 2.8);
      const radius = (v[i] - root.x) / size - 0.071 * side;
      const shift = travel * size * w;
      v[i + 1] -= shift;
      const spreading = 0.3 * s.gluteSoft * Math.exp(-((d / 0.062) ** 2));
      v[i] -= shift * spreading * Math.tanh(radius / 0.085);
      v[i + 2] -= shift * spreading * Math.tanh((z + 0.035) / 0.092);
    }
    relaxSkin(v, rig.prepared);
  }
}
