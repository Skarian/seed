import { MathUtils } from 'three';
import type { Vector3 } from 'three';
import type { Asset, Shape } from '../types.ts';

const { smoothstep, lerp } = MathUtils;
export type Flesh = ReturnType<typeof growFlesh>;

// Body region that carries simulated tissue. Forearms, hands, feet and face
// follow bone.
const fleshy = /^(root|pelvis|spine|clavicle|shoulder|upperarm|upperleg|lowerleg|neck01)/;

// Build two layers of prisms between the skin and a bone-attached core. Fat
// thickness comes from the actual sculpted body, so every build gets its own
// mass, stiffness and range of travel.
export function growFlesh(
  asset: Asset,
  shape: Shape,
  bind: Float32Array,
  masks: Float32Array,
  bust: Float32Array,
  hinges: Vector3[],
) {
  const { triangles } = asset.arrays,
    size = shape.height / 170;
  const local = new Int32Array(bind.length / 3).fill(-1),
    owners: number[] = [];
  // Keep whole triangles only. A lone vertex has no tissue to belong to.
  const soft = asset.dominant.map((label) => fleshy.test(label)),
    kept = new Uint8Array(soft.length);
  for (let i = 0; i < triangles.length; i += 3) {
    const f = [triangles[i], triangles[i + 1], triangles[i + 2]];
    if (f.every((v) => soft[v])) for (const v of f) kept[v] = 1;
  }
  for (let i = 0; i < kept.length; i++) if (kept[i]) local[i] = owners.push(i) - 1;
  const n = owners.length,
    faces: number[] = [],
    pinned = new Uint8Array(n);
  for (let i = 0; i < triangles.length; i += 3) {
    const f = [local[triangles[i]], local[triangles[i + 1]], local[triangles[i + 2]]];
    if (f.every((v) => v >= 0)) faces.push(...f);
    else for (const v of f) if (v >= 0) pinned[v] = 1;
  }
  const rest = new Float64Array(9 * n);
  for (const [i, v] of owners.entries())
    for (let k = 0; k < 3; k++) rest[3 * i + k] = bind[3 * v + k];
  const edges = uniqueEdges(faces);
  const links = Array.from({ length: n }, () => new Array<number>());
  for (let i = 0; i < edges.length; i += 2) {
    links[edges[i]].push(edges[i + 1]);
    links[edges[i + 1]].push(edges[i]);
  }
  const relax = (
    v: Float64Array,
    offset: number,
    passes: number,
    amount: (i: number) => number = () => 0.5,
  ) => {
    for (let p = 0; p < passes; p++)
      for (let i = 0; i < n; i++) {
        const w = amount(i);
        if (w)
          for (let k = 0; k < 3; k++) {
            let sum = 0;
            for (const j of links[i]) sum += v[offset + 3 * j + k];
            const at = offset + 3 * i + k;
            v[at] += w * (sum / links[i].length - v[at]);
          }
      }
  };
  const normal = vertexNormals(rest, faces, n);
  relax(normal, 0, 6);
  unit(normal);
  const chord = halfChord(rest, faces, normal, n, 0.17 * size);
  const core = 6 * n;
  const free = new Float64Array(n);
  for (const [i, v] of owners.entries()) {
    const h = asset.chart[3 * v + 1],
      belly = masks[4 * v],
      seat = masks[4 * v + 1];
    free[i] = smoothstep(bust[3 * v], 0.03, 0.2);
    // Ribs, scapulae and shins sit close to the skin. The abdomen, seat and
    // thighs hold tissue down to the spine, pelvis and femur.
    const ribs = smoothstep(h, 0.17, 0.27) * (1 - smoothstep(h, 0.5, 0.56));
    const trunk = /^(root|pelvis|spine|clavicle|shoulder|neck)/.test(asset.dominant[v]);
    // Seat the core near the axis of a joint so that a fold cannot crush it.
    let hinge = 0;
    for (const p of hinges)
      hinge = Math.max(
        hinge,
        1 -
          smoothstep(
            Math.hypot(rest[3 * i] - p.x, rest[3 * i + 1] - p.y, rest[3 * i + 2] - p.z) / size,
            0.07,
            0.15,
          ),
      );
    const cap =
      (trunk ? lerp(0.05, 0.026, ribs) + 0.03 * belly + 0.035 * seat : 0.055) * size +
      0.03 * size * hinge;
    const depth = Math.max(0.008 * size, Math.min(cap, chord[i] * (trunk ? 0.6 : 0.62)));
    for (let k = 0; k < 3; k++)
      rest[core + 3 * i + k] = rest[3 * i + k] - normal[3 * i + k] * depth;
  }
  relax(rest, core, 4);
  // The chest wall spans the root of the bust like a membrane over the ribs.
  relax(rest, core, 260, (i) => free[i] && 1);
  for (let i = 0; i < n; i++) {
    let gap = 0;
    for (let k = 0; k < 3; k++)
      gap += (rest[3 * i + k] - rest[core + 3 * i + k]) * normal[3 * i + k];
    const push = Math.max(0, 0.008 * size - gap);
    for (let k = 0; k < 3; k++) rest[core + 3 * i + k] -= push * normal[3 * i + k];
  }
  const fat = MathUtils.clamp(0.25 + 0.5 * shape.weight + 0.35 * shape.adipose, 0.2, 0.75);
  for (let i = 0; i < 3 * n; i++) {
    const f = lerp(fat, 0.5, free[Math.floor(i / 3)]);
    rest[3 * n + i] = lerp(rest[i], rest[core + i], f);
  }

  // Material per vertex in pascals. The soft-tissue dials scale it directly.
  const outer = new Float64Array(n),
    inner = new Float64Array(n);
  for (const [i, v] of owners.entries()) {
    const belly = masks[4 * v] * shape.bellySoft,
      seat = masks[4 * v + 1] * shape.gluteSoft,
      give = Math.max(belly, seat, free[i] * lerp(shape.bustSoft, 1 - shape.firmness, 0.4));
    const lean = 1 - 0.55 * shape.weight - 0.35 * shape.adipose;
    outer[i] = lerp(7000 + 6000 * Math.max(0, lean), 2300, give);
    inner[i] = lerp(11000 + 14000 * shape.muscle, 3200, Math.max(give, 0.9 * free[i]));
  }

  // Lean necks, calves and arms have too little tissue for two moving layers.
  const thin = owners.map((v) => {
    const label = asset.dominant[v];
    return /^(neck|lowerleg)/.test(label) || (label.startsWith('upperarm') && fat < 0.5);
  });
  const count = faces.length / 3,
    mass = new Float64Array(3 * n),
    node: number[] = [],
    inverse: number[] = [],
    shear: number[] = [],
    bulk: number[] = [];
  let e = 0;
  for (let j = 0; j < 2 * count; j++) {
    const layer = j < count ? 1 : 0,
      f = 3 * (j % count);
    const ids = [faces[f], faces[f + 1], faces[f + 2]];
    for (let k = 0; k < 3; k++) {
      node[6 * e + k] = ids[k] + layer * n;
      node[6 * e + 3 + k] = ids[k] + (layer + 1) * n;
    }
    const m = frame(rest, node, 6 * e);
    const det = invert(m, inverse, 9 * e);
    // Skip slivers that fold in the sculpt and tissue that cannot move.
    if (det < 1e-10 || (layer && ids.every((v) => thin[v]))) continue;
    const space = det / 2,
      mu = ids.reduce((s, v) => s + (layer ? inner : outer)[v], 0) / 3;
    shear[e] = 1 / (mu * space);
    bulk[e] = 1 / (28 * mu * space);
    for (let k = 0; k < 6; k++) mass[node[6 * e + k]] += (space * 980) / 6;
    e++;
  }
  node.length = 6 * e;
  inverse.length = 9 * e;
  const skinRest = new Float64Array(edges.length / 2);
  const w = new Float64Array(3 * n);
  for (let i = 0; i < 2 * n; i++)
    w[i] = pinned[i % n] || !mass[i] || (i >= n && thin[i - n]) ? 0 : 1 / mass[i];
  for (let i = 0; i < edges.length; i += 2) {
    const a = 3 * edges[i],
      b = 3 * edges[i + 1];
    skinRest[i / 2] = Math.hypot(
      rest[a] - rest[b],
      rest[a + 1] - rest[b + 1],
      rest[a + 2] - rest[b + 2],
    );
  }
  const owner = new Uint32Array(3 * n);
  for (let i = 0; i < 3 * n; i++) owner[i] = owners[i % n];
  const damping = new Float64Array(3 * n),
    travel = new Float64Array(3 * n);
  for (let i = 0; i < 3 * n; i++) {
    const p = 3 * (i % n);
    damping[i] = lerp(22, 10, free[i % n]);
    // Tissue tears before it leaves its own thickness. Bound it there.
    travel[i] =
      0.012 * size +
      0.8 *
        Math.hypot(
          rest[p] - rest[core + p],
          rest[p + 1] - rest[core + p + 1],
          rest[p + 2] - rest[core + p + 2],
        );
  }
  return {
    n,
    faces: Uint32Array.from(faces),
    edges: Uint32Array.from(edges),
    rest,
    owner,
    node: Uint32Array.from(node),
    inverse: Float64Array.from(inverse),
    shear: Float64Array.from(shear),
    bulk: Float64Array.from(bulk),
    w,
    skinRest,
    damping,
    travel,
    size,
    x: rest.slice(),
    last: rest.slice(),
    v: new Float64Array(9 * n),
    from: rest.slice(),
    to: rest.slice(),
    up: new Float64Array(9 * n),
  };
}

