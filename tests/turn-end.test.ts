import { it, expect } from 'vitest';
import { turnStop } from '../web/app/project/Message.js';

const turn = (over: object) => ({ started_at: '', state: 'failed' as const, steps: [], ...over });

it('words a stopped turn from its end, with the one action that helps', () => {
  expect(turnStop(turn({ end: 'turn_limit' }))).toEqual({ says: 'Seed ran out of steps before finishing. Anything it saved is above.', action: 'continue' });
  expect(turnStop(turn({ end: 'too_large' }))!.action).toBe('new');
  for (const end of ['error', 'busy', 'credit', 'provider']) expect(turnStop(turn({ end }))!.action).toBe('retry');
  expect(turnStop(turn({ end: 'busy' }))!.says).toContain('wait a minute');
  expect(turnStop(turn({ end: 'credit' }))!.says).toContain('add credit');
  // A step of the turn failed: no stop to explain.
  expect(turnStop(turn({}))).toBeUndefined();
});

it('never shows what the model service or an exception said, even when an older turn stored it', () => {
  const said = 'Upstream error at C:/synthetic/path: '.padEnd(5000, 'x');
  expect(turnStop(turn({ end: 'provider', error: said }))!.says).toBe("The model service stopped Seed's reply. Nothing was made.");
  expect(turnStop(turn({ end: 'error', error: said }))!.says).not.toContain('synthetic');
});

it('still reads turns saved before their end was stored', () => {
  expect(turnStop(turn({ error: 'Agent turn limit reached.' }))!.action).toBe('continue');
  expect(turnStop(turn({ error: "Seed's reply timed out after 10 minutes." }))).toEqual({ says: "Seed's reply timed out after 10 minutes.", action: 'retry' });
});
