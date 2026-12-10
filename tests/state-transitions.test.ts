import { describe, expect, it } from 'vitest';
import { groupTransitions } from '../server/chat/store.js';
import { transition, type Transitions } from '../server/core/states.js';
import { jobTransitions } from '../server/jobs/store.js';
import { localTransitions } from '../server/local/record.js';
import { rentalTransitions } from '../server/pool/rentals.js';

function check<S extends string>(
  table: Transitions<S>,
  list: string,
  legal: [S, S],
  illegal: [S, S],
) {
  const states = list.split(' ');
  expect(Object.keys(table).sort()).toEqual(states.sort());
  for (const targets of Object.values<readonly S[]>(table))
    for (const target of targets) expect(states).toContain(target);
  const record = { state: legal[0] };
  transition(table, record, legal[1]);
  expect(record.state).toBe(legal[1]);
  transition(table, record, legal[1]);
  const stuck = { state: illegal[0] };
  expect(() => transition(table, stuck, illegal[1])).toThrow(
    `A ${illegal[0]} record cannot become ${illegal[1]}.`,
  );
  expect(stuck.state).toBe(illegal[0]);
}

describe('state transition tables', () => {
  it('jobs never leave completed except to report a failed acknowledgement', () => {
    check(
      jobTransitions,
      'queued blocked uploading submitting running copying needs_attention cancel_requested completed failed cancelled',
      ['queued', 'uploading'],
      ['completed', 'running'],
    );
    expect(jobTransitions.completed).toEqual(['needs_attention']);
    expect(() => transition(jobTransitions, { state: 'queued' }, 'completed')).toThrow(
      'cannot become',
    );
  });

  it('a released rental is final', () => {
    check(
      rentalTransitions,
      'starting preparing ready generating saving reconnecting finishing releasing needs_attention released',
      ['ready', 'generating'],
      ['released', 'starting'],
    );
    expect(() => transition(rentalTransitions, { state: 'ready' }, 'saving')).toThrow(
      'cannot become',
    );
  });

  it('an idle local worker cannot save or recover a job', () => {
    check(
      localTransitions,
      'sleeping disabled ready starting preparing generating saving recovering releasing needs_attention',
      ['sleeping', 'starting'],
      ['sleeping', 'saving'],
    );
    expect(() => transition(localTransitions, { state: 'ready' }, 'recovering')).toThrow(
      'cannot become',
    );
  });

  it('a released or stopped chat request group is final', () => {
    check(
      groupTransitions,
      'assembling reviewing revising released stopped',
      ['reviewing', 'released'],
      ['released', 'reviewing'],
    );
    for (const [from, to] of [
      ['stopped', 'reviewing'],
      ['revising', 'released'],
    ] as const)
      expect(() => transition(groupTransitions, { state: from }, to)).toThrow('cannot become');
  });
});
