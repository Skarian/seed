import { writeFileSync, renameSync } from 'node:fs';
import path from 'node:path';
import { readJson, type StudioPaths } from './storage.js';
export type Settings = { host: string; port: number; publicOrigin?: string | null };
export function settings(paths: StudioPaths): Settings {
  const saved = readJson(
    path.join(paths.config, 'settings.json'),
    'Cannot read seed settings; repair settings.json before continuing.',
  );
  return { host: '127.0.0.1', port: 4310, ...(saved as Partial<Settings>) };
}
export function saveSettings(paths: StudioPaths, value: Settings) {
  const file = path.join(paths.config, 'settings.json');
  writeFileSync(`${file}.tmp`, JSON.stringify(value, null, 2));
  renameSync(`${file}.tmp`, file);
}
