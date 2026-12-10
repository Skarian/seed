import type { StudioPaths } from '../core/storage.js';
import { credential } from '../core/credential-store.js';
export function chatCredential(paths: StudioPaths, env: NodeJS.ProcessEnv = process.env) {
  return credential(paths, 'openrouterApiKey', env);
}
