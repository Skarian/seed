import { expect, it } from 'vitest';
import { changeDraft, emptyDraft, restoreDrafts } from '../web/drafts.js';

it('defaults videos to 20 steps while preserving explicit selections', () => {
  expect(restoreDrafts({})['text-to-video'].request.steps).toBe(20);
  expect(
    restoreDrafts({ 'text-to-video': { request: { prompt: 'Saved video' } } })['text-to-video']
      .request.steps,
  ).toBe(20);
  const saved = restoreDrafts({
    'reference-to-video': { request: { prompt: 'Six inputs', steps: 15 } },
  });
  expect(saved['reference-to-video'].request.steps).toBe(15);
  expect(restoreDrafts(JSON.parse(JSON.stringify(saved)))).toEqual(saved);
  expect(saved['text-to-image'].request.steps).toBeUndefined();
});

it('restores saved prompts, settings, and repeat seeds', () => {
  const restored = restoreDrafts({
    'text-to-video': {
      request: {
        prompt: 'A quiet lake',
        count: 2,
        output: { aspect: '9:16', duration_seconds: 10 },
        seed: '42',
        resolved_seeds: ['42', '43'],
        audio: { output: 'silent' },
      },
      sourceJob: 'prior',
    },
  });
  expect(restored['text-to-video']).toMatchObject({
    sourceJob: 'prior',
    request: {
      prompt: 'A quiet lake',
      count: 2,
      output: { aspect: '9:16', size: '768p', duration_seconds: 10 },
      seed: '42',
      resolved_seeds: ['42', '43'],
      audio: { output: 'silent' },
    },
  });
  expect(restored['text-to-image'].request.prompt).toBe('');
  expect(restoreDrafts(JSON.parse(JSON.stringify(restored)))).toEqual(restored);
});

it('keeps other fields and invalidates repeat seeds only when their sequence changes', () => {
  const initial = restoreDrafts({
    'text-to-image': {
      request: { prompt: 'Old prompt', count: 2, seed: 'random', resolved_seeds: ['7', '8'] },
      sourceJob: 'prior',
    },
  });
  const changed = changeDraft(initial['text-to-image'], { prompt: 'New prompt' });
  expect(changed.request.resolved_seeds).toEqual(['7', '8']);
  expect(changed.sourceJob).toBe('prior');
  expect(initial['text-to-image'].request.prompt).toBe('Old prompt');
  for (const patch of [{ count: 4 }, { seed: '9' }])
    expect(changeDraft(changed, patch).request.resolved_seeds).toBeUndefined();
  expect(emptyDraft('text-to-image').sourceJob).toBeUndefined();
  expect(emptyDraft('text-to-image').request.prompt).toBe('');
});

it('normalizes invalid saved settings without discarding a valid prompt', () => {
  const restored = restoreDrafts({
    'reference-to-video': {
      request: {
        prompt: 'Keep this',
        count: -1,
        output: { duration_seconds: 'not a number' },
        resolved_seeds: ['1', '2'],
      },
    },
  });
  expect(restored['reference-to-video'].request).toMatchObject({
    prompt: 'Keep this',
    count: 1,
    seed: 'random',
    output: { duration_seconds: 5 },
  });
  expect(restored['reference-to-video'].request.resolved_seeds).toBeUndefined();
});
