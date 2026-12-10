import { renameSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { Type, type Static } from 'typebox';
import { maybe } from '../../shared/contracts/common.js';
import { readJson, type StudioPaths } from './storage.js';

const Settings = Type.Object({
  host: Type.String(),
  port: Type.Number(),
  publicOrigin: maybe.string,
});
export type Settings = Static<typeof Settings>;
/** settings.json may be edited by hand; older releases read its port with Number(), as here. */
const SavedSettings = Type.Partial(
  Type.Object({ ...Settings.properties, port: Type.Union([Type.Number(), Type.String()]) }),
);
const file = (paths: StudioPaths) => path.join(paths.config, 'settings.json');
export function settings(paths: StudioPaths): Settings {
  const message = 'Cannot read seed settings; repair settings.json before continuing.';
  const saved = readJson(file(paths), message, SavedSettings);
  return { host: '127.0.0.1', ...saved, port: Number(saved?.port ?? 4310) };
}
export function saveSettings(paths: StudioPaths, value: Settings) {
  writeFileSync(`${file(paths)}.tmp`, JSON.stringify(value, null, 2));
  renameSync(`${file(paths)}.tmp`, file(paths));
}
