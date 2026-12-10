import type { FastifyReply } from 'fastify';

export type Mode = 'sfw' | 'nsfw';
export type IdParams = { Params: { id: string } };
export const modeSchema = { enum: ['sfw', 'nsfw'] };

/** A closed JSON-schema object. Every property is required unless `required` names fewer. */
export const object = (
  properties: Record<string, unknown>,
  required = Object.keys(properties),
) => ({
  type: 'object',
  additionalProperties: false,
  properties,
  required,
});
export const bodySchema = (properties: Record<string, unknown>, required?: string[]) => ({
  schema: { body: object(properties, required) },
});
export const querySchema = (properties: Record<string, unknown>, required: string[] = []) => ({
  schema: { querystring: object(properties, required) },
});

export const errorMessage = (error: unknown) =>
  error instanceof Error ? error.message : String(error);

/** The standard error body: `{ error: { code, message, retryable }, request_id }`. */
export function fail(
  reply: FastifyReply,
  status: number,
  code: string,
  message: string,
  retryable = false,
) {
  return reply
    .code(status)
    .send({ error: { code, message, retryable }, request_id: reply.request.id });
}

/** Runs an action and reports a thrown error as a 409 with that error's message. */
export async function conflict(reply: FastifyReply, code: string, action: () => unknown) {
  try {
    return await action();
  } catch (error) {
    return fail(reply, 409, code, errorMessage(error));
  }
}

/** Admin endpoints report every failure as a 409 `admin_error` without a request id. */
export const adminAction =
  <R>(action: (request: R) => unknown, status = 200) =>
  async (request: R, reply: FastifyReply) => {
    try {
      return reply.code(status).send(await action(request));
    } catch (error) {
      return reply.code(409).send({
        error: { code: 'admin_error', message: errorMessage(error), retryable: false },
      });
    }
  };
