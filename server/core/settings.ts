import { renameSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { Type, type Static } from 'typebox';
import { Nullable } from '../../shared/contracts/common.js';
import { readJson, type StudioPaths } from './storage.js';

const Settings = Type.Object({
  host: Type.String(),
  port: Type.Number(),
  publicOrigin: Type.Optional(Nullable(Type.String())),
});
export type Settings = Static<typeof Settings>;
const SavedSettings = Type.Partial(Settings);
const file = (paths: StudioPaths) => path.join(paths.config, 'settings.json');
export function settings(paths: StudioPaths): Settings {
  const message = 'Cannot read seed settings; repair settings.json before continuing.';
  const saved = readJson(file(paths), message, SavedSettings);
  return { host: '127.0.0.1', port: 4310, ...saved };
}
export function saveSettings(paths: StudioPaths, value: Settings) {
  writeFileSync(`${file(paths)}.tmp`, JSON.stringify(value, null, 2));
  renameSync(`${file(paths)}.tmp`, file(paths));
}
