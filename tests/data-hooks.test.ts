import { it, expect, vi, beforeEach, afterEach } from 'vitest';

// Synthetic fixtures only. A small stand-in for React's hook runtime drives the data hooks without a DOM: state, refs,
// callbacks and effects with dependencies. A state change renders again at once; one made during a render renders
// again before that render's effects run, as React does.
const react = vi.hoisted(() => {
  let render: () => unknown = () => undefined,
    slots: any[] = [],
    index = 0,
    effects: Array<() => void> = [],
    busy = false,
    dirty = false;
  const changed = (a: unknown[] | undefined, b: unknown[]) => !a || a.some((v, i) => !Object.is(v, b[i]));
  const flush = () => {
    if (busy) return void (dirty = true);
    busy = true;
    try {
      do {
        dirty = false;
        index = 0;
        effects = [];
        hook.result = render();
        if (!dirty) effects.splice(0).forEach(run => run());
      } while (dirty);
    } finally {
      busy = false;
    }
  };
  const slot = <T>(init: () => T): T => (index in slots ? slots[index++] : (slots[index++] = init()));
  const hook = {
    result: undefined as any,
    mount(next: () => unknown) {
      hook.unmount();
      (render = next), (slots = []), flush();
    },
    rerender: () => flush(),
    unmount: () => slots.forEach(s => s?.cleanup?.()),
    hooks: {
      useState<T>(initial: T | (() => T)) {
        const s = slot(() => {
          const state = { value: typeof initial === 'function' ? (initial as () => T)() : initial } as any;
          state.set = (next: unknown) => {
            const value = typeof next === 'function' ? next(state.value) : next;
            if (!Object.is(value, state.value)) (state.value = value), flush();
          };
          return state;
        });
        return [s.value, s.set];
      },
      useRef: <T>(current: T) => slot(() => ({ current })),
      useCallback<T>(fn: T, deps: unknown[]) {
        const s = slot(() => ({ fn, deps }));
        if (changed(s.deps, deps)) (s.fn = fn), (s.deps = deps);
        return s.fn;
      },
      useEffect(effect: () => void | (() => void), deps?: unknown[]) {
        const s = slot(() => ({}) as { deps?: unknown[]; cleanup?: void | (() => void) });
        if (!deps || changed(s.deps, deps))
          effects.push(() => {
            s.cleanup?.();
            (s.deps = deps), (s.cleanup = effect());
          });
      },
    },
  };
  return hook;
});
vi.mock('react', async original => ({ ...(await original<typeof import('react')>()), ...react.hooks }));

/** Page reads the test answers by hand, in the order they were asked. */
const lists: Array<{ query: any; resolve: (page: unknown) => void; reject: (error: Error) => void }> = [];
vi.mock('../web/app/api.js', async original => {
  const real = await original<typeof import('../web/app/api.js')>();
  return {
    ...real,
    assets: {
      ...real.assets,
      list: (query: unknown) => new Promise((resolve, reject) => lists.push({ query, resolve, reject })),
    },
  };
});
/** Every Seed tab in this test shares one fake channel bus. */
class FakeChannel {
  static all: FakeChannel[] = [];
  onmessage?: (event: { data: unknown }) => void;
  constructor(readonly name: string) {
    FakeChannel.all.push(this);
  }
  postMessage(data: unknown) {
    FakeChannel.all.filter(c => c !== this && c.name === this.name).forEach(c => c.onmessage?.({ data }));
  }
}
const listeners = new Map<string, () => void>();
vi.stubGlobal('BroadcastChannel', FakeChannel);
vi.stubGlobal('document', { hidden: false });
vi.stubGlobal('addEventListener', (type: string, run: () => void) => listeners.set(type, run));
vi.stubGlobal('removeEventListener', (type: string) => listeners.delete(type));
const storage = new Map<string, string>();
vi.stubGlobal('localStorage', {
  getItem: (key: string) => storage.get(key) ?? null,
  setItem: (key: string, value: string) => storage.set(key, value),
});
const { useAssets, useStoredState } = await import('../web/app/data.js');

const asset = (id: string) => ({ id }) as any;
const ids = () => (react.result.items as Array<{ id: string }>).map(a => a.id);
async function answer(items: string[], next_cursor: string | null = null) {
  lists.shift()!.resolve({ items: items.map(asset), next_cursor });
  await vi.advanceTimersByTimeAsync(0);
}

beforeEach(() => vi.useFakeTimers());
afterEach(() => {
  react.unmount();
  lists.length = 0;
  storage.clear();
  vi.useRealTimers();
});

it('drops a page-two asset that another tab deleted, and reads again when the window regains focus', async () => {
  react.mount(() => useAssets({ mode: 'sfw' }));
  await answer(['a', 'b'], 'page2');
  void react.result.more();
  expect(lists[0]!.query.cursor).toBe('page2');
  await answer(['c', 'd']);
  expect(ids()).toEqual(['a', 'b', 'c', 'd']);
  new BroadcastChannel('seed.assets').postMessage('changed');
  expect(lists).toHaveLength(1);
  await answer(['a', 'b'], 'page2');
  expect(ids()).toEqual(['a', 'b']);
  listeners.get('focus')!();
  expect(lists).toHaveLength(1);
});

it('ignores a Load more that fails after the query changed', async () => {
  let query = { mode: 'sfw', q: 'old' };
  react.mount(() => useAssets(query));
  await answer(['a'], 'page2');
  void react.result.more();
  const late = lists.shift()!;
  query = { mode: 'sfw', q: 'new' };
  react.rerender();
  await answer(['x']);
  late.reject(new Error('Seed is not reachable.'));
  await vi.advanceTimersByTimeAsync(0);
  expect(react.result).toMatchObject({ items: [{ id: 'x' }], error: undefined, loading: false });
});

it('reads a stored value again when its key changes', () => {
  storage.set('a', '1').set('b', '2');
  let key = 'a';
  react.mount(() => useStoredState(key, 0));
  expect(react.result[0]).toBe(1);
  key = 'b';
  react.rerender();
  expect(react.result[0]).toBe(2);
});

it('applies a functional update to the stored value and keeps it', () => {
  storage.set('n', '1');
  react.mount(() => useStoredState('n', 0));
  react.result[1]((n: number) => n + 1);
  react.result[1]((n: number) => n + 1);
  expect(react.result[0]).toBe(3);
  expect(storage.get('n')).toBe('3');
});

it('keeps stored values that are falsy rather than falling back to the initial value', () => {
  storage.set('flag', 'false').set('count', '0').set('name', '""');
  react.mount(() => [useStoredState('flag', true)[0], useStoredState('count', 5)[0], useStoredState('name', 'x')[0]]);
  expect(react.result).toEqual([false, 0, '']);
  react.mount(() => useStoredState('fresh', true));
  react.result[1](false);
  react.mount(() => useStoredState('fresh', true));
  expect(react.result[0]).toBe(false);
});
