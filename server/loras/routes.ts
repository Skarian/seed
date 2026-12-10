import type { FastifyInstance, FastifyRequest } from 'fastify';
import {
  adminAction,
  bodySchema,
  conflict,
  modeSchema,
  querySchema,
  type IdParams,
  type Mode,
} from '../core/http.js';
import type { LoraImports } from './imports.js';
import type { Loras } from './loras.js';

type ModeQuery = FastifyRequest<{ Querystring: { mode?: Mode } }>;
type Edit = FastifyRequest<IdParams & { Body: unknown }>;
const modeQuery = querySchema({ mode: modeSchema });

export function registerLoras(app: FastifyInstance, loras: Loras, imports: LoraImports) {
  app.get('/api/v1/loras', modeQuery, (request: ModeQuery) => ({
    items: loras.list(request.query.mode ?? 'sfw'),
  }));
  app.patch<IdParams & { Body: { availability: string } }>(
    '/api/v1/loras/:id',
    bodySchema({ availability: { enum: ['all', 'spicy'] } }),
    (request, reply) =>
      conflict(reply, 'lora_update_failed', () => {
        loras.setAvailability(request.params.id, request.body.availability);
        return { saved: true };
      }),
  );
  app.get(
    '/api/v1/admin/loras',
    modeQuery,
    adminAction((request: ModeQuery) => ({ items: loras.groups(request.query.mode ?? 'sfw') })),
  );
  app.patch(
    '/api/v1/admin/loras/:id',
    adminAction((request: Edit) => imports.edit(request.params.id, request.body), 202),
  );
  app.delete(
    '/api/v1/admin/loras/:id',
    adminAction((request: Edit) => {
      loras.deleteGroup(request.params.id);
      return { deleted: true };
    }),
  );
  app.post(
    '/api/v1/admin/loras/inspect',
    bodySchema({ url: { type: 'string', maxLength: 2048 } }),
    adminAction((request: FastifyRequest<{ Body: { url: string } }>) =>
      imports.inspect(request.body.url),
    ),
  );
  app.post(
    '/api/v1/admin/loras/import',
    adminAction((request: FastifyRequest<{ Body: unknown }>) => imports.add(request.body), 202),
  );
  app.get(
    '/api/v1/lora-imports',
    modeQuery,
    adminAction((request: ModeQuery) => ({ items: imports.list(request.query.mode ?? 'sfw') })),
  );
}
