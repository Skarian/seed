import { writeFileSync, renameSync } from 'node:fs';
import path from 'node:path';
import { Type, type Static } from 'typebox';
import { readJson, type StudioPaths } from './storage.js';
const Settings = Type.Object({
  host: Type.String(),
  port: Type.Number(),
  publicOrigin: Type.Optional(Type.Union([Type.String(), Type.Null()])),
});
export type Settings = Static<typeof Settings>;
export function settings(paths: StudioPaths): Settings {
  const saved = readJson(
    path.join(paths.config, 'settings.json'),
    'Cannot read seed settings; repair settings.json before continuing.',
    Type.Partial(Settings),
  );
  return { host: '127.0.0.1', port: 4310, ...saved };
}
export function saveSettings(paths: StudioPaths, value: Settings) {
  const file = path.join(paths.config, 'settings.json');
  writeFileSync(`${file}.tmp`, JSON.stringify(value, null, 2));
  renameSync(`${file}.tmp`, file);
}
