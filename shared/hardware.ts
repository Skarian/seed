import engineFile from '../worker/engine.json' with { type: 'json' };
import profileFile from '../worker/hardware.json' with { type: 'json' };

type Frozen<T> = { readonly [K in keyof T]: Frozen<T[K]> };
/** Freezes `value` and everything in it. The shipped files are shared, so no caller may change them. */
function frozen<T extends object>(value: T): Frozen<T> {
  for (const item of Object.values(value))
    if (typeof item === 'object' && item !== null) frozen(item);
  return Object.freeze(value);
}
const engine = frozen(engineFile),
  profiles = frozen(profileFile);
/** A GPU's model files and attention tuning, from `worker/hardware.json`. */
export type HardwareProfile = (typeof profiles)[number];
/** The pinned engine software, from `worker/engine.json`. */
export const engineSpec = () => engine;
/** The profile for a detected GPU name. Undefined means this GPU has no video profile. */
export const hardwareProfile = (gpu: string): HardwareProfile | undefined =>
  profiles.find((profile) => new RegExp(profile.gpu, 'i').test(gpu));