function uniqueEdges(faces: number[]) {
  const seen = new Set<number>(),
    out: number[] = [];
  for (let i = 0; i < faces.length; i++) {
    const a = faces[i],
      b = faces[i % 3 === 2 ? i - 2 : i + 1];
    const key = Math.min(a, b) * 65536 + Math.max(a, b);
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(a, b);
  }
  return out;
}

function vertexNormals(v: Float64Array, faces: ArrayLike<number>, n: number) {
  const out = new Float64Array(3 * n);
  for (let f = 0; f < faces.length; f += 3) {
    const a = 3 * faces[f],
      b = 3 * faces[f + 1],
      c = 3 * faces[f + 2];
    const ux = v[b] - v[a],
      uy = v[b + 1] - v[a + 1],
      uz = v[b + 2] - v[a + 2],
      vx = v[c] - v[a],
      vy = v[c + 1] - v[a + 1],
      vz = v[c + 2] - v[a + 2];
    for (const i of [a, b, c]) {
      out[i] += uy * vz - uz * vy;
      out[i + 1] += uz * vx - ux * vz;
      out[i + 2] += ux * vy - uy * vx;
    }
  }
  unit(out);
  return out;
}

function unit(v: Float64Array) {
  for (let i = 0; i < v.length; i += 3) {
    const l = Math.hypot(v[i], v[i + 1], v[i + 2]) || 1;
    v[i] /= l;
    v[i + 1] /= l;
    v[i + 2] /= l;
  }
}

