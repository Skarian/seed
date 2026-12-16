// Reference art direction. Height and composition are estimates, not scan data.
// The final four women and two men are reserved for evaluation.
export const lineup = (
  [
    ['Linh', 155, 0.34, -0.28],
    ['Imani', 188, 0.45, -0.42],
    ['Sol', 167, 0.07, 0.16],
    ['Freya', 162, 0.54, 0.49],
    ['Pearl', 172, -0.32, 0.84],
    ['Dara', 165, 1, -0.65],
    ['Ruby', 178, 0.01, -0.35],
    ['Mira', 161, -0.27, 0.39],
    ['Tala', 180, 0.65, 0.29],
    ['Vega', 169, 0.19, 0.06],
    ['Pia', 166, 0.74, -0.24],
    ['Helen', 174, -0.12, 0.29],
    ['Zuri', 182, 0.42, -0.06],
    ['Elsa', 158, 0.76, -0.37],
    ['Atlas', 194, 1, -0.63],
    ['Rico', 168, 0.83, 0.13],
    ['Hugo', 183, -0.14, 0.67],
    ['Samir', 179, 0.99, -0.56],
    ['Luis', 173, -0.33, 0.94],
    ['Manu', 190, 0.68, 0.65],
  ] as const
).map(([name, height, muscle, fat], i) => ({
  id: i < 14 ? 'F' + (i + 11) : 'M' + (i - 3),
  name,
  height,
  muscle,
  fat,
  evaluation: (i >= 10 && i < 14) || i >= 18,
}));
