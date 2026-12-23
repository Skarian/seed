import type { FastifyReply } from 'fastify';

import { SeedError } from '../../shared/client-failure.js';
export const errorMessage = (
  error: unknown,
  fallback = 'Seed could not complete this request. Try again.',
) => (error instanceof SeedError ? error.message : fallback);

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
