import { skinPoints } from './skin.ts';
import type { Skin } from './skin.ts';
import type { Flesh } from './flesh.ts';

const GRAVITY = 9.81;
// One Gauss-Seidel sweep of compressible neo-Hookean prisms (XPBD).
function solveVolume(body: Flesh, h: number) {
  const { node, inverse, shear, bulk, w, x } = body;
  const step = 1 / (h * h);
  for (let e = 0; e < shear.length; e++) {
    const at = 6 * e,
      a = node[at],
      b = node[at + 1],
      c = node[at + 2],
      d = node[at + 3],
      f = node[at + 4],
      g = node[at + 5];
    const wa = w[a],
      wb = w[b],
      wc = w[c],
      wd = w[d],
      wf = w[f],
      wg = w[g];
    if (wa + wb + wc + wd + wf + wg === 0) continue;
    const A = 3 * a,
      B = 3 * b,
      C = 3 * c,
      D = 3 * d,
      E = 3 * f,
      G = 3 * g;
    const m = 9 * e;
    const i0 = inverse[m],
      i1 = inverse[m + 1],
      i2 = inverse[m + 2],
      i3 = inverse[m + 3],
      i4 = inverse[m + 4],
      i5 = inverse[m + 5],
      i6 = inverse[m + 6],
      i7 = inverse[m + 7],
      i8 = inverse[m + 8];
    const ux = (x[B] - x[A] + x[E] - x[D]) * 0.5,
      uy = (x[B + 1] - x[A + 1] + x[E + 1] - x[D + 1]) * 0.5,
      uz = (x[B + 2] - x[A + 2] + x[E + 2] - x[D + 2]) * 0.5;
    const vx = (x[C] - x[A] + x[G] - x[D]) * 0.5,
      vy = (x[C + 1] - x[A + 1] + x[G + 1] - x[D + 1]) * 0.5,
      vz = (x[C + 2] - x[A + 2] + x[G + 2] - x[D + 2]) * 0.5;
    const tx = (x[A] + x[B] + x[C] - x[D] - x[E] - x[G]) / 3,
      ty = (x[A + 1] + x[B + 1] + x[C + 1] - x[D + 1] - x[E + 1] - x[G + 1]) / 3,
      tz = (x[A + 2] + x[B + 2] + x[C + 2] - x[D + 2] - x[E + 2] - x[G + 2]) / 3;
    // Deformation gradient.
    const f00 = ux * i0 + vx * i3 + tx * i6,
      f01 = ux * i1 + vx * i4 + tx * i7,
      f02 = ux * i2 + vx * i5 + tx * i8,
      f10 = uy * i0 + vy * i3 + ty * i6,
      f11 = uy * i1 + vy * i4 + ty * i7,
      f12 = uy * i2 + vy * i5 + ty * i8,
      f20 = uz * i0 + vz * i3 + tz * i6,
      f21 = uz * i1 + vz * i4 + tz * i7,
      f22 = uz * i2 + vz * i5 + tz * i8;
    // Cofactors give the gradient of the volume ratio.
    const c00 = f11 * f22 - f12 * f21,
      c01 = f12 * f20 - f10 * f22,
      c02 = f10 * f21 - f11 * f20,
      c10 = f02 * f21 - f01 * f22,
      c11 = f00 * f22 - f02 * f20,
      c12 = f01 * f20 - f00 * f21,
      c20 = f01 * f12 - f02 * f11,
      c21 = f02 * f10 - f00 * f12,
      c22 = f00 * f11 - f01 * f10;
    const J = f00 * c00 + f01 * c01 + f02 * c02;
    const Jc = J > 0.15 ? J : 0.15;
    const energy =
      f00 * f00 +
      f01 * f01 +
      f02 * f02 +
      f10 * f10 +
      f11 * f11 +
      f12 * f12 +
      f20 * f20 +
      f21 * f21 +
      f22 * f22 -
      3 -
      2 * Math.log(Jc);
    // Distortion and volume are solved together from the same gradient.
    const cd = energy > 1e-9 ? Math.sqrt(energy) : 0,
      s = cd ? 1 / cd : 0,
      r = s / Jc,
      ch = J - 1;
    const p00 = s * f00 - r * c00,
      p01 = s * f01 - r * c01,
      p02 = s * f02 - r * c02,
      p10 = s * f10 - r * c10,
      p11 = s * f11 - r * c11,
      p12 = s * f12 - r * c12,
      p20 = s * f20 - r * c20,
      p21 = s * f21 - r * c21,
      p22 = s * f22 - r * c22;
    // Columns: half sums for the two edges, a third for thickness.
    const d0x = (p00 * i0 + p01 * i1 + p02 * i2) * 0.5,
      d0y = (p10 * i0 + p11 * i1 + p12 * i2) * 0.5,
      d0z = (p20 * i0 + p21 * i1 + p22 * i2) * 0.5,
      d1x = (p00 * i3 + p01 * i4 + p02 * i5) * 0.5,
      d1y = (p10 * i3 + p11 * i4 + p12 * i5) * 0.5,
      d1z = (p20 * i3 + p21 * i4 + p22 * i5) * 0.5,
      d2x = (p00 * i6 + p01 * i7 + p02 * i8) / 3,
      d2y = (p10 * i6 + p11 * i7 + p12 * i8) / 3,
      d2z = (p20 * i6 + p21 * i7 + p22 * i8) / 3;
    const h0x = (c00 * i0 + c01 * i1 + c02 * i2) * 0.5,
      h0y = (c10 * i0 + c11 * i1 + c12 * i2) * 0.5,
      h0z = (c20 * i0 + c21 * i1 + c22 * i2) * 0.5,
      h1x = (c00 * i3 + c01 * i4 + c02 * i5) * 0.5,
      h1y = (c10 * i3 + c11 * i4 + c12 * i5) * 0.5,
      h1z = (c20 * i3 + c21 * i4 + c22 * i5) * 0.5,
      h2x = (c00 * i6 + c01 * i7 + c02 * i8) / 3,
      h2y = (c10 * i6 + c11 * i7 + c12 * i8) / 3,
      h2z = (c20 * i6 + c21 * i7 + c22 * i8) / 3;
    const dax = d2x - d0x - d1x,
      day = d2y - d0y - d1y,
      daz = d2z - d0z - d1z,
      ddx = -d2x - d0x - d1x,
      ddy = -d2y - d0y - d1y,
      ddz = -d2z - d0z - d1z,
      dbx = d2x + d0x,
      dby = d2y + d0y,
      dbz = d2z + d0z,
      dfx = d0x - d2x,
      dfy = d0y - d2y,
      dfz = d0z - d2z,
      dcx = d2x + d1x,
      dcy = d2y + d1y,
      dcz = d2z + d1z,
      dgx = d1x - d2x,
      dgy = d1y - d2y,
      dgz = d1z - d2z;
    const hax = h2x - h0x - h1x,
      hay = h2y - h0y - h1y,
      haz = h2z - h0z - h1z,
      hdx = -h2x - h0x - h1x,
      hdy = -h2y - h0y - h1y,
      hdz = -h2z - h0z - h1z,
      hbx = h2x + h0x,
      hby = h2y + h0y,
      hbz = h2z + h0z,
      hfx = h0x - h2x,
      hfy = h0y - h2y,
      hfz = h0z - h2z,
      hcx = h2x + h1x,
      hcy = h2y + h1y,
      hcz = h2z + h1z,
      hgx = h1x - h2x,
      hgy = h1y - h2y,
      hgz = h1z - h2z;
    const kdd =
      wa * (dax * dax + day * day + daz * daz) +
      wb * (dbx * dbx + dby * dby + dbz * dbz) +
      wc * (dcx * dcx + dcy * dcy + dcz * dcz) +
      wd * (ddx * ddx + ddy * ddy + ddz * ddz) +
      wf * (dfx * dfx + dfy * dfy + dfz * dfz) +
      wg * (dgx * dgx + dgy * dgy + dgz * dgz) +
      shear[e] * step;
    const khh =
      wa * (hax * hax + hay * hay + haz * haz) +
      wb * (hbx * hbx + hby * hby + hbz * hbz) +
      wc * (hcx * hcx + hcy * hcy + hcz * hcz) +
      wd * (hdx * hdx + hdy * hdy + hdz * hdz) +
      wf * (hfx * hfx + hfy * hfy + hfz * hfz) +
      wg * (hgx * hgx + hgy * hgy + hgz * hgz) +
      bulk[e] * step;
    const kdh =
      wa * (dax * hax + day * hay + daz * haz) +
      wb * (dbx * hbx + dby * hby + dbz * hbz) +
      wc * (dcx * hcx + dcy * hcy + dcz * hcz) +
      wd * (ddx * hdx + ddy * hdy + ddz * hdz) +
      wf * (dfx * hfx + dfy * hfy + dfz * hfz) +
      wg * (dgx * hgx + dgy * hgy + dgz * hgz);
    const det = kdd * khh - kdh * kdh;
    if (!(det > 0)) continue;
    const ld = (kdh * ch - khh * cd) / det,
      lh = (kdh * cd - kdd * ch) / det;
    x[A] += wa * (ld * dax + lh * hax);
    x[A + 1] += wa * (ld * day + lh * hay);
    x[A + 2] += wa * (ld * daz + lh * haz);
    x[B] += wb * (ld * dbx + lh * hbx);
    x[B + 1] += wb * (ld * dby + lh * hby);
    x[B + 2] += wb * (ld * dbz + lh * hbz);
    x[C] += wc * (ld * dcx + lh * hcx);
    x[C + 1] += wc * (ld * dcy + lh * hcy);
    x[C + 2] += wc * (ld * dcz + lh * hcz);
    if (wd) {
      x[D] += wd * (ld * ddx + lh * hdx);
      x[D + 1] += wd * (ld * ddy + lh * hdy);
      x[D + 2] += wd * (ld * ddz + lh * hdz);
    }
    if (wf) {
      x[E] += wf * (ld * dfx + lh * hfx);
      x[E + 1] += wf * (ld * dfy + lh * hfy);
      x[E + 2] += wf * (ld * dfz + lh * hfz);
    }
    if (wg) {
      x[G] += wg * (ld * dgx + lh * hgx);
      x[G + 1] += wg * (ld * dgy + lh * hgy);
      x[G + 2] += wg * (ld * dgz + lh * hgz);
    }
  }
}

