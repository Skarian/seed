import type { Shape } from './types.ts';
export function reliefScale(s: Shape) {
  return (
    (s.relief *
      (0.29 + 0.95 * s.muscle) *
      (1 - 0.77 * s.weight * (1 - 0.88 * s.muscle * s.relief)) *
      (1 - 0.55 * s.adipose) *
      s.height) /
    170
  );
}
const bell = (t: number) => Math.exp(-t * t);
const ramp = (t: number) => Math.max(0, Math.min(1, t));
export function kneeRelief(x: number, y: number, z: number) {
  const knee = x - 0.143 + 0.09 * (y + 0.433);
  const shin = ramp((z - 0.019) / 0.052) * bell(knee / 0.036);
  const patella = shin * (0.013 * bell((y + 0.422) / 0.032) - 0.002 * bell((y + 0.461) / 0.019));
  const tibia = shin * 0.003 * bell((y + 0.574) / 0.124) * bell(knee / 0.019);
  const condyle =
    0.0035 *
    bell((Math.abs(knee) - 0.042) / 0.02) *
    bell((y + 0.431) / 0.031) *
    bell((z - 0.04) / 0.049);
  // The medial calf head extends farther down the shin than the lateral head.
  const rear = ramp((0.006 - z) / 0.04);
  const calf = x - 0.15 + 0.096 * (y + 0.54);
  const medial = bell((calf + 0.024) / 0.029) * bell((y + 0.582) / 0.105);
  const lateral = bell((calf - 0.026) / 0.03) * bell((y + 0.552) / 0.092);
  const hollow = bell(calf / 0.034) * bell((y + 0.414) / 0.039);
  return patella + tibia + condyle + rear * (0.009 * medial + 0.006 * lateral - 0.004 * hollow);
}
export function thighRelief(x: number, y: number, z: number) {
  return (
    ramp((z + 0.01) / 0.09) *
    (0.011 * bell((x - 0.119 + 0.044 * (y + 0.29)) / 0.048) * bell((y + 0.235) / 0.122) +
      0.007 * bell((x - 0.17 + 0.085 * (y + 0.28)) / 0.034) * bell((y + 0.251) / 0.108) +
      0.009 * bell((x - 0.089) / 0.032) * bell((y + 0.349) / 0.055) -
      0.004 * bell((x - 0.075 + 0.14 * (y + 0.245)) / 0.02) * bell((y + 0.247) / 0.088))
  );
}
