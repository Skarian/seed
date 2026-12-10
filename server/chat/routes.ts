import { workflowIds } from '../../shared/studio.js';
import type { ServerResponse } from 'node:http';
import type { FastifyInstance } from 'fastify';
import type { Chats } from './service.js';
import {
  bodySchema,
  conflict,
  errorMessage,
  modeSchema,
  object,
  type IdParams,
} from '../core/http.js';
const version = { type: 'integer', minimum: 0 };
const boolean = { type: 'boolean' };
const string = { type: 'string' };
const cardRequest = {
  bodyLimit: 64 * 1024,
  ...bodySchema({ revision: version, request: { type: 'object' } }),
};
export function registerChats(app: FastifyInstance, chats: Chats, configured: () => boolean) {
  const streams = new Set<ServerResponse>();
  app.addHook('preClose', async () => {
    for (const stream of streams) stream.end();
    streams.clear();
  });
  const perform =
    (action: (request: any, id: string, card: string) => unknown) =>
    async (request: any, reply: any) => {
      try {
        return await action(request, String(request.params.id), String(request.params.card));
      } catch (e) {
        return reply.code(409).send({ error: { message: errorMessage(e) } });
      }
    };
  app.get('/api/v1/chat-config', () => ({ configured: configured() }));
  app.post<IdParams & { Body: { fresh: boolean; draft?: boolean; job_ids?: string[] } }>(
    '/api/v1/jobs/:id/branch-chat',
    bodySchema(
      {
        draft: boolean,
        fresh: boolean,
        job_ids: { type: 'array', minItems: 1, maxItems: 16, items: string },
      },
      ['fresh'],
    ),
    (request, reply) =>
      conflict(reply, 'branch_failed', () => {
        const { id } = request.params,
          body = request.body;
        if (body.job_ids && !body.job_ids.includes(id))
          throw Error('Source output must be included.');
        return chats.branch(body.job_ids ?? [id], body.fresh, body.draft);
      }),
  );
  app.get(
    '/api/v1/chats',
    { schema: { querystring: object({ mode: modeSchema }) } },
    perform((r) => ({ items: chats.list(r.query.mode) })),
  );
  app.post(
    '/api/v1/chats',
    bodySchema({ mode: modeSchema }),
    perform((r) => chats.create(r.body.mode)),
  );
  app.get<IdParams>('/api/v1/chats/:id/events', async (request, reply) => {
    let unsubscribe: () => void;
    try {
      unsubscribe = chats.subscribe(request.params.id, (value) => {
        if (!reply.raw.destroyed) reply.raw.write('data: ' + JSON.stringify(value) + '\n\n');
      });
    } catch {
      return reply.code(404).send({ error: { message: 'Chat not found.' } });
    }
    streams.add(reply.raw);
    reply.hijack();
    reply.raw.writeHead(200, {
      'Content-Type': 'text/event-stream',
      'Cache-Control': 'no-cache',
      Connection: 'keep-alive',
    });
    reply.raw.write(': connected\n\n');
    const timer = setInterval(() => reply.raw.write(': heartbeat\n\n'), 25000);
    reply.raw.on('close', () => {
      clearInterval(timer);
      unsubscribe();
      streams.delete(reply.raw);
    });
  });
  app.get(
    '/api/v1/chats/:id',
    perform((_, id) => chats.view(id)),
  );
  app.patch(
    '/api/v1/chats/:id',
    bodySchema(
      {
        version,
        title: { type: 'string', minLength: 1, maxLength: 120 },
        workflow: { enum: [null, ...workflowIds] },
        reasoning: boolean,
      },
      ['version'],
    ),
    perform((r, id) => chats.settings(id, r.body.version, r.body)),
  );
  app.delete(
    '/api/v1/chats/:id',
    perform((_, id) => {
      chats.delete(id);
      return { deleted: true };
    }),
  );
  app.post(
    '/api/v1/chats/:id/stop',
    bodySchema({}),
    perform((_, id) => chats.stop(id)),
  );
  app.post(
    '/api/v1/chats/:id/messages',
    {
      bodyLimit: 256 * 1024,
      ...bodySchema(
        {
          version,
          text: { type: 'string', minLength: 1, maxLength: 16000 },
          assets: { type: 'array', maxItems: 24, items: string },
          mention_bindings: {
            type: 'array',
            maxItems: 100,
            items: object(
              { token: string, asset_id: string, input_id: string, channel: { enum: ['audio'] } },
              ['token', 'asset_id'],
            ),
          },
          card_id: string,
          revision: version,
          attach_request: boolean,
        },
        ['version', 'text', 'assets'],
      ),
    },
    perform((r, id) => chats.send(id, r.body)),
  );
  const cards = '/api/v1/chats/:id/cards/:card/';
  app.post(
    cards + 'decision',
    bodySchema({ revision: version, decision: { enum: ['approved', 'denied'] } }),
    perform((r, id, card) => chats.decide(id, card, r.body.revision, r.body.decision)),
  );
  app.post(
    cards + 'revise',
    cardRequest,
    perform((r, id, card) => chats.revise(id, card, r.body.revision, r.body.request)),
  );
  app.post(
    cards + 'restore',
    cardRequest,
    perform((r, id, card) => chats.restore(id, card, r.body.revision, r.body.request)),
  );
  app.post(
    cards + 'repeat',
    bodySchema({ revision: version, fresh: boolean, failed_only: boolean, job_id: string }, [
      'revision',
      'fresh',
    ]),
    perform((r, id, card) =>
      chats.repeat(id, card, r.body.revision, r.body.fresh, r.body.failed_only, r.body.job_id),
    ),
  );
}
