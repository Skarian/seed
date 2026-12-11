import type { FastifyInstance, FastifyRequest } from 'fastify';
import { ModeQuery, type IdParams, type Saved } from '../../shared/contracts/common.js';
import { AvailabilityBody, InspectBody } from '../../shared/contracts/loras.js';
import { adminAction, conflict } from '../core/http.js';
import type { LoraImports } from './imports.js';
import type { Loras } from './loras.js';

type ByMode = FastifyRequest<{ Querystring: ModeQuery }>;
type Edit = FastifyRequest<{ Params: IdParams; Body: unknown }>;
const modeQuery = { schema: { querystring: ModeQuery } };

export function registerLoras(app: FastifyInstance, loras: Loras, imports: LoraImports) {
  app.get('/api/v1/loras', modeQuery, (request: ByMode) => ({
    items: loras.list(request.query.mode ?? 'sfw'),
  }));
  app.patch<{ Params: IdParams; Body: AvailabilityBody }>(
    '/api/v1/loras/:id',
    { schema: { body: AvailabilityBody } },
    (request, reply) =>
      conflict(reply, 'lora_update_failed', (): Saved => {
        loras.setAvailability(request.params.id, request.body.availability);
        return { saved: true };
      }),
  );
  app.get(
    '/api/v1/admin/loras',
    modeQuery,
    adminAction((request: ByMode) => ({ items: loras.groups(request.query.mode ?? 'sfw') })),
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
    { schema: { body: InspectBody } },
    adminAction((request: FastifyRequest<{ Body: InspectBody }>) =>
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
    adminAction((request: ByMode) => ({ items: imports.list(request.query.mode ?? 'sfw') })),
  );
}
