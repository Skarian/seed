import { it, expect } from 'vitest';
import { readiness, type StyleEntry } from '../web/app/project/readiness.js';
import type { ImageRequest, PoolSnapshot } from '../web/app/api.js';

// Synthetic fixtures only: Seed PC on, no cloud GPUs, one styled draft.
const pool = { workers: [], local: { enabled: true, paused: false, workflows: ['text-to-image'] } } as unknown as PoolSnapshot;
const styled = (target = 'auto') =>
  ({ workflow: 'text-to-image', target, loras: [{ id: 'ink', revision: 'r1', scale: 1 }] }) as unknown as ImageRequest;
const ink = (over: Partial<StyleEntry> = {}): StyleEntry => ({ id: 'ink', revision: 'r1', name: 'Ink', route: 'image', source_status: 'ready', ...over });

it('runs a styled draft on Seed PC only with the same style and revision, ready, on its route', () => {
  expect(readiness(styled(), pool, [ink()])).toMatchObject({ where: 'local', tone: 'ok', label: 'Ready on Seed PC · no rental fee' });
  expect(readiness(styled(), pool, [ink({ route: 'fl' })])).toMatchObject({ blocked: true });
  expect(readiness(styled(), pool, [ink({ source_status: 'needs_source' })])).toMatchObject({ blocked: true });
});

it('does not say ready for a style that is missing', () => {
  expect(readiness(styled(), pool, [])).toMatchObject({
    blocked: true,
    label: "A style this draft uses isn't available now · choose another in Edit",
  });
});

it('tells the owner to choose the current style when it was updated since the draft saved it', () => {
  expect(readiness(styled(), pool, [ink({ revision: 'r2' })])).toMatchObject({
    blocked: true,
    label: 'Style “Ink” was updated · choose the current one in Edit',
  });
  expect(readiness(styled('local'), pool, [ink({ revision: 'r2' })])).toMatchObject({
    blocked: true,
    label: "Can't run on Seed PC: style “Ink” was updated · choose the current one in Edit",
  });
});

it('waits for the style list before saying where a styled draft runs', () => {
  expect(readiness(styled(), pool, null)).toMatchObject({ blocked: true, tone: 'warn', label: 'Checking styles…' });
  // A draft without styles does not need the list.
  expect(readiness({ workflow: 'text-to-image' } as ImageRequest, pool, null)).toMatchObject({ where: 'local', tone: 'ok' });
});
