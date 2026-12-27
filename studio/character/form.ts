import { MathUtils } from 'three';
import type { Shape } from '../types.ts';

// Body shape learned from the reference sheets. A few global fields follow
// the ordinary sliders, and each region adds dials for what those miss.
// Coarse offsets move the resting skin. Relief is applied to the finished,
// subdivided surface, so correctives cannot smooth the muscles away.
export type FormMeta = {
  keys: string[];
  center: number[];
  spread: number[];
  project: number[][];
  range: number[][];
  dials: string[];
  skin: number[];
  relief: number[];
};
type Field = { index: Uint32Array; value: Float32Array };

function expand(data: Int16Array, slots: Uint32Array, scales: number[], axes: number) {
  const half = data.length / scales.length;
  return scales.map((scale, f): Field => {
    const index: number[] = [],
      value: number[] = [];
    for (const [i, slot] of slots.entries())
      for (let k = 0; k < axes; k++) {
        const v = data[f * half + (slot >> 1) * axes + k];
        if (!v) continue;
        index.push(i * axes + k);
        value.push((slot & 1 && axes === 3 && !k ? -v : v) * scale);
      }
    return { index: Uint32Array.from(index), value: Float32Array.from(value) };
  });
}
export function unpackForm(
  meta: FormMeta,
  arrays: Record<'skin' | 'relief', { data: Int16Array; slots: Uint32Array }>,
) {
  return {
    ...meta,
    skin: expand(arrays.skin.data, arrays.skin.slots, meta.skin, 3),
    relief: expand(arrays.relief.data, arrays.relief.slots, meta.relief, 1),
    points: arrays.relief.slots.length,
  };
}
export type Form = ReturnType<typeof unpackForm>;

// The mean, the slider response and then the regional dials. Stay close to
// the bodies the response was learned from when sliders leave their range.
function formWeights(form: Form, s: Shape) {
  const z = form.keys.map((k, i) => (s[k] - form.center[i]) / form.spread[i]);
  const response = form.project.map((row, j) => {
    const [lo, hi] = form.range[j];
    return Math.min(
      hi,
      Math.max(
        lo,
        row.reduce((sum, w, i) => sum + w * z[i], 0),
      ),
    );
  });
  return [1, ...response, ...form.dials.map((k) => s[k])];
}
function blend(out: Float32Array | Float64Array, fields: Field[], weights: number[]) {
  for (const [f, { index, value }] of fields.entries()) {
    const w = weights[f];
    if (w) for (let i = 0; i < index.length; i++) out[index[i]] += value[i] * w;
  }
}
export function shapeSkin(form: Form, vertices: Float64Array, s: Shape) {
  const weights = formWeights(form, s);
  blend(
    vertices,
    form.skin,
    weights.map((w) => (w * s.height) / 170),
  );
}
// The editor changes Shape in place, so compare the weights themselves.
export function reliefHeights(form: Form) {
  const heights = new Float32Array(form.points);
  let previous: number[] = [];
  return (s: Shape) => {
    const weights = formWeights(form, s).map((w) => (w * s.height) / 170);
    if (weights.some((w, i) => w !== previous[i])) {
      previous = weights;
      blend(heights.fill(0), form.relief, weights);
    }
    return heights;
  };
}

// The rig models a small raised nipple that no slider removes. Relax that
// patch into the chest around it. The learned skin restores the fullness.
export function fairAreola(chart: Float32Array, pairs: number[]) {
  const rings = new Map<number, number[]>();
  const weight = (i: number) =>
    chart[i + 2] < 0.03
      ? 0
      : 1 -
        MathUtils.smoothstep(
          Math.hypot(Math.abs(chart[i]) - 0.111, chart[i + 1] - 0.352),
          0.022,
          0.036,
        );
  for (let j = 0; j < pairs.length; j += 3)
    for (const [a, b] of [
      [pairs[j], pairs[j + 1]],
      [pairs[j + 1], pairs[j]],
    ])
      if (weight(a)) rings.set(a, [...(rings.get(a) ?? []), b]);
  const points = [...rings].map(([i, ring]) => ({ i, ring, pull: 0.9 * weight(i) }));
  return (v: Float64Array, passes: number) => {
    for (let pass = 0; pass < passes; pass++)
      for (const { i, ring, pull } of points)
        for (let k = i; k < i + 3; k++) {
          let sum = 0;
          for (const j of ring) sum += v[j + k - i];
          v[k] += pull * (sum / ring.length - v[k]);
        }
  };
}
