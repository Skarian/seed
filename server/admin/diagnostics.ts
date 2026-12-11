import type { FastifyInstance } from 'fastify';
import { Value } from 'typebox/value';
import { ClientFailure, DiagnosticsQuery } from '../../shared/contracts/admin.js';
import type { Diagnostics } from '../core/diagnostics.js';

export const clientFailurePath = '/api/v1/diagnostics/client-failure';
const invalid = { error: { code: 'invalid_diagnostic', message: 'Invalid diagnostic event.' } };

export function registerDiagnostics(app: FastifyInstance, diagnostics: Diagnostics) {
  app.get<{ Querystring: DiagnosticsQuery }>(
    '/api/v1/diagnostics',
    { schema: { querystring: DiagnosticsQuery } },
    (request) => diagnostics.events(request.query.after, request.query.level),
  );
  let windowStart = 0,
    received = 0;
  const seen = new Set<string>();
  app.post<{ Body: ClientFailure }>(
    clientFailurePath,
    {
      bodyLimit: 1024,
      // Parser/validation errors must never pass their original message/body into general diagnostics.
      errorHandler: (_error, _request, reply) => {
        void reply.code(400).send(invalid);
      },
    },
    (request, reply) => {
      const now = Date.now();
      if (now - windowStart >= 60_000) {
        windowStart = now;
        received = 0;
        seen.clear();
      }
      if (++received > 30) {
        void reply
          .code(429)
          .send({ error: { code: 'diagnostic_limit', message: 'Diagnostic limit reached.' } });
        return;
      }
      // Checked here, independent of the app's validator options, so that extra fields are refused.
      if (!Value.Check(ClientFailure, request.body)) {
        void reply.code(400).send(invalid);
        return;
      }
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
      void reply.code(204).send();
    },
  );
}
