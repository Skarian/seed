import path from 'node:path';
import { Type, type Static, type TSchema } from 'typebox';
import { packageRoot } from './runtime.js';
import { readJson } from './storage.js';

const text = Type.String(),
  number = Type.Number();
const HardwareProfile = Type.Object({
  id: text,
  label: text,
  gpu: text,
  vram_gb: number,
  ram_gb: number,
  manifest: text,
  models: Type.Object({ video: text, text_encoder: text, video_vae: text, audio_vae: text }),
  attention: Type.Object({
    tau: number,
    start_percent: number,
    end_percent: number,
    dense_blocks: text,
    min_tokens: number,
    extra_tokens: number,
    sink_conditioning: text,
  }),
});
export type HardwareProfile = Static<typeof HardwareProfile>;
const EngineSpec = Type.Object({
  revision: text,
  packages: Type.Record(Type.String(), text),
  flags: Type.Array(text),
});
export type EngineSpec = Static<typeof EngineSpec>;

function worker<T extends TSchema>(name: string, schema: T) {
  const value = readJson(path.join(packageRoot, 'worker', name), `Cannot read ${name}.`, schema);
  if (value === undefined) throw Error(`Missing ${name}.`);
  return value;
}
export const engineSpec = () => worker('engine.json', EngineSpec);
export const hardwareProfiles = () => worker('hardware.json', Type.Array(HardwareProfile));
/** The profile for a detected GPU name. Undefined means this GPU has no video profile. */
export const hardwareProfile = (gpu: string) =>
  hardwareProfiles().find((profile) => new RegExp(profile.gpu, 'i').test(gpu));
