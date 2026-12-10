import type { FastifyInstance, FastifyRequest } from 'fastify';
import type { StudioPaths } from '../core/storage.js';
import { adminAction, bodySchema } from '../core/http.js';
import type { HttpAccess } from './access.js';
import {
  credential,
  credentialStatus,
  credentialValue,
  saveCredential,
  recordCredentialCheck,
  credentialFields,
  type CredentialField,
} from '../core/credential-store.js';

export type AdminOptions = {
  access?: HttpAccess;
  fetcher?: typeof fetch;
  /** Wraps a credential change; it must call `commit` to save the new value. */
  changeCredential?: (
    field: CredentialField,
    next: string | null,
    previous: string,
    commit: () => void,
  ) => Promise<void>;
};
type FieldRequest = FastifyRequest<{ Params: { field: string } }>;
const checkUrls: Record<CredentialField, string> = {
  vastApiKey: 'https://console.vast.ai/api/v0/users/current/',
  runpodApiKey: 'https://api.runpod.io/v2/pods',
  openrouterApiKey: 'https://openrouter.ai/api/v1/key',
  civitaiKey: 'https://civitai.com/api/v1/me',
  huggingFaceToken: 'https://huggingface.co/api/whoami-v2',
};
const fieldOf = (value: string): CredentialField => {
  if (!Object.hasOwn(credentialFields, value)) throw Error('Unknown credential.');
  return value as CredentialField;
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
  app.get('/api/v1/admin', () => ({
    credentials: credentialStatus(paths),
    storage: { config: paths.config, data: paths.data },
  }));
  const access = options.access;
  if (access) {
    app.get('/api/v1/admin/access', () => access.snapshot());
    app.patch(
      '/api/v1/admin/access',
      bodySchema({ publicOrigin: { type: ['string', 'null'], minLength: 1, maxLength: 2048 } }),
      adminAction((request: FastifyRequest<{ Body: { publicOrigin: string | null } }>) =>
        access.update(request.body.publicOrigin),
      ),
    );
  }
  app.patch(
    '/api/v1/admin/credentials/:field',
    bodySchema({
      value: { anyOf: [{ type: 'string', minLength: 1, maxLength: 4096 }, { type: 'null' }] },
    }),
    adminAction(
      (request: FastifyRequest<{ Params: { field: string }; Body: { value: unknown } }>) =>
        serialized(async () => {
          const field = fieldOf(request.params.field),
            next = credentialValue(request.body.value),
            previous = credential(paths, field);
          if (next !== previous) {
            const commit = () => saveCredential(paths, field, next);
            if (options.changeCredential)
              await options.changeCredential(field, next, previous, commit);
            else commit();
          }
          return { credentials: credentialStatus(paths) };
        }),
    ),
  );
  app.post(
    '/api/v1/admin/credentials/:field/check',
    adminAction(async (request: FieldRequest) => {
      const field = fieldOf(request.params.field),
        key = credential(paths, field);
      if (!key) throw Error('Save a key first.');
      let response: Response;
      try {
        response = await fetcher(checkUrls[field], {
          headers: { Authorization: 'Bearer ' + key },
          redirect: 'error',
          signal: AbortSignal.timeout(15000),
        });
      } catch {
        throw Error('Could not reach the provider. Check your connection and try again.');
      }
      await response.body?.cancel();
      if (response.status === 401 || response.status === 403) {
        recordCredentialCheck(paths, field, key, false);
        throw Error('The provider did not accept this key or its permissions.');
      }
      if (!response.ok)
        throw Error('The provider could not validate the key right now. Try again later.');
      recordCredentialCheck(paths, field, key, true);
      return { valid: true, credentials: credentialStatus(paths) };
    }),
  );
}
