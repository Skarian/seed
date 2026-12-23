import { errorDetails } from '../core/diagnostics.js';
import { errorMessage } from '../core/http.js';
import { SeedError } from '../../shared/client-failure.js';
import { createServer } from 'node:http';
import { randomBytes } from 'node:crypto';
import { readFileSync, writeFileSync, renameSync, unlinkSync } from 'node:fs';
import path from 'node:path';
import { Type } from 'typebox';
import { errorCode, isRecord, parseJson, type StudioPaths } from '../core/storage.js';
import { credentialFields } from '../core/credential-store.js';

export function startupError(error: unknown, fallback: string) {
  const { name, code, frames } = errorDetails(error);
  return [
    [name, code, errorMessage(error, fallback)].filter(Boolean).join(' '),
    ...(frames ?? []),
  ].join('\n');
}
const integer = Type.Integer(),
  text = Type.String();
const Running = Type.Object({ port: integer, token: text, url: text, pid: integer });
const stateFile = (paths: StudioPaths) => path.join(paths.config, 'running.json');
/** The saved control state, or null when Seed has none. Throws when the file is damaged. */
export function savedRunning(paths: StudioPaths) {
  let saved: string;
  try {
    saved = readFileSync(stateFile(paths), 'utf8');
  } catch (error) {
    if (errorCode(error) === 'ENOENT') return null;
    throw error;
  }
  return parseJson(saved, Running, "Seed's control state running.json is damaged.");
}
/** The saved control state, or null when it is missing or damaged. */
export function readRunning(paths: StudioPaths) {
  try {
    return savedRunning(paths);
  } catch {
    return null;
  }
}
export async function control(paths: StudioPaths, action: 'status' | 'stop') {
  const state = readRunning(paths);
  if (!state) return null;
  try {
    const response = await fetch(`http://127.0.0.1:${state.port}/${action}`, {
      method: 'POST',
      headers: { authorization: `Bearer ${state.token}` },
      signal: AbortSignal.timeout(1500),
    });
    if (!response.ok) return null;
    const result: unknown = await response.json();
    return isRecord(result) && result.token === state.token ? state : null;
  } catch {
    return null;
  }
}
export async function startControl(paths: StudioPaths, url: string, stop: () => Promise<void>) {
  const token = randomBytes(32).toString('hex');
  const server = createServer((request, response) => {
    const trusted =
      request.method === 'POST' &&
      !request.headers.origin &&
      request.headers.authorization === `Bearer ${token}`;
    if (!trusted || (request.url !== '/status' && request.url !== '/stop')) {
      response.writeHead(trusted ? 404 : 403).end();
      return;
    }
    response.setHeader('Content-Type', 'application/json');
    response.end(JSON.stringify({ token }));
    if (request.url === '/stop') setImmediate(() => void stop());
  });
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  const address = server.address();
  if (typeof address !== 'object' || !address)
    throw new SeedError('The control server has no port.');
  const port = address.port;
  const state = { token, port, url, pid: process.pid };
  const file = stateFile(paths);
  writeFileSync(`${file}.${process.pid}`, JSON.stringify(state), { mode: 0o600 });
  renameSync(`${file}.${process.pid}`, file);
  return async () => {
    if (readRunning(paths)?.token === token) unlinkSync(file);
    await new Promise<void>((resolve) => server.close(() => resolve()));
  };
}
/** The environment for the detached server: supported key fallbacks, but no other secrets. */
export function webServerEnvironment(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const allowed = new Set<string>(Object.values(credentialFields));
  return Object.fromEntries(
    Object.entries(env).filter(
      ([name]) => allowed.has(name.toUpperCase()) || !/_(KEY|TOKEN|SECRET|PASSWORD)$/i.test(name),
    ),
  );
}