// Half the distance to the opposite skin, measured straight inward.
function halfChord(
  v: Float64Array,
  faces: number[],
  normal: Float64Array,
  n: number,
  limit: number,
) {
  const out = new Float64Array(n).fill(limit);
  for (let f = 0; f < faces.length; f += 3) {
    const a = 3 * faces[f],
      b = 3 * faces[f + 1],
      c = 3 * faces[f + 2];
    const cx = (v[a] + v[b] + v[c]) / 3,
      cy = (v[a + 1] + v[b + 1] + v[c + 1]) / 3,
      cz = (v[a + 2] + v[b + 2] + v[c + 2]) / 3;
    const ux = v[b] - v[a],
      uy = v[b + 1] - v[a + 1],
      uz = v[b + 2] - v[a + 2],
      wx = v[c] - v[a],
      wy = v[c + 1] - v[a + 1],
      wz = v[c + 2] - v[a + 2];
    const radius = ux * ux + uy * uy + uz * uz + wx * wx + wy * wy + wz * wz;
    for (let i = 0; i < n; i++) {
      const p = 3 * i,
        dx = -normal[p],
        dy = -normal[p + 1],
        dz = -normal[p + 2];
      const ox = cx - v[p],
        oy = cy - v[p + 1],
        oz = cz - v[p + 2];
      const along = ox * dx + oy * dy + oz * dz;
      if (along < 0.006 || along > 2 * out[i] + 0.05) continue;
      if (ox * ox + oy * oy + oz * oz - along * along > radius) continue;
      const px = dy * wz - dz * wy,
        py = dz * wx - dx * wz,
        pz = dx * wy - dy * wx;
      const det = ux * px + uy * py + uz * pz;
      if (det > -1e-12) continue;
      const sx = v[p] - v[a],
        sy = v[p + 1] - v[a + 1],
        sz = v[p + 2] - v[a + 2];
      const s = (sx * px + sy * py + sz * pz) / det;
      if (s < 0 || s > 1) continue;
      const qx = sy * uz - sz * uy,
        qy = sz * ux - sx * uz,
        qz = sx * uy - sy * ux;
      const t = (dx * qx + dy * qy + dz * qz) / det;
      if (t < 0 || s + t > 1) continue;
      const hit = (wx * qx + wy * qy + wz * qz) / det;
      if (hit > 0.004) out[i] = Math.min(out[i], hit / 2);
    }
  }
  return out;
}

// Mean edge vectors of a prism and its thickness, as matrix columns.
function frame(x: Float64Array, node: number[], at: number) {
  const m = new Float64Array(9);
  for (let k = 0; k < 3; k++) {
    const p = [0, 1, 2, 3, 4, 5].map((j) => x[3 * node[at + j] + k]);
    m[3 * k] = (p[1] - p[0] + p[4] - p[3]) / 2;
    m[3 * k + 1] = (p[2] - p[0] + p[5] - p[3]) / 2;
    m[3 * k + 2] = (p[0] + p[1] + p[2] - p[3] - p[4] - p[5]) / 3;
  }
  return m;
}

function invert(m: Float64Array, out: number[], at: number) {
  const [a, b, c, d, e, f, g, h, i] = m;
  const det = a * (e * i - f * h) - b * (d * i - f * g) + c * (d * h - e * g);
  const s = det ? 1 / det : 0;
  for (const [j, v] of [
    e * i - f * h,
    c * h - b * i,
    b * f - c * e,
    f * g - d * i,
    a * i - c * g,
    c * d - a * f,
    d * h - e * g,
    b * g - a * h,
    a * e - b * d,
  ].entries())
    out[at + j] = v * s;
  return det;
}
