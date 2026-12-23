#!/usr/bin/env node
import { SeedError } from '../shared/client-failure.js';
import { errorMessage } from './core/http.js';
import { spawn } from 'node:child_process';
import { openSync, closeSync, statSync, renameSync, rmSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';
import { parseJson, prepareStorage, resolvePaths } from './core/storage.js';
import { settings, saveSettings } from './core/settings.js';
import { Type } from 'typebox';
import { storedCredentials } from './core/credential-store.js';
import { control, readRunning, savedRunning, webServerEnvironment } from './app/lifecycle.js';
import { initializeChatPrompts } from './chat/prompts.js';

const paths = resolvePaths(process.env.STUDIO_DEV_ROOT);
const [command = 'help', ...args] = process.argv.slice(2);
const quiet = args.includes('--quiet');
const say = (value: string) => {
  if (!quiet) console.log(value);
};
const json = (value: unknown) => say(JSON.stringify(value, null, 2));
const valued = ['--host', '--port', '--since', '--until', '--worker', '--provider', '--class'];
const value = (flag: string) => (args.includes(flag) ? args[args.indexOf(flag) + 1] : undefined);

async function diagnostics() {
  const { default: Database } = await import('better-sqlite3');
  const { Diagnostics } = await import('./core/diagnostics.js');
  const db = new Database(path.join(paths.data, 'studio.sqlite'), {
    readonly: true,
    fileMustExist: true,
  });
  try {
    const date = (flag: string) => {
      const v = value(flag);
      if (!v) return undefined;
      const n = Date.parse(v);
      if (!Number.isFinite(n)) throw new SeedError('Use an ISO date for ' + flag);
      return new Date(n).toISOString();
    };
    const d = new Diagnostics(db, paths),
      worker = value('--worker');
    json(
      worker
        ? d.details(worker)
        : d.history({
            from: date('--since'),
            to: date('--until'),
            provider: value('--provider'),
            worker_class: value('--class'),
          }),
    );
  } finally {
    db.close();
  }
}

async function start() {
  let running = await control(paths, 'status');
  if (running) return running;
  const log = path.join(paths.log, 'server.log');
  if ((statSync(log, { throwIfNoEntry: false })?.size ?? 0) > 5 * 1024 * 1024) {
    rmSync(`${log}.1`, { force: true });
    renameSync(log, `${log}.1`);
  }
  const fd = openSync(log, 'a');
  const child = spawn(process.execPath, [fileURLToPath(new URL('./main.js', import.meta.url))], {
    detached: true,
    windowsHide: true,
    stdio: ['ignore', fd, fd],
    env: { ...webServerEnvironment(process.env), SEED_MANAGED: '1' },
  });
  closeSync(fd);
  await new Promise<void>((resolve, reject) => {
    child.once('spawn', resolve);
    child.once('error', reject);
  });
  child.unref();
  // Fresh Windows installs can take longer while native dependencies load.
  for (let i = 0; i < 300 && !running; i++) {
    await delay(100);
    running = await control(paths, 'status');
  }
  if (!running) throw new SeedError('seed did not start. Check the address and server log.');
  return running;
}

async function setup() {
  const current = settings(paths),
    chatOnly = args.includes('--chat-only');
  if (!chatOnly && (await control(paths, 'status')))
    throw new SeedError('Stop seed before changing setup: seed stop.');
  say('Prompts: ' + initializeChatPrompts(paths));
  if (chatOnly) return;
  current.host = value('--host') ?? current.host;
  current.port = Number(value('--port') ?? current.port);
  const { validateAddress } = await import('./app/address.js');
  validateAddress(current.host, current.port);
  storedCredentials(paths); // Setup is keyless; this only checks that saved keys are readable.
  saveSettings(paths, current);
  say('Data: ' + paths.data + '\nRun seed start, then add your keys in Admin → Credentials.');
}

const commands: Record<string, () => unknown> = {
  help: () =>
    say(
      'seed setup [--host LOCAL_IP] [--port 4310]\nseed start\nseed status\nseed stop\nseed loras list\nseed diagnostics [--since ISO_DATE] [--until ISO_DATE] [--provider vast|runpod] [--class image|video]\nseed diagnostics --worker WORKER_ID\nManage credentials, LoRAs, and workers in the application.',
    ),
  diagnostics,
  async loras() {
    const { Loras } = await import('./loras/loras.js');
    if (args[0] && args[0] !== 'list') throw new SeedError('Add and map LoRAs in Admin → LoRAs.');
    json(new Loras(paths).list());
  },
  setup,
  async status() {
    const running = await control(paths, 'status');
    say(running ? `Running: ${running.url}` : 'seed is stopped.');
  },
  async stop() {
    const running = await control(paths, 'stop');
    if (running) {
      for (let i = 0; i < 50 && (await control(paths, 'status')); i++) await delay(100);
      if (await control(paths, 'status'))
        throw new SeedError('seed has not finished stopping. Check its logs.');
    }
    say(running ? 'seed stopped.' : 'seed is already stopped.');
  },
  async start() {
    say(`seed: ${(await start()).url}`);
  },
  /** Foreground entry points for the Windows service; see scripts/windows-service.mjs. */
  async service() {
    if (!process.env.STUDIO_DEV_ROOT)
      throw new SeedError('The service requires an explicit STUDIO_DEV_ROOT.');
    if (args[0] === 'run') {
      process.env.SEED_MANAGED = '1';
      await import('./main.js');
      return;
    }
    if (args[0] !== 'stop') throw new SeedError('Use seed service run or seed service stop.');
    // A damaged control state fails the stop: Seed may still be running.
    const before = savedRunning(paths);
    if (!before) return;
    if (!(await control(paths, 'stop')))
      throw new SeedError('Seed did not acknowledge graceful shutdown.');
    const deadline = Date.now() + 150_000;
    while (readRunning(paths)?.token === before.token) {
      if (Date.now() >= deadline)
        throw new SeedError('Seed is still stopping; inspect the service logs.');
      await delay(250);
    }
  },
};
const Manifest = Type.Object({ name: Type.String(), version: Type.String() });

async function run() {
  if (Number(process.versions.node.split('.')[0]) < 24)
    throw new SeedError('seed requires Node 24 or newer. Install it from nodejs.org.');
  if (command === 'version') {
    const manifest = parseJson(
      readFileSync(new URL('../../package.json', import.meta.url), 'utf8'),
      Manifest,
      'The seed package manifest is unreadable.',
    );
    return json({
      package: manifest.name,
      version: manifest.version,
      node: process.version,
      generation_provider: 'worker-pool',
    });
  }
  if (!Object.hasOwn(commands, command)) throw new SeedError('Unknown command. Use seed help.');
  const known = ['--quiet', '--chat-only', ...valued.slice(0, command === 'diagnostics' ? 7 : 2)];
  if (command !== 'loras' && command !== 'service')
    for (let i = 0; i < args.length; i++) {
      const arg = args[i] ?? '';
      if (!known.includes(arg)) throw new SeedError('Unknown option. Use seed help.');
      if (valued.includes(arg) && (!args[++i] || args[i]?.startsWith('--')))
        throw new SeedError('Missing option value.');
    }
  if (command !== 'help') prepareStorage(paths);
  if (command === 'setup' || command === 'start') {
    const { verifyMediaTools } = await import('./library/media.js');
    await verifyMediaTools();
  }
  await commands[command]?.();
}

try {
  await run();
} catch (error) {
  console.error(errorMessage(error, 'seed could not complete the command.'));
  process.exitCode = 1;
}
