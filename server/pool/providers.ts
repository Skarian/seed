import type { StudioPaths } from '../core/storage.js';
import { credential } from '../core/credential-store.js';
import type { ProviderDriver, RentalRecord } from '../worker/contracts.js';
import type { Provider } from '../../shared/contracts/pool.js';
import type { Diagnostics } from '../core/diagnostics.js';
import { ProviderLogs } from './provider-logs.js';
import { providerApi } from './provider-api.js';
import { runpodDriver } from './runpod.js';
import { vastDriver } from './vast.js';

/**
 * Runs every operation except the local credential check in a provider scope,
 * and worker operations in that worker's scope as well.
 */
function observed(
  provider: Provider,
  driver: ProviderDriver,
  diagnostics: Diagnostics,
  logs: ProviderLogs,
): ProviderDriver {
  const { prepareAccess, validateCredential } = driver;
  const run = <T>(operation: string, w: RentalRecord | null, task: () => Promise<T>) =>
    diagnostics.within({ provider, ...(w ? { worker_id: w.id } : {}) }, async () => {
      try {
        return await task();
      } catch (error) {
        diagnostics.error('provider.' + operation, error);
        throw error;
      }
    });
  return {
    configured: () => driver.configured(),
    offers: (role, release) => run('offers', null, () => driver.offers(role, release)),
    create: (w, auth) =>
      run('create', w, () => {
        diagnostics.registerSecret(auth.pairing_secret);
        return driver.create(w, auth);
      }),
    find: (w) => run('find', w, () => driver.find(w)),
    destroy: (w) => run('destroy', w, () => driver.destroy(w)),
    ...(prepareAccess && {
      prepareAccess: (w, key) => run('prepareAccess', w, () => prepareAccess(w, key)),
    }),
    ...(validateCredential && {
      validateCredential: (key, workers) =>
        run('validateCredential', null, () => validateCredential(key, workers)),
    }),
    collectStartupLogs: (w, signal, cursor) => logs.collect(w, signal, cursor),
  };
}

export function createProviders(
  paths: StudioPaths,
  fetcher: typeof fetch = fetch,
  diagnostics?: Diagnostics,
): Record<Provider, ProviderDriver> {
  const key = { runpod: 'runpodApiKey', vast: 'vastApiKey' } as const;
  const drivers = { runpod: runpodDriver, vast: vastDriver };
  const logs = diagnostics && new ProviderLogs(paths, diagnostics, fetcher);
  const build = (provider: Provider) => {
    const stored = () => credential(paths, key[provider]);
    const driver = drivers[provider](providerApi(provider, stored, fetcher, diagnostics), () =>
      Boolean(stored()),
    );
    return diagnostics && logs ? observed(provider, driver, diagnostics, logs) : driver;
  };
  return { runpod: build('runpod'), vast: build('vast') };
}
