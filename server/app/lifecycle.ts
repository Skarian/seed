import { createServer } from 'node:http';
import { randomBytes } from 'node:crypto';
import { readFileSync, writeFileSync, renameSync, unlinkSync } from 'node:fs';
import path from 'node:path';
import { Type, type Static } from 'typebox';
import { Value } from 'typebox/value';
import type { StudioPaths } from '../core/storage.js';
import { credentialFields } from '../core/credential-store.js';

const integer = Type.Integer(),
  text = Type.String();
const Running = Type.Object({ port: integer, token: text, url: text, pid: integer });
type Running = Static<typeof Running>;
const stateFile = (paths: StudioPaths) => path.join(paths.config, 'running.json');
export function readRunning(paths: StudioPaths): Running | null {
  try {
    const state: unknown = JSON.parse(readFileSync(stateFile(paths), 'utf8'));
    return Value.Check(Running, state) ? state : null;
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
    const token = typeof result === 'object' && result && 'token' in result && result.token;
    return token === state.token ? state : null;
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
    if (request.url === '/stop')
      setImmediate(() => {
        void stop();
      });
  });
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  const address = server.address();
  if (typeof address !== 'object' || !address) throw Error('The control server has no port.');
  const port = address.port;
  const state: Running = { token, port, url, pid: process.pid };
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
