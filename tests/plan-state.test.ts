import { it, expect } from 'vitest';
import { movePlan, planOpen, type PlanState } from '../shared/plan.js';

it('allows exactly these plan moves between different states, and no others', () => {
  // Written out by hand, independently of the table in shared/plan.ts. Staying in a state is always allowed.
  const allowed = {
    assembling: 'reviewing revising stopped',
    reviewing: 'revising released stopped',
    revising: 'reviewing stopped',
    released: '',
    stopped: '',
  } satisfies Record<PlanState, string>;
  const states = Object.keys(allowed) as PlanState[];
  for (const from of states)
    for (const to of states) {
      const plan = { state: from };
      if (from === to || allowed[from].split(' ').includes(to)) {
        expect(() => movePlan(plan, to), from + ' → ' + to).not.toThrow();
        expect(plan.state).toBe(to);
      } else expect(() => movePlan(plan, to), from + ' → ' + to).toThrow(`A plan cannot go from ${from} to ${to}.`);
    }
  // Only released and stopped plans are closed for good.
  expect(states.filter(state => planOpen({ state }))).toEqual(['assembling', 'reviewing', 'revising']);
});
