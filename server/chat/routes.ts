import type { ServerResponse } from 'node:http';
import type { FastifyInstance } from 'fastify';
import * as api from '../../shared/contracts/chat.js';
import { EmptyBody, ModeBody, type Deleted, type IdParams } from '../../shared/contracts/common.js';
import type { Chats } from './service.js';
import { conflict, errorMessage } from '../core/http.js';
type Body<T> = { body: T };
const cardSchema = <T>(body: T) => ({ schema: { params: api.CardParams, body } });
const cardRequest = { bodyLimit: 64 * 1024, ...cardSchema(api.CardRequestBody) };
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
  app.get('/api/v1/chat-config', (): api.ChatConfig => ({ configured: configured() }));
  app.post<{ Params: IdParams; Body: api.BranchBody }>(
    '/api/v1/jobs/:id/branch-chat',
    { schema: { body: api.BranchBody } },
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
    { schema: { querystring: ModeBody } },
    perform((r: { query: ModeBody }) => ({ items: chats.list(r.query.mode) })),
  );
  app.post(
    '/api/v1/chats',
    { schema: { body: ModeBody } },
    perform((r: Body<ModeBody>) => chats.create(r.body.mode)),
  );
  app.get<{ Params: IdParams }>('/api/v1/chats/:id/events', async (request, reply) => {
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
    { schema: { body: api.ChatSettings } },
    perform((r: Body<api.ChatSettings>, id) => chats.settings(id, r.body.version, r.body)),
  );
  app.delete(
    '/api/v1/chats/:id',
    perform((_, id): Deleted => {
      chats.delete(id);
      return { deleted: true };
    }),
  );
  app.post(
    '/api/v1/chats/:id/stop',
    { schema: { body: EmptyBody } },
    perform((_, id) => chats.stop(id)),
  );
  app.post(
    '/api/v1/chats/:id/messages',
    { bodyLimit: 256 * 1024, schema: { body: api.ChatMessageBody } },
    perform((r: Body<api.ChatMessageBody>, id) => chats.send(id, r.body)),
  );
  const cards = '/api/v1/chats/:id/cards/:card/';
  app.post(
    cards + 'decision',
    cardSchema(api.DecisionBody),
    perform((r: Body<api.DecisionBody>, id, card) =>
      chats.decide(id, card, r.body.revision, r.body.decision),
    ),
  );
  app.post(
    cards + 'revise',
    cardRequest,
    perform((r: Body<api.CardRequestBody>, id, card) =>
      chats.revise(id, card, r.body.revision, r.body.request),
    ),
  );
  app.post(
    cards + 'restore',
    cardRequest,
    perform((r: Body<api.CardRequestBody>, id, card) =>
      chats.restore(id, card, r.body.revision, r.body.request),
    ),
  );
  app.post(
    cards + 'repeat',
    cardSchema(api.CardRepeatBody),
    perform((r: Body<api.CardRepeatBody>, id, card) =>
      chats.repeat(id, card, r.body.revision, r.body.fresh, r.body.failed_only, r.body.job_id),
    ),
  );
}
