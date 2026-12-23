import { SeedError } from '../../shared/client-failure.js';
/** Every state a record may move to from each state. Staying in the same state is always allowed. */
export type Transitions<S extends string> = { readonly [From in S]: readonly S[] };

/** Moves `record` to `next`, or throws when `table` does not allow the move. */
export function transition<S extends string>(table: Transitions<S>, record: { state: S }, next: S) {
  if (record.state !== next && !table[record.state]?.includes(next))
    throw new SeedError(
      !Object.hasOwn(table, record.state) || !Object.hasOwn(table, next)
        ? 'Unknown record state.'
        : `A ${record.state} record cannot become ${next}.`,
    );
  record.state = next;
}
