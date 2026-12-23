import { WorkerHttpError, TransferIntegrityError } from '../server/worker/transfer.js';
import { poolError } from '../server/worker/errors.js';
import { sanitize, boundedText } from '../server/core/diagnostics.js';
import { it, expect, vi, afterEach } from 'vitest';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import {
  readdirSync,
  existsSync,
  mkdtempSync,
  mkdirSync,
  rmSync,
  writeFileSync,
  readFileSync,
} from 'node:fs';
import path from 'node:path';
import { createServer } from 'node:net';
import { readRunning, webServerEnvironment } from '../server/app/lifecycle.js';
import { resolvePaths } from '../server/core/storage.js';
import { credentialDefinitions } from '../shared/credentials.js';
import {
  credential,
  saveCredential,
  credentialStatus,
  storedCredentials,
} from '../server/core/credential-store.js';
import { tempStudio } from './fake-pool.js';
const exec = promisify(execFile);
it('retains only technical error metadata across diagnostic boundaries', () => {
  const marker = 'privateException7462';
  expect(sanitize(new WorkerHttpError(409, 'queue_busy'))).toMatchObject({
    name: 'WorkerHttpError',
    status: 409,
    code: 'queue_busy',
  });
  expect(sanitize(poolError('rate_limited', marker, true))).toMatchObject({
    name: 'PoolError',
    code: 'rate_limited',
  });
  expect(sanitize(new TransferIntegrityError(marker)).name).toBe('TransferIntegrityError');
  const detail = sanitize(Object.assign(Error(marker), { code: 'EADDRINUSE' }));
  expect(detail.code).toBe('EADDRINUSE');
  expect(JSON.stringify(detail)).not.toContain(marker);
});
it('marks server guidance as Seed-authored before it reaches a route', () => {
  const files = readdirSync('server', { recursive: true, encoding: 'utf8' }).filter((file) =>
    file.endsWith('.ts'),
  );
  expect(
    files.filter((file) =>
      /\bError\s*\(\s*['"\x60]/.test(readFileSync(path.join('server', file), 'utf8')),
    ),
  ).toEqual([]);
});

it('CLI setup, concurrent start, authenticated stop, restart and data preservation', async () => {
  mkdirSync('.local/tests', { recursive: true });
  const root = mkdtempSync(path.resolve('.local/tests/cli-'));
  const probe = createServer();
  await new Promise<void>((resolve) => probe.listen(0, '127.0.0.1', resolve));
  const address = probe.address();
  const port = typeof address === 'object' && address ? address.port : 0;
  await new Promise<void>((resolve) => probe.close(() => resolve()));
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    STUDIO_DEV_ROOT: root,
    APPDATA: path.join(root, 'fake Windows profile'),
  };
  delete env.STUDIO_PORT;
  delete env.SEED_MANAGED;
  const run = (...args: string[]) =>
    exec(process.execPath, ['dist/server/cli.js', ...args], { env, timeout: 15000 });
  try {
    await run('setup', '--port', String(port));
    const original = path.join(root, 'data/media/originals/keep.txt');
    writeFileSync(original, 'unique media');
    const starts = await Promise.all([run('start'), run('start')]);
    expect(starts[0].stdout).toContain(`http://127.0.0.1:${port}`);
    const paths = resolvePaths(root),
      before = readRunning(paths);
    await run('start');
    expect(readRunning(paths)?.pid).toBe(before?.pid);
    expect((await fetch(`http://127.0.0.1:${before?.port}/stop`, { method: 'POST' })).status).toBe(
      403,
    );
    expect((await run('status')).stdout).toContain('Running:');
    await run('service', 'stop');
    await run('stop');
    expect((await run('status')).stdout).toContain('stopped');
    const settingsFile = path.join(root, 'config/settings.json');
    const remoteSettings = Object.assign(
      {},
      JSON.parse(readFileSync(settingsFile, 'utf8')) as unknown,
      { publicOrigin: 'https://seed.example.com' },
    );
    writeFileSync(settingsFile, JSON.stringify(remoteSettings));
    await run('setup');
    expect(JSON.parse(readFileSync(settingsFile, 'utf8'))).toEqual(remoteSettings);
    await run('start');
    expect(readFileSync(original, 'utf8')).toBe('unique media');
    await run('stop');
    expect(readFileSync(original, 'utf8')).toBe('unique media');
    await run('service', 'stop');
    writeFileSync(path.join(root, 'config/running.json'), 'privateControl7462');
    expect((await run('status')).stdout).toContain('seed is stopped.');
    await expect(run('service', 'stop')).rejects.toThrow(
      /SeedError Seed's control state running\.json is damaged\.\r?\n    at server\/core\/storage\.js:\d+:\d+/,
    );
  } finally {
    await run('stop');
  }
}, 45000);
const roots: string[] = [];
afterEach(() => {
  vi.unstubAllEnvs();
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});
function fixture() {
  const { root, paths } = tempStudio('credentials-');
  roots.push(root);
  return { root, paths, file: path.join(paths.config, 'credentials.json') };
}
it('setup needs no key or local dotenv and preserves saved unrelated data', () => {
  const f = fixture();
  writeFileSync(path.join(f.root, '.env'), 'FAL_KEY=must-not-import');
  vi.stubEnv('FAL_KEY', 'ignored');
  expect(storedCredentials(f.paths)).toEqual({});
  expect(existsSync(f.file)).toBe(false);
  writeFileSync(f.file, JSON.stringify({ openrouterApiKey: 'existing', falKey: 'legacy' }));
  storedCredentials(f.paths);
  expect(JSON.parse(readFileSync(f.file, 'utf8'))).toEqual({
    openrouterApiKey: 'existing',
    falKey: 'legacy',
  });
});
it('canonical saved values and explicit removal override environment', () => {
  const f = fixture();
  writeFileSync(f.file, JSON.stringify({ civitaiKey: 'saved', vastApiKey: 'saved' }));
  expect(credential(f.paths, 'civitaiKey', {})).toBe('saved');
  expect(storedCredentials(f.paths).civitaiKey).toBe('saved');
  saveCredential(f.paths, 'civitaiKey', null);
  expect(credential(f.paths, 'civitaiKey', { CIVITAI_API_KEY: 'env' })).toBe('');
  expect(credential(f.paths, 'vastApiKey', { VAST_API_KEY: 'env' })).toBe('saved');
  expect(credential(f.paths, 'runpodApiKey', { RUNPOD_API_KEY: 'env' })).toBe('env');
  expect(credentialStatus(f.paths, {})).not.toHaveProperty('falKey');
});
it('keeps resolver secrets private and rejects unknown or malformed writes', () => {
  const f = fixture();
  for (const { id } of credentialDefinitions) saveCredential(f.paths, id, null);
  saveCredential(f.paths, 'runpodApiKey', 'fixture-private');
  expect(JSON.stringify(credentialStatus(f.paths, {}))).not.toContain('fixture-private');
  // An untyped call, as from parsed input, reaches the runtime check.
  expect(() => void Reflect.apply(saveCredential, undefined, [f.paths, 'billingKey', 'x'])).toThrow(
    'Unknown',
  );
  expect(() => saveCredential(f.paths, 'vastApiKey', 'space key')).toThrow('whitespace');
});
it('keeps supported environment fallbacks available to the detached server only', () => {
  expect(
    webServerEnvironment({
      RUNPOD_API_KEY: 'r',
      VAST_API_KEY: 'v',
      HF_TOKEN: 'h',
      CIVITAI_API_KEY: 'c',
      CIVITAI_API_TOKEN: 'drop',
      OPENROUTER_API_KEY: 'o',
      OTHER_SECRET: 'drop',
      PATH: 'keep',
    }),
  ).toEqual({
    RUNPOD_API_KEY: 'r',
    VAST_API_KEY: 'v',
    HF_TOKEN: 'h',
    CIVITAI_API_KEY: 'c',
    OPENROUTER_API_KEY: 'o',
    PATH: 'keep',
  });
});
it('reports an occupied port before a managed server exits', async () => {
  const f = fixture();
  const occupied = createServer();
  await new Promise<void>((resolve) => occupied.listen(0, '127.0.0.1', resolve));
  const address = occupied.address();
  const port = typeof address === 'object' && address ? address.port : 0;
  const env = {
    ...process.env,
    STUDIO_DEV_ROOT: f.root,
    STUDIO_PORT: String(port),
    SEED_MANAGED: '1',
    APPDATA: path.join(f.root, 'profile'),
  };
  try {
    await expect(
      exec(process.execPath, ['dist/server/main.js'], { env, timeout: 30000 }),
    ).rejects.toThrow(`Port ${port} is already in use.`);
  } finally {
    await new Promise<void>((resolve) => occupied.close(() => resolve()));
  }
}, 45000);

it('bounds response streams before decoding and rejects oversized error bodies', async () => {
  await expect(boundedText(new Response('x'.repeat(1025)), 1024)).rejects.toThrow('limit');
  expect(sanitize({ error: { password: 'hidden', message: 'useful' } })).toEqual({
    error: { password: '[REDACTED]', message: 'useful' },
  });
});
