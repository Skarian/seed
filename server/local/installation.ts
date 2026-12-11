/**
 * The local engine installation that setup writes and the worker reads: its record, its model
 * files and its lease. The setup script imports this module, and it runs from source by type
 * stripping, so this file imports no other server module.
 */
import { readFileSync } from 'node:fs';
import { realpath } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { createServer } from 'node:net';
import path from 'node:path';
import { Type, type Static } from 'typebox';
import { Value } from 'typebox/value';
import hardware from '../../worker/hardware.json' with { type: 'json' };
import imageModels from '../../worker/models-image.json' with { type: 'json' };
import qwen from '../../worker/qwen-model.json' with { type: 'json' };

/** The setup process the server runs: the script beside this build, `.ts` in source, `.js` in dist. */
export const setupScript = path.join(
  import.meta.dirname,
  '../../scripts/setup-local-worker' + path.extname(import.meta.filename),
);
export const Probe = Type.Object({
  base_python: Type.String(),
  torch: Type.String(),
  gpu: Type.String(),
  vram_bytes: Type.Number(),
  gpu_uuid: Type.String(),
  device_count: Type.Number(),
  kitchen: Type.String(),
  aimdo: Type.String(),
});
/** `runtime-ready.json`: the installed engine and the GPU it was probed on. */
export const LocalInstallation = Type.Object({
  revision: Type.String(),
  source: Type.String(),
  python: Type.String(),
  ...Probe.properties,
});
export type LocalInstallation = Static<typeof LocalInstallation>;

const ModelManifest = Type.Array(
  Type.Object({
    path: Type.String(),
    url: Type.String(),
    size: Type.Number(),
    sha256: Type.String(),
  }),
);
/** The model manifest a hardware profile names, from the shipped worker directory. */
function profileModels(name: string) {
  const file = path.join(import.meta.dirname, '../../worker', name);
  let value: unknown;
  try {
    value = JSON.parse(readFileSync(file, 'utf8'));
  } catch (error) {
    throw Error(`The model manifest ${name} is missing or unreadable.`, { cause: error });
  }
  if (!Value.Check(ModelManifest, value)) throw Error(`The model manifest ${name} is damaged.`);
  return value;
}
/** Every model file for `gpu`, or for the first hardware profile when no GPU is known yet. */
export function modelFiles(gpu?: string) {
  const profile =
    gpu === undefined ? hardware[0] : hardware.find((item) => new RegExp(item.gpu, 'i').test(gpu));
  const video = profile ? profileModels(profile.manifest) : [];
  const base = `https://huggingface.co/${qwen.repository}/resolve/${qwen.revision}/`;
  const edit = qwen.files.map((file) => ({ ...file, url: base + file.path }));
  const files = [...imageModels, ...video, ...edit];
  return [...new Map(files.map((file) => [file.path, file])).values()];
}

/** An OS-owned lease: crashes release it without stale-file reclamation. */
export async function localLease(root: string) {
  const canonical = (await realpath(root)).toLowerCase();
  const key = createHash('sha256').update(canonical).digest('hex');
  const address =
    process.platform === 'win32'
      ? '\\\\.\\pipe\\seed-local-' + key
      : path.join(root, '.lease.sock');
  const server = createServer((socket) => socket.destroy());
  try {
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject);
      server.listen({ path: address, exclusive: true }, resolve);
    });
  } catch (error) {
    const code = error instanceof Error && 'code' in error ? error.code : undefined;
    if (code === 'EADDRINUSE' || code === 'EACCES')
      throw Error(
        'This local installation is in use by another setup or worker. Stop it before continuing.',
        { cause: error },
      );
    throw error;
  }
  server.unref();
  return () =>
    new Promise<void>((resolve, reject) =>
      server.close((error) => (error ? reject(error) : resolve())),
    );
}
