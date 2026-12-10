import { expect, it } from 'vitest';
import {
  hasUndismissedLaunchFailure,
  isRejectedLaunch,
  workerStatusLabel,
} from '../shared/worker-outcome.js';
import type { PoolWorker } from '../shared/contracts/pool.js';
import { rentalRecord } from './fake-pool.js';

const poolWorker = (values: Partial<PoolWorker>): PoolWorker => ({
  ...rentalRecord(),
  estimated_spend: 0,
  elapsed_seconds: 0,
  actions: [],
  ...values,
});
it('requires confirmed rejection and keeps dismissed failure labels in history', () => {
  const failed = poolWorker({ state: 'released', create_rejected: true });
  expect(isRejectedLaunch(failed)).toBe(true);
  expect(hasUndismissedLaunchFailure(failed)).toBe(true);
  expect(workerStatusLabel(failed)).toBe('Launch failed');
  expect(
    hasUndismissedLaunchFailure({ ...failed, launch_failure_dismissed_at: '2026-09-25T00:00:00Z' }),
  ).toBe(false);
  expect(
    workerStatusLabel({ ...failed, launch_failure_dismissed_at: '2026-09-25T00:00:00Z' }),
  ).toBe('Launch failed');
  const issue = (code: string) => ({ code, message: 'Fixture issue.', retryable: true });
  for (const worker of [
    poolWorker({ state: 'released' }),
    poolWorker({ state: 'needs_attention', issue: issue('launch_uncertain') }),
    poolWorker({ state: 'releasing', issue: issue('termination_unconfirmed') }),
    { ...failed, provider_id: 'allocated' },
  ])
    expect(isRejectedLaunch(worker)).toBe(false);
});
