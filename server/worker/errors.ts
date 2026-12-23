import { SeedError } from '../../shared/client-failure.js';
import { isRecord } from '../core/storage.js';
import type { PoolIssue, Provider } from '../../shared/contracts/pool.js';
/** A bounded initial transport wait; retain evidence without declaring a fault. */
export class WorkerStarting extends Error {}
export class PoolError extends SeedError {
  issue: PoolIssue;
  get code() {
    return this.issue.code;
  }
  definitive: boolean;
  retryAfterMs?: number;
  constructor(issue: PoolIssue, definitive = true, retryAfterMs?: number) {
    super(issue.message);
    this.issue = issue;
    this.definitive = definitive;
    this.retryAfterMs = retryAfterMs;
  }
}
/** Builds a pool issue error; `extra` adds the provider or a suggested action. */
export function poolError(
  code: string,
  message: string,
  retryable: boolean,
  extra?: Pick<PoolIssue, 'provider' | 'action'>,
) {
  return new PoolError({ code, message, retryable, ...extra });
}
const unavailable = [
  'provider_unavailable',
  'The provider could not complete this operation.',
  'Retry',
  true,
] as const;
const rejected = [
  'invalid_provider_request',
  'The provider rejected the worker configuration. Details were saved in acquisition history.',
  'Review worker configuration',
  false,
] as const;
const failures: Partial<Record<number, readonly [string, string, string, boolean]>> = {
  400: rejected,
  401: ['invalid_credentials', 'The provider key was rejected.', 'Update credentials', false],
  402: [
    'insufficient_funds',
    'Insufficient account balance. Add funds before starting this worker.',
    'Open provider billing',
    false,
  ],
  403: [
    'access_denied',
    'The provider key cannot manage these resources.',
    'Update credentials',
    false,
  ],
  409: ['capacity_unavailable', 'This capacity is no longer available.', 'Refresh offers', true],
  422: rejected,
  429: ['rate_limited', 'The provider is receiving too many requests.', 'Retry', true],
};
const field = (value: unknown, key: string) => (isRecord(value) ? value[key] : undefined);
export function providerFailure(status: number, provider: Provider, detail?: unknown): PoolError {
  const error = field(detail, 'error');
  const reason = [
    field(error, 'code') ?? error ?? field(detail, 'code'),
    field(detail, 'detail') ?? field(detail, 'msg') ?? field(detail, 'message'),
  ]
    .map((part) => (typeof part === 'string' || typeof part === 'number' ? String(part) : ''))
    .join(' ')
    .toLowerCase();
  // Provider-specific replies can use 400/200 for business failures. Classify them without retaining the response.
  const business = status === 400 || status === 200;
  const effective =
    business && /insufficient.*(fund|credit|balance)|balance.*(low|insufficient)/.test(reason)
      ? 402
      : business &&
          /no.*(capacity|gpu.*available)|offer.*(unavailable|rented)|not.*rentable|no_such_ask/.test(
            reason,
          )
        ? 409
        : status;
  const [code, message, action, retryable] = failures[effective] ?? unavailable;
  return new PoolError(
    { code, message, action, retryable, provider },
    effective < 500 && effective !== 408,
  );
}
/** The wait a Retry-After header asks for in milliseconds, or NaN when absent or invalid. */
export function retryAfter(header: string | null) {
  if (!header) return NaN;
  return /^\d+(?:\.\d+)?$/.test(header) ? Number(header) * 1000 : Date.parse(header) - Date.now();
}
/** The issue of a worker Seed cannot reach. */
export const unreachable: PoolIssue = {
  code: 'connection_failed',
  message: 'Cannot reach this worker. Reconnect or quit the rental; it may still be billed.',
  retryable: true,
  action: 'Reconnect',
};
export function poolIssue(error: unknown, worker_id?: string): PoolIssue {
  const issue = error instanceof PoolError ? error.issue : unreachable;
  return { ...issue, ...(worker_id ? { worker_id } : {}) };
}
