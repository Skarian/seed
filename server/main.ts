import { createApp } from './app/http.js';
import { errorCode, resolvePaths } from './core/storage.js';
import { settings } from './core/settings.js';
import { validateAddress } from './app/address.js';
import { startupError, startControl } from './app/lifecycle.js';

async function start() {
  const paths = resolvePaths(process.env.STUDIO_DEV_ROOT);
  const config = settings(paths);
  const port = Number(process.env.STUDIO_PORT ?? config.port);
  const host = config.host;
  validateAddress(host, port);
  const app = await createApp({ paths, port, host });
  let closeControl: (() => Promise<void>) | undefined;
  let stopping = false;
  async function stop() {
    if (stopping) return;
    stopping = true;
    // A managed service exits even when cleanup outlasts its budget.
    const managed = process.env.SEED_MANAGED === '1',
      deadline = managed ? setTimeout(() => process.exit(1), 140000) : undefined;
    for (const close of [() => app.close(), () => closeControl?.()])
      try {
        await close();
      } catch {
        process.exitCode = 1;
      }
    clearTimeout(deadline);
    if (managed) process.exit(process.exitCode || 0);
  }
  for (const signal of ['SIGINT', 'SIGTERM'] as const) process.once(signal, () => void stop());
  try {
    await app.listen({ host, port });
    if (process.env.SEED_MANAGED === '1')
      closeControl = await startControl(paths, `http://${host}:${port}`, stop);
    console.log(`seed: http://${host}:${port}`);
  } catch (error) {
    process.exitCode = 1;
    app.seedDiagnostics.error('server.listen', error);
    // Report before stopping: a managed stop exits the process.
    if (errorCode(error) === 'EADDRINUSE')
      console.error(
        `Port ${port} is already in use. Use the existing seed instance or choose another port.`,
      );
    else
      console.error(
        startupError(error, 'seed could not start. Check its installation and data directory.'),
      );
    await stop();
  }
}
try {
  await start();
} catch (error) {
  console.error(
    startupError(error, 'seed could not start. Check its installation and data directory.'),
  );
  process.exitCode = 1;
}
