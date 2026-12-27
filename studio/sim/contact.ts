import type { Asset } from '../types.ts';
import type { Flesh } from './flesh.ts';
import { ground } from './ragdoll.ts';
import type { Ragdoll } from './ragdoll.ts';

const KEEP = 3;
// Skin against skin, floor and thrown objects. Candidate pairs are found once
// a frame and resolved every substep together with the tissue.
export function contacts(asset: Asset, body: Flesh) {
  const { n, faces, edges, rest, size, owner } = body;
  const cell = 0.045 * size,
    reach = 0.035 * size,
    skin = 0.0015 * size;
  // Hands and feet push on flesh but do not deform.
  const hard: number[] = [];
  asset.dominant.forEach((label, i) => {
    if (/^(finger|metacarpal|wrist|lowerarm|foot)/.test(label) && i % 4 === 0) hard.push(i);
  });
  const points = n + hard.length;
  // Neighbors along the surface never collide with each other.
  const near = new Uint8Array(n * n);
  const links = Array.from({ length: n }, () => new Array<number>());
  for (let i = 0; i < edges.length; i += 2) {
    links[edges[i]].push(edges[i + 1]);
    links[edges[i + 1]].push(edges[i]);
  }
  for (let i = 0; i < n; i++) {
    let ring = [i];
    near[i * n + i] = 1;
    for (let depth = 0; depth < 6; depth++) {
      const next: number[] = [];
      for (const a of ring)
        for (const b of links[a])
          if (!near[i * n + b]) {
            near[i * n + b] = 1;
            next.push(b);
          }
      ring = next;
    }
  }
  const side = (label: string) => label.slice(-2);
  const hardSide = hard.map((i) => side(asset.dominant[i])),
    hardArm = hard.map((i) => !asset.dominant[i].startsWith('foot'));
  const faceBone = Array.from(
    { length: faces.length / 3 },
    (_, f) => asset.dominant[owner[faces[3 * f]]],
  );
  const limb = faceBone.map((k) =>
    /^(upperarm|shoulder)/.test(k) ? 1 : k.startsWith('lowerleg') ? 2 : 0,
  );
  const faceSide = faceBone.map(side);
  const joined = (h: number, f: number) =>
    limb[f] === (hardArm[h] ? 1 : 2) && faceSide[f] === hardSide[h];

  const pair = new Int32Array(points * KEEP).fill(-1),
    score = new Float64Array(points * KEEP),
    slack = new Float64Array(points * KEEP),
    normal = new Float64Array(3 * points),
    rigid = new Float64Array(3 * hard.length),
    active: number[] = [];
  const count = faces.length / 3,
    mask = 16383;
  const head = new Int32Array(mask + 2),
    list = new Int32Array(count),
    keys = new Int32Array(count),
    plane = new Float64Array(count * 4),
    sorted = new Float64Array(count * 4),
    quiet = new Uint8Array(points);
  let tick = 0;
  // String tests are too slow for the inner loop. Resolve them once.
  const attached = hard.map((_, h) =>
    Uint8Array.from({ length: count }, (__, f) => Number(joined(h, f))),
  );
  const hash = (i: number, j: number, k: number) =>
    ((i * 73856093) ^ (j * 19349663) ^ (k * 83492791)) & mask;

  // Signed height of a rest point over a rest triangle, for skin that already
  // touches in the sculpt.
  function restGap(p: number, f: number) {
    const a = 3 * faces[3 * f],
      b = 3 * faces[3 * f + 1],
      c = 3 * faces[3 * f + 2];
    const ux = rest[b] - rest[a],
      uy = rest[b + 1] - rest[a + 1],
      uz = rest[b + 2] - rest[a + 2],
      vx = rest[c] - rest[a],
      vy = rest[c + 1] - rest[a + 1],
      vz = rest[c + 2] - rest[a + 2];
    const x = uy * vz - uz * vy,
      y = uz * vx - ux * vz,
      z = ux * vy - uy * vx;
    const dx = rest[p] - rest[a],
      dy = rest[p + 1] - rest[a + 1],
      dz = rest[p + 2] - rest[a + 2];
    if (dx * dx + dy * dy + dz * dz > 4 * reach * reach) return skin;
    return Math.min(skin, (dx * x + dy * y + dz * z) / Math.sqrt(x * x + y * y + z * z));
  }

  function prepare({ x }: Flesh, posed: Float32Array) {
    active.length = 0;
    normal.fill(0);
    head.fill(0);
    for (let f = 0; f < count; f++) {
      const a = 3 * faces[3 * f],
        b = 3 * faces[3 * f + 1],
        c = 3 * faces[3 * f + 2];
      const ux = x[b] - x[a],
        uy = x[b + 1] - x[a + 1],
        uz = x[b + 2] - x[a + 2],
        vx = x[c] - x[a],
        vy = x[c + 1] - x[a + 1],
        vz = x[c + 2] - x[a + 2];
      const nx = uy * vz - uz * vy,
        ny = uz * vx - ux * vz,
        nz = ux * vy - uy * vx;
      const length = Math.sqrt(nx * nx + ny * ny + nz * nz) || 1;
      for (const i of [a, b, c]) {
        normal[i] += nx;
        normal[i + 1] += ny;
        normal[i + 2] += nz;
      }
      plane[4 * f] = nx / length;
      plane[4 * f + 1] = ny / length;
      plane[4 * f + 2] = nz / length;
      plane[4 * f + 3] = (nx * x[a] + ny * x[a + 1] + nz * x[a + 2]) / length;
      keys[f] = hash(
        Math.floor((x[a] + x[b] + x[c]) / 3 / cell),
        Math.floor((x[a + 1] + x[b + 1] + x[c + 1]) / 3 / cell),
        Math.floor((x[a + 2] + x[b + 2] + x[c + 2]) / 3 / cell),
      );
      head[keys[f] + 1]++;
    }
    for (let i = 0; i <= mask; i++) head[i + 1] += head[i];
    const fill = head.slice();
    for (let f = 0; f < count; f++) {
      const j = fill[keys[f]]++;
      list[j] = f;
      for (let k = 0; k < 4; k++) sorted[4 * j + k] = plane[4 * f + k];
    }
    tick++;
    for (const [j, i] of hard.entries())
      for (let k = 0; k < 3; k++) rigid[3 * j + k] = posed[3 * i + k];

    for (let i = 0; i < points; i++) {
      // Take turns: skin near other skin every second frame, the rest every
      // fourth. Between turns the previous candidates stay in force.
      const base = i * KEEP;
      if ((i + tick) % (quiet[i] ? 4 : 2)) {
        if (pair[base] >= 0) active.push(i);
        continue;
      }
      pair.fill(-1, base, base + KEEP);
      const own = i < n;
      const source = own ? x : rigid,
        p = 3 * (own ? i : i - n);
      const px = source[p],
        py = source[p + 1],
        pz = source[p + 2];
      const ci = Math.floor(px / cell),
        cj = Math.floor(py / cell),
        ck = Math.floor(pz / cell);
      let found = 0,
        nearby = 0;
      for (let di = -1; di < 2; di++)
        for (let dj = -1; dj < 2; dj++)
          for (let dk = -1; dk < 2; dk++) {
            const key = hash(ci + di, cj + dj, ck + dk);
            for (let j = head[key]; j < head[key + 1]; j++) {
              const nx = sorted[4 * j],
                ny = sorted[4 * j + 1],
                nz = sorted[4 * j + 2];
              const gap = nx * px + ny * py + nz * pz - sorted[4 * j + 3];
              if (gap > 0.045 * size || gap < -reach) continue;
              const f = list[j];
              if (own) {
                if (normal[3 * i] * nx + normal[3 * i + 1] * ny + normal[3 * i + 2] * nz > 0)
                  continue;
                if (near[i * n + faces[3 * f]] || near[i * n + faces[3 * f + 1]]) continue;
              } else if (attached[i - n][f]) continue;
              nearby = 1;
              if (gap > 0.012 * size) continue;
              const a = 3 * faces[3 * f],
                b = 3 * faces[3 * f + 1],
                c = 3 * faces[3 * f + 2];
              const dx = (x[a] + x[b] + x[c]) / 3 - px + nx * gap,
                dy = (x[a + 1] + x[b + 1] + x[c + 1]) / 3 - py + ny * gap,
                dz = (x[a + 2] + x[b + 2] + x[c + 2]) / 3 - pz + nz * gap;
              const distance = dx * dx + dy * dy + dz * dz + 0.3 * gap * gap;
              if (distance > cell * cell) continue;
              let slot = base;
              for (let k = base; k < base + KEEP; k++) {
                if (pair[k] < 0) {
                  slot = k;
                  break;
                }
                if (score[k] > score[slot]) slot = k;
              }
              if (pair[slot] >= 0 && score[slot] < distance) continue;
              pair[slot] = f;
              score[slot] = distance;
              slack[slot] = own ? restGap(3 * i, f) : skin;
              found = 1;
            }
          }
      quiet[i] = 1 - nearby;
      if (found) active.push(i);
    }
  }

  function solve({ x, last, w }: Flesh, { balls, seat }: Ragdoll, h: number) {
    for (const i of active) {
      const own = i < n;
      const source = own ? x : rigid,
        p = 3 * (own ? i : i - n),
        wp = own ? w[i] : 0;
      for (let k = i * KEEP; k < (i + 1) * KEEP; k++) {
        const f = pair[k];
        if (f < 0) continue;
        const ia = faces[3 * f],
          ib = faces[3 * f + 1],
          ic = faces[3 * f + 2];
        const a = 3 * ia,
          b = 3 * ib,
          c = 3 * ic;
        const ux = x[b] - x[a],
          uy = x[b + 1] - x[a + 1],
          uz = x[b + 2] - x[a + 2],
          vx = x[c] - x[a],
          vy = x[c + 1] - x[a + 1],
          vz = x[c + 2] - x[a + 2],
          dx = source[p] - x[a],
          dy = source[p + 1] - x[a + 1],
          dz = source[p + 2] - x[a + 2];
        let nx = uy * vz - uz * vy,
          ny = uz * vx - ux * vz,
          nz = ux * vy - uy * vx;
        const length = Math.sqrt(nx * nx + ny * ny + nz * nz);
        if (length < 1e-12) continue;
        nx /= length;
        ny /= length;
        nz /= length;
        const gap = nx * dx + ny * dy + nz * dz - slack[k];
        if (gap >= 0 || gap < -reach) continue;
        const uu = ux * ux + uy * uy + uz * uz,
          uv = ux * vx + uy * vy + uz * vz,
          vv = vx * vx + vy * vy + vz * vz,
          du = dx * ux + dy * uy + dz * uz,
          dv = dx * vx + dy * vy + dz * vz;
        const det = uu * vv - uv * uv;
        const s = (vv * du - uv * dv) / det,
          t = (uu * dv - uv * du) / det;
        if (s < -0.02 || t < -0.02 || s + t > 1.02) continue;
        const o = 1 - s - t;
        const sum = wp + w[ia] * o * o + w[ib] * s * s + w[ic] * t * t;
        if (!sum) continue;
        // Bound the correction so deep overlaps release over a few steps.
        const lambda = Math.max(gap, -1.2 * h) / sum;
        if (own) {
          x[p] -= wp * lambda * nx;
          x[p + 1] -= wp * lambda * ny;
          x[p + 2] -= wp * lambda * nz;
        }
        x[a] += w[ia] * o * lambda * nx;
        x[a + 1] += w[ia] * o * lambda * ny;
        x[a + 2] += w[ia] * o * lambda * nz;
        x[b] += w[ib] * s * lambda * nx;
        x[b + 1] += w[ib] * s * lambda * ny;
        x[b + 2] += w[ib] * s * lambda * nz;
        x[c] += w[ic] * t * lambda * nx;
        x[c + 1] += w[ic] * t * lambda * ny;
        x[c + 2] += w[ic] * t * lambda * nz;
      }
    }
    for (const { p, radius } of balls)
      for (let i = 0, j = 0; i < n; i++, j += 3) {
        const dx = x[j] - p.x,
          dy = x[j + 1] - p.y,
          dz = x[j + 2] - p.z,
          square = dx * dx + dy * dy + dz * dz;
        if (square >= radius * radius || !w[i]) continue;
        const s = radius / Math.sqrt(square || 1) - 1;
        x[j] += dx * s;
        x[j + 1] += dy * s;
        x[j + 2] += dz * s;
      }
    for (let i = 0, j = 0; i < n; i++, j += 3) {
      const floor = seat ? ground(seat, x[j], x[j + 1], x[j + 2], size) : 0;
      if (x[j + 1] >= floor || !w[i]) continue;
      const load = Math.min(
        1,
        (0.7 * (floor - x[j + 1])) / (Math.hypot(x[j] - last[j], x[j + 2] - last[j + 2]) + 1e-9),
      );
      x[j + 1] = floor;
      x[j] += (last[j] - x[j]) * load;
      x[j + 2] += (last[j + 2] - x[j + 2]) * load;
    }
  }
  return { prepare, solve };
}
