import { SeedError } from '../../shared/client-failure.js';
import { errorMessage } from '../core/http.js';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import type { IdParams, Saved } from '../../shared/contracts/common.js';
import * as api from '../../shared/contracts/pool.js';
import type { Diagnostics } from '../core/diagnostics.js';
import type { LocalSetupService } from '../local/setup.js';
import { PoolError } from '../worker/errors.js';
import type { WorkerPool } from './pool.js';

type Body<T> = FastifyRequest<{ Body: T }>;
type Id = { Params: IdParams };

export function registerPool(
  app: FastifyInstance,
  pool: WorkerPool,
  localSetup: LocalSetupService,
  diagnostics: Diagnostics,
) {
  /** Pool failures answer 409 with the pool issue itself as the error. */
  const poolResult =
    <R extends FastifyRequest>(action: (request: R) => unknown) =>
    (request: R, reply: FastifyReply) =>
      diagnostics.within({ request_id: request.id }, async () => {
        try {
          return await action(request);
        } catch (error) {
          diagnostics.error('pool.request', error);
          return reply.code(409).send({
            error:
              error instanceof PoolError
                ? error.issue
                : {
                    code: 'pool_request_failed',
                    message: errorMessage(error, 'Cannot complete this worker action.'),
                    retryable: false,
                  },
          });
        }
      });
  const idle = async (message: string) => {
    if (pool.local?.get()?.current_job_id) throw new SeedError(message);
    await pool.local?.enable(false);
  };

  app.get<{ Querystring: api.HistoryQuery }>(
    '/api/v1/pool/history',
    { schema: { querystring: api.HistoryQuery } },
    (request) => diagnostics.history(request.query),
  );
  app.get<Id & { Querystring: api.WorkerHistoryQuery }>(
    '/api/v1/pool/workers/:id/history',
    { schema: { querystring: api.WorkerHistoryQuery } },
    (request) => diagnostics.details(request.params.id, request.query.after),
  );
  app.get<Id>(
    '/api/v1/pool/workers/:id/startup-logs',
    (request, reply) =>
      pool.startupLogs.read(request.params.id) ??
      reply.code(404).send({ error: { message: 'Worker startup logs were not found.' } }),
  );
  app.post(
    '/api/v1/pool/workers/:id/history',
    { schema: { body: api.Annotation } },
    poolResult((request: FastifyRequest<Id & { Body: api.Annotation }>): Saved => {
      diagnostics.annotate(request.params.id, request.body);
      return { saved: true };
    }),
  );
  app.get('/api/v1/pool', () => pool.snapshot());
  app.get('/api/v1/pool/local', async (): Promise<api.LocalPoolStatus> => ({
    setup: await localSetup.status(),
    worker: pool.local?.get() ?? null,
  }));
  app.post(
    '/api/v1/pool/local/setup',
    poolResult(async () => {
      await idle('Finish the current local output before changing its installation.');
      return localSetup.start();
    }),
  );
  app.post(
    '/api/v1/pool/local/cleanup',
    { schema: { body: api.LocalCleanupBody } },
    poolResult(async (request: Body<api.LocalCleanupBody>) => {
      await idle('Finish or cancel the current local output before removing local files.');
      return localSetup.cleanup(request.body.kind);
    }),
  );
  app.post(
    '/api/v1/pool/local/actions',
    { schema: { body: api.LocalActionBody } },
    poolResult(async (request: Body<api.LocalActionBody>) => {
      if (request.body.action === 'enable' && !(await localSetup.status()).installed)
        throw new SeedError('Finish setup before enabling This PC.');
      return pool.localAction(request.body.action);
    }),
  );
  app.get(
    '/api/v1/pool/offers',
    { schema: { querystring: api.OffersQuery } },
    poolResult((request: FastifyRequest<{ Querystring: api.OffersQuery }>) =>
      pool.offers(request.query.worker_class),
    ),
  );
  app.post(
    '/api/v1/pool/launch',
    { schema: { body: api.LaunchRequest } },
    poolResult((request: Body<api.LaunchRequest>) =>
      pool.launch(request.body, String(request.headers['idempotency-key'] ?? '')),
    ),
  );
  app.post(
    '/api/v1/pool/workers/:id/actions',
    { schema: { body: api.WorkerActionBody } },
    poolResult((request: FastifyRequest<Id & { Body: api.WorkerActionBody }>) =>
      pool.action(request.params.id, request.body.action, request.body.paths),
    ),
  );
  app.post(
    '/api/v1/pool/actions',
    { schema: { body: api.PoolActionBody } },
    poolResult((request: Body<api.PoolActionBody>) => pool.actionAll(request.body.action)),
  );
}
