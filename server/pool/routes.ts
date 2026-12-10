import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import type { LaunchRequest, PoolAction } from '../../shared/pool.js';
import type { Diagnostics } from '../core/diagnostics.js';
import { bodySchema, object, querySchema, type IdParams } from '../core/http.js';
import type { LocalSetup } from '../local/setup.js';
import { PoolError } from '../worker/errors.js';
import type { WorkerPool } from './pool.js';

type HistoryQuery = { from?: string; to?: string; provider?: string; worker_class?: string };
type Body<T> = FastifyRequest<{ Body: T }>;
type Annotation = { campaign?: string; manual_intervention?: boolean; note?: string };
const workerActions = [
  'reconnect',
  'retry_preparation',
  'omit_loras',
  'local_fallback',
  'finish',
  'quit',
  'dismiss_launch_failure',
];

export function registerPool(
  app: FastifyInstance,
  pool: WorkerPool,
  localSetup: LocalSetup,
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
                    message:
                      error instanceof Error
                        ? error.message
                        : 'Cannot complete this worker action.',
                    retryable: false,
                  },
          });
        }
      });
  const idle = async (message: string) => {
    if (pool.local?.get()?.current_job_id) throw Error(message);
    await pool.local?.enable(false);
  };

  app.get<{ Querystring: HistoryQuery }>(
    '/api/v1/pool/history',
    querySchema({
      from: { type: 'string', format: 'date-time' },
      to: { type: 'string', format: 'date-time' },
      provider: { enum: ['vast', 'runpod'] },
      worker_class: { enum: ['image', 'video'] },
    }),
    (request) => diagnostics.history(request.query),
  );
  app.get<IdParams & { Querystring: { after?: number } }>(
    '/api/v1/pool/workers/:id/history',
    querySchema({ after: { type: 'integer', minimum: 0 } }),
    (request) => diagnostics.details(request.params.id, request.query.after),
  );
  app.get<IdParams>(
    '/api/v1/pool/workers/:id/startup-logs',
    (request, reply) =>
      pool.startupLogs.read(request.params.id) ??
      reply.code(404).send({ error: { message: 'Worker startup logs were not found.' } }),
  );
  app.post(
    '/api/v1/pool/workers/:id/history',
    bodySchema(
      {
        campaign: { type: 'string', maxLength: 100 },
        manual_intervention: { type: 'boolean' },
        note: { type: 'string', maxLength: 2000 },
      },
      [],
    ),
    poolResult((request: FastifyRequest<IdParams & { Body: Annotation }>) => {
      diagnostics.annotate(request.params.id, request.body);
      return { saved: true };
    }),
  );
  app.get('/api/v1/pool', () => pool.snapshot());
  app.get('/api/v1/pool/local', async () => ({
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
    bodySchema({ kind: { enum: ['models', 'runtime', 'all'] } }),
    poolResult(async (request: Body<{ kind: 'models' | 'runtime' | 'all' }>) => {
      await idle('Finish or cancel the current local output before removing local files.');
      return localSetup.cleanup(request.body.kind);
    }),
  );
  app.post(
    '/api/v1/pool/local/actions',
    bodySchema({ action: { enum: ['enable', 'disable', 'pause', 'cancel', 'recover', 'unload'] } }),
    poolResult(async (request: Body<{ action: Parameters<WorkerPool['localAction']>[0] }>) => {
      if (request.body.action === 'enable' && !(await localSetup.status()).installed)
        throw Error('Finish setup before enabling This PC.');
      return pool.localAction(request.body.action);
    }),
  );
  app.get(
    '/api/v1/pool/offers',
    querySchema({ worker_class: { enum: ['image', 'video'] } }, ['worker_class']),
    poolResult((request: FastifyRequest<{ Querystring: { worker_class: 'image' | 'video' } }>) =>
      pool.offers(request.query.worker_class),
    ),
  );
  app.post(
    '/api/v1/pool/launch',
    bodySchema({
      max_hourly: { type: 'number', minimum: 0 },
      selections: {
        type: 'array',
        minItems: 1,
        maxItems: 16,
        items: object({
          offer_id: { type: 'string' },
          quantity: { type: 'integer', minimum: 1, maximum: 16 },
        }),
      },
    }),
    poolResult((request: Body<LaunchRequest>) =>
      pool.launch(request.body, String(request.headers['idempotency-key'] ?? '')),
    ),
  );
  app.post(
    '/api/v1/pool/workers/:id/actions',
    bodySchema(
      {
        action: { enum: workerActions },
        paths: { type: 'array', maxItems: 256, items: { type: 'string' } },
      },
      ['action'],
    ),
    poolResult(
      (request: FastifyRequest<IdParams & { Body: { action: PoolAction; paths?: string[] } }>) =>
        pool.action(request.params.id, request.body.action, request.body.paths),
    ),
  );
  app.post(
    '/api/v1/pool/actions',
    bodySchema({ action: { enum: ['finish', 'quit'] } }),
    poolResult((request: Body<{ action: 'finish' | 'quit' }>) =>
      pool.actionAll(request.body.action),
    ),
  );
}