// Skin hardly resists small strain, then stiffens sharply. This holds form
// under impact without making the tissue below it rigid.
function solveSkin({ edges, skinRest, x, w }: Flesh, h: number) {
  const taut = 1 / (2600 * h * h),
    slack = 1 / (90 * h * h);
  for (let i = 0; i < skinRest.length; i++) {
    const a = edges[2 * i],
      b = edges[2 * i + 1],
      sum = w[a] + w[b];
    if (!sum) continue;
    const A = 3 * a,
      B = 3 * b;
    const dx = x[A] - x[B],
      dy = x[A + 1] - x[B + 1],
      dz = x[A + 2] - x[B + 2];
    const length = Math.sqrt(dx * dx + dy * dy + dz * dz) || 1e-9,
      stretch = length - skinRest[i];
    const s = -stretch / ((sum + (stretch > 0.05 * skinRest[i] ? taut : slack)) * length);
    x[A] += w[a] * s * dx;
    x[A + 1] += w[a] * s * dy;
    x[A + 2] += w[a] * s * dz;
    x[B] -= w[b] * s * dx;
    x[B + 1] -= w[b] * s * dy;
    x[B + 2] -= w[b] * s * dz;
  }
}

export type Collide = (body: Flesh, h: number) => void;

// Advance one rendered frame. Bone-attached points travel evenly between
// their previous and current places while the tissue integrates.
export function stepFlesh(
  body: Flesh,
  skin: Skin,
  dt: number,
  substeps: number,
  collide?: Collide,
) {
  const { n, x, last, v, w, from, to, up, damping, travel, owner, rest } = body;
  const h = dt / substeps,
    core = 9 * n;
  from.set(to);
  skinPoints(skin, rest, owner, to, up);
  const free = 2 * n,
    keep = new Float64Array(free);
  for (let i = 0; i < free; i++) keep[i] = Math.exp(-damping[i] * h);
  const pull = GRAVITY * h * h,
    speed = 1 / h,
    rate = 1 / dt;
  for (let s = 1; s <= substeps; s++) {
    const t = s / substeps;
    for (let p = 3 * free; p < core; p++) x[p] = from[p] + (to[p] - from[p]) * t;
    for (let i = 0, p = 0; i < free; i++, p += 3) {
      last[p] = x[p];
      last[p + 1] = x[p + 1];
      last[p + 2] = x[p + 2];
      if (w[i]) {
        // The sculpt already rests under standing gravity. Only its change
        // relative to the turning bone loads the tissue.
        x[p] += h * v[p] + pull * up[p];
        x[p + 1] += h * v[p + 1] + pull * (up[p + 1] - 1);
        x[p + 2] += h * v[p + 2] + pull * up[p + 2];
      } else for (let k = p; k < p + 3; k++) x[k] = from[k] + (to[k] - from[k]) * t;
    }
    solveVolume(body, h);
    solveSkin(body, h);
    collide?.(body, h);
    for (let i = 0, p = 0; i < free; i++, p += 3) {
      if (!w[i]) continue;
      const mx = to[p] - from[p],
        my = to[p + 1] - from[p + 1],
        mz = to[p + 2] - from[p + 2];
      const hx = from[p] + mx * t,
        hy = from[p + 1] + my * t,
        hz = from[p + 2] + mz * t;
      const dx = x[p] - hx,
        dy = x[p + 1] - hy,
        dz = x[p + 2] - hz,
        square = dx * dx + dy * dy + dz * dz;
      if (square > travel[i] * travel[i]) {
        const scale = travel[i] / Math.sqrt(square);
        x[p] = hx + dx * scale;
        x[p + 1] = hy + dy * scale;
        x[p + 2] = hz + dz * scale;
      }
      // Damp motion relative to the bone, never the motion of the body.
      const k = keep[i];
      v[p] = mx * rate + ((x[p] - last[p]) * speed - mx * rate) * k;
      v[p + 1] = my * rate + ((x[p + 1] - last[p + 1]) * speed - my * rate) * k;
      v[p + 2] = mz * rate + ((x[p + 2] - last[p + 2]) * speed - mz * rate) * k;
    }
  }
}

// Start from the skinned shape with no stored motion.
export function settleFlesh(body: Flesh, skin: Skin) {
  skinPoints(skin, body.rest, body.owner, body.to, body.up);
  body.from.set(body.to);
  body.x.set(body.to);
  body.v.fill(0);
}
