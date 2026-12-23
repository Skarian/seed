import { promisify } from 'node:util';
import { gzip } from 'node:zlib';
import type { ServerResponse } from 'node:http';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import * as api from '../../shared/contracts/chat.js';
import { EmptyBody, ModeBody, type Deleted, IdParams } from '../../shared/contracts/common.js';
import type { Chats } from './service.js';
import { SeedError } from '../../shared/client-failure.js';
import { conflict, errorMessage } from '../core/http.js';
/** Chat routes take the chat id, and card routes the card, from the path. */
type Route<Body = unknown, Query = unknown> = {
  Params: { id: string; card?: string };
  Body: Body;
  Querystring: Query;
};
const config = { resource: 'chats' } as const;
const cardSchema = <T>(body: T) => ({ config, schema: { params: api.CardParams, body } });
const compress = promisify(gzip);
const cardRequest = { bodyLimit: 64 * 1024, ...cardSchema(api.CardRequestBody) };
function writeFrame(stream: ServerResponse, frame: string) {
  // end() can precede close while writable is still true.
  if (!stream.writable || stream.writableEnded || stream.destroyed) return;
  try {
    stream.write(frame);
  } catch {
    stream.destroy();
  }
}
export function registerChats(app: FastifyInstance, chats: Chats, configured: () => boolean) {
  const streams = new Set<ServerResponse>();
  app.addHook('preClose', (done) => {
    for (const stream of streams) stream.end();
    done();
  });
  const perform =
    <Body = unknown, Query = unknown>(
      action: (request: FastifyRequest<Route<Body, Query>>, id: string, card: string) => unknown,
    ) =>
    async (request: FastifyRequest<Route<Body, Query>>, reply: FastifyReply) => {
      try {
        return await action(request, request.params.id, String(request.params.card));
      } catch (e) {
        return reply.code(409).send({ error: { message: errorMessage(e) } });
      }
    };
  app.get('/api/v1/chat-config', (): api.ChatConfig => ({ configured: configured() }));
  app.post<{ Params: IdParams; Body: api.BranchBody }>(
    '/api/v1/jobs/:id/branch-chat',
    { config: { resource: 'jobs' }, schema: { body: api.BranchBody } },
    (request, reply) =>
      conflict(reply, 'branch_failed', () => {
        const { id } = request.params,
          body = request.body;
        if (body.job_ids && !body.job_ids.includes(id))
          throw new SeedError('Source output must be included.');
        return chats.branch(body.job_ids ?? [id], body.fresh, body.draft);
      }),
  );
  app.get(
    '/api/v1/chats',
    { schema: { querystring: ModeBody } },
    perform<unknown, ModeBody>((r) => ({ items: chats.list(r.query.mode) })),
  );
  app.post(
    '/api/v1/chats',
    { schema: { body: ModeBody } },
    perform<ModeBody>((r) => chats.create(r.body.mode)),
  );
  app.get<{ Params: IdParams }>('/api/v1/chats/:id/events', { config }, (request, reply) => {
    const stream = reply.raw;
    let unsubscribe: () => void;
    try {
      unsubscribe = chats.subscribe(request.params.id, (value) => {
        writeFrame(stream, 'data: ' + JSON.stringify(value) + '\n\n');
      });
    } catch {
      reply.code(404).send({ error: { message: 'Chat not found.' } });
      return;
    }
    streams.add(stream);
    reply.hijack();
    const timer = setInterval(() => writeFrame(stream, ': heartbeat\n\n'), 25000);
    stream.on('error', () => stream.destroy());
    stream.once('close', () => {
      streams.delete(stream);
      clearInterval(timer);
      unsubscribe();
    });
    stream.writeHead(200, {
      'Content-Type': 'text/event-stream',
      'Cache-Control': 'no-cache',
      Connection: 'keep-alive',
    });
    writeFrame(stream, ': connected\n\n');
  });
  app.get<Route>(
    '/api/v1/chats/:id',
    {
      config,
      onSend: async (request, reply, payload) => {
        reply.header('Vary', 'Accept-Encoding');
        if (
          typeof payload !== 'string' ||
          payload.length < 65536 ||
          !request.headers['accept-encoding']
            ?.split(',')
            .some((value) => value.trim().toLowerCase() === 'gzip')
        )
          return payload;
        const body = await compress(payload, { level: 1 });
        reply.header('Content-Encoding', 'gzip');
        return body;
      },
    },
    perform((_, id) => chats.view(id)),
  );
  app.patch(
    '/api/v1/chats/:id',
    { config, schema: { body: api.ChatSettings } },
    perform<api.ChatSettings>((r, id) => chats.settings(id, r.body.version, r.body)),
  );
  app.delete(
    '/api/v1/chats/:id',
    { config },
    perform(async (_, id): Promise<Deleted> => {
      await chats.delete(id);
      return { deleted: true };
    }),
  );
  app.post(
    '/api/v1/chats/:id/stop',
    { config, schema: { body: EmptyBody } },
    perform((_, id) => chats.stop(id)),
  );
  app.post(
    '/api/v1/chats/:id/messages',
    { config, bodyLimit: 256 * 1024, schema: { body: api.ChatMessageBody } },
    perform<api.ChatMessageBody>((r, id) => chats.send(id, r.body)),
  );
  app.post(
    '/api/v1/chats/:id/messages/send',
    { config, schema: { body: EmptyBody } },
    perform((_, id) => chats.send(id)),
  );
  for (const action of ['hold', 'unhold'] as const)
    app.post(
      '/api/v1/chats/:id/messages/' + action,
      { config, schema: { body: api.QueueEdit } },
      perform<api.QueueEdit>((r, id) => chats.queue[action](id, r.body)),
    );
  app.post(
    '/api/v1/chats/:id/messages/remove',
    { config, schema: { body: IdParams } },
    perform<IdParams>((r, id) => chats.removePending(id, r.body.id)),
  );
  const cards = '/api/v1/chats/:id/cards/:card/';
  app.post(
    cards + 'decision',
    cardSchema(api.DecisionBody),
    perform<api.DecisionBody>((r, id, card) =>
      chats.decide(id, card, r.body.revision, r.body.decision),
    ),
  );
  for (const action of ['revise', 'restore'] as const)
    app.post(
      cards + action,
      cardRequest,
      perform<api.CardRequestBody>((r, id, card) =>
        chats[action](id, card, r.body.revision, r.body.request),
      ),
    );
  app.post(
    cards + 'repeat',
    cardSchema(api.CardRepeatBody),
    perform<api.CardRepeatBody>((r, id, card) => chats.repeat(id, card, r.body)),
  );
}
