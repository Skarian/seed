import type { FastifyInstance, FastifyRequest } from 'fastify';
import * as api from '../../shared/contracts/admin.js';
import type { AdminSettings, CredentialField } from '../../shared/credentials.js';
import type { StudioPaths } from '../core/storage.js';
import { SeedError } from '../../shared/client-failure.js';
import { adminAction } from '../core/http.js';
import type { HttpAccess } from './access.js';
import {
  credential,
  credentialStatus,
  credentialValue,
  saveCredential,
  recordCredentialCheck,
  isCredentialField,
} from '../core/credential-store.js';

export type AdminOptions = {
  access?: HttpAccess;
  fetcher?: typeof fetch;
  /** Wraps a credential change; it must call `commit` to save the new value. */
  changeCredential?: (
    field: CredentialField,
    next: string | null,
    commit: () => void,
  ) => Promise<void>;
};
type FieldRequest<Body = unknown> = FastifyRequest<{ Params: api.CredentialParams; Body: Body }>;
const checkUrls: Record<CredentialField, string> = {
  vastApiKey: 'https://console.vast.ai/api/v0/users/current/',
  runpodApiKey: 'https://api.runpod.io/v2/pods',
  openrouterApiKey: 'https://openrouter.ai/api/v1/key',
  civitaiKey: 'https://civitai.com/api/v1/me',
  huggingFaceToken: 'https://huggingface.co/api/whoami-v2',
};
const fieldOf = (value: string): CredentialField => {
  if (!isCredentialField(value)) throw new SeedError('Unknown credential.');
  return value;
};

export function registerAdmin(
  app: FastifyInstance,
  paths: StudioPaths,
  options: AdminOptions = {},
) {
  const fetcher = options.fetcher ?? fetch;
  let changes = Promise.resolve();
  const serialized = <T>(fn: () => Promise<T>) => {
    const next = changes.then(fn);
    changes = next.catch(() => undefined).then(() => undefined);
    return next;
  };
  app.get('/api/v1/admin', (): AdminSettings => ({
    credentials: credentialStatus(paths),
    storage: { config: paths.config, data: paths.data },
  }));
  const access = options.access;
  if (access) {
    app.get('/api/v1/admin/access', () => access.snapshot());
    app.patch(
      '/api/v1/admin/access',
      { schema: { body: api.AccessBody } },
      adminAction((request: FastifyRequest<{ Body: api.AccessBody }>) =>
        access.update(request.body.publicOrigin),
      ),
    );
  }
  app.patch(
    '/api/v1/admin/credentials/:field',
    { schema: { params: api.CredentialParams, body: api.CredentialBody } },
    adminAction((request: FieldRequest<api.CredentialBody>) =>
      serialized(async (): Promise<api.CredentialsResponse> => {
        const field = fieldOf(request.params.field),
          next = credentialValue(request.body.value),
          previous = credential(paths, field);
        if (next !== previous) {
          const commit = () => saveCredential(paths, field, next);
          if (options.changeCredential) await options.changeCredential(field, next, commit);
          else commit();
        }
        return { credentials: credentialStatus(paths) };
      }),
    ),
  );
  app.post(
    '/api/v1/admin/credentials/:field/check',
    adminAction(async (request: FieldRequest): Promise<api.CredentialCheck> => {
      const field = fieldOf(request.params.field),
        key = credential(paths, field);
      if (!key) throw new SeedError('Save a key first.');
      let response: Response;
      try {
        response = await fetcher(checkUrls[field], {
          headers: { Authorization: 'Bearer ' + key },
          redirect: 'error',
          signal: AbortSignal.timeout(15000),
        });
      } catch {
        throw new SeedError('Could not reach the provider. Check your connection.');
      }
      await response.body?.cancel();
      if (response.status === 401 || response.status === 403) {
        recordCredentialCheck(paths, field, key, false);
        throw new SeedError('The provider did not accept this key or its permissions.');
      }
      if (!response.ok)
        throw new SeedError('The provider could not validate the key. Try again later.');
      recordCredentialCheck(paths, field, key, true);
      return { valid: true, credentials: credentialStatus(paths) };
    }),
  );
}
