import type { FastifyInstance } from 'fastify';
import { validClientFailure } from '../../shared/client-failure.js';
import type { Diagnostics } from '../core/diagnostics.js';
import { querySchema } from '../core/http.js';

export const clientFailurePath = '/api/v1/diagnostics/client-failure';
type EventQuery = { Querystring: { after?: number; level?: string } };
const invalid = { error: { code: 'invalid_diagnostic', message: 'Invalid diagnostic event.' } };

export function registerDiagnostics(app: FastifyInstance, diagnostics: Diagnostics) {
  app.get<EventQuery>(
    '/api/v1/diagnostics',
    querySchema({
      after: { type: 'integer', minimum: 0 },
      level: { enum: ['info', 'warn', 'error'] },
    }),
    (request) => diagnostics.events(request.query.after, request.query.level),
  );
  let windowStart = 0,
    received = 0;
  const seen = new Set<string>();
  app.post(
    clientFailurePath,
    {
      bodyLimit: 1024,
      // Parser/validation errors must never pass their original message/body into general diagnostics.
      errorHandler: (_error, _request, reply) => reply.code(400).send(invalid),
    },
    async (request, reply) => {
      const now = Date.now();
      if (now - windowStart >= 60_000) {
        windowStart = now;
        received = 0;
        seen.clear();
      }
      if (++received > 30)
        return reply
          .code(429)
          .send({ error: { code: 'diagnostic_limit', message: 'Diagnostic limit reached.' } });
      if (!validClientFailure(request.body)) return reply.code(400).send(invalid);
      const value = request.body;
      // Reconstruct in fixed order for deduplication; never retain the request object.
      const data = {
        kind: value.kind,
        error_class: value.error_class,
        route: value.route,
        build: value.build,
        frame: value.frame
          ? { asset: value.frame.asset, line: value.frame.line, column: value.frame.column }
          : undefined,
      };
      const key = JSON.stringify(data);
      if (!seen.has(key)) {
        seen.add(key);
        diagnostics.event({
          category: 'client',
          operation: 'screen_failure',
          level: 'error',
          data,
        });
      }
      return reply.code(204).send();
    },
  );
}
