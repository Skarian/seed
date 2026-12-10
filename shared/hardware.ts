import engine from '../worker/engine.json' with { type: 'json' };
import profiles from '../worker/hardware.json' with { type: 'json' };

/** A GPU's model files and attention tuning, from `worker/hardware.json`. */
export type HardwareProfile = (typeof profiles)[number];
/** The pinned engine software, from `worker/engine.json`. */
export const engineSpec = () => engine;
/** The profile for a detected GPU name. Undefined means this GPU has no video profile. */
export const hardwareProfile = (gpu: string): HardwareProfile | undefined =>
  profiles.find((profile) => new RegExp(profile.gpu, 'i').test(gpu));
