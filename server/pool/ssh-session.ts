import { SeedError } from '../../shared/client-failure.js';
import { spawn, type ChildProcess } from 'node:child_process';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { Type } from 'typebox';
import { parseJson, type StudioPaths } from '../core/storage.js';
import type { Diagnostics } from '../core/diagnostics.js';
import { type RentalRecord, rental } from '../worker/contracts.js';
import { WorkerConnection } from '../worker/connection.js';

export const running = (child: ChildProcess) =>
  child.exitCode === null && child.signalCode === null;
export type Session = {
  child: ChildProcess;
  connection: WorkerConnection;
  origin: string;
  startedAt: number;
  ready?: boolean;
  error?: string;
};
const Bootstrap = Type.Object({ port: Type.Integer(), pairing_secret: Type.String() });
const PairingCode = Type.Object({
  connection_code: Type.String({ pattern: '^studio1\\.', maxLength: 4096 }),
});
export const directory = (paths: StudioPaths, id: string) => path.join(paths.config, 'workers', id);
/** A rental's saved tunnel port and pairing secret. */
export const bootstrap = (paths: StudioPaths, id: string) =>
  parseJson(
    readFileSync(path.join(directory(paths, id), 'bootstrap.json'), 'utf8'),
    Bootstrap,
    'The saved worker bootstrap is invalid.',
  );
/** Starts this rental's private SSH tunnel, forwarding its loopback port to the gateway. */
function tunnel(ssh: { host: string; port: number }, dir: string, port: number) {
  const known = path.join(dir, 'known_hosts').split(path.sep).join('/').replace(/"/g, '\\"');
  const options = [
    'IdentitiesOnly=yes',
    'BatchMode=yes',
    'StrictHostKeyChecking=accept-new',
    // OpenSSH parses -o values as config text, even with shell:false.
    // Quote spaces inside that value; Windows profile names commonly
    // contain them. Forward slashes avoid config backslash escaping.
    `UserKnownHostsFile="${known}"`,
    'ExitOnForwardFailure=yes',
    'ServerAliveInterval=15',
    'ServerAliveCountMax=3',
    'ConnectTimeout=10',
  ];
  return spawn(
    'ssh',
    [
      '-N',
      '-T',
      '-i',
      path.join(dir, 'id_ed25519'),
      ...options.flatMap((option) => ['-o', option]),
      '-L',
      `127.0.0.1:${port}:127.0.0.1:8080`,
      '-p',
      String(ssh.port),
      `root@${ssh.host}`,
    ],
    {
      windowsHide: true,
      shell: false,
      stdio: ['ignore', 'ignore', 'pipe'],
      env: Object.fromEntries(
        Object.entries(process.env).filter(([k]) => !/(KEY|TOKEN|SECRET|PASSWORD)/i.test(k)),
      ),
    },
  );
}
/** Unlocks the gateway with the pairing secret and pairs through this rental's tunnel. */
export async function pairThrough(session: Session, pairing_secret: string) {
  // Gateway CSRF origin is its fixed private bootstrap origin. Transport is
  // still this rental's exclusive loopback tunnel, never a provider URL.
  const post = async (route: string, body: string, failure: string, cookie?: string) => {
    const answer = await fetch(session.origin + route, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Origin: 'http://127.0.0.1:18080',
        ...(cookie === undefined ? {} : { Cookie: cookie }),
      },
      body,
      redirect: 'error',
      signal: AbortSignal.timeout(7000),
    });
    if (!answer.ok) {
      await answer.body?.cancel();
      throw new SeedError(failure);
    }
    return answer;
  };
  const secret = JSON.stringify({ pairing_secret });
  const unlocked = await post('/worker/v1/unlock', secret, 'Worker authentication failed.');
  const cookie = unlocked.headers
    .getSetCookie()
    .map((c) => c.split(';')[0])
    .join(';');
  await unlocked.body?.cancel();
  const reply = await post('/worker/v1/pairing-codes', '{}', 'Worker pairing failed.', cookie);
  const code = parseJson(await reply.text(), PairingCode, 'Invalid worker pairing response.');
  await session.connection.pair(code.connection_code, session.origin);
}
/** Starts this rental's tunnel and watches its SSH client for failures. */
export function startSession(
  w: RentalRecord,
  ssh: { host: string; port: number },
  paths: StudioPaths,
  startedAt: number,
  diagnostics?: Diagnostics,
): Session {
  const dir = directory(paths, w.id);
  const { port } = bootstrap(paths, w.id),
    origin = `http://127.0.0.1:${port}`,
    child = tunnel(ssh, dir, port);
  const started: Session = {
    child,
    startedAt,
    connection: new WorkerConnection({ ...paths, config: dir }, origin),
    origin,
  };
  child.on('error', (error) => {
    diagnostics?.error('ssh.spawn', error, rental(w));
    started.error = 'The SSH client could not start.';
  });
  child.stderr?.on('data', (chunk: Buffer) => {
    const text = chunk.toString();
    const firstHostNotice =
      /^Warning: Permanently added [^\r\n]+ to the list of known hosts\.\s*$/.test(text);
    diagnostics?.event({
      category: 'worker',
      operation: 'ssh.stderr',
      ...rental(w),
      level: firstHostNotice ? 'info' : 'warn',
      data: { bytes: chunk.length },
    });
    if (/HOST IDENTIFICATION HAS CHANGED|Host key verification failed/.test(text))
      started.error =
        'The worker SSH identity changed. Verify the host in your provider console before reconnecting.';
    else if (/Permission denied/.test(text))
      started.error = 'SSH authentication failed for this worker.';
  });
  return started;
}
