import { expect, it } from 'vitest';
import {
  editDimensions,
  isResolutionSize,
  resolveDimensions,
  resolutionOptions,
  sizeChoices,
} from '../shared/resolution.js';
import { patchGeneration } from '../shared/generation.js';
import { emptyDraft, restoreDrafts } from '../web/drafts.js';

it('offers the approved catalog and keeps legacy sizes valid only for saved requests', () => {
  expect(sizeChoices('text-to-image').map((p) => p.id)).toEqual([
    'image-480',
    'image-768',
    '2mp',
    'image-1440',
  ]);
  expect(sizeChoices('text-to-video').map((p) => p.id)).toEqual(['480p', '768p']);
  expect(isResolutionSize('image-to-image', '2mp')).toBe(false);
  expect(isResolutionSize('text-to-image', '1mp')).toBe(true);
  expect(isResolutionSize('text-to-video', '0.5mp', true)).toBe(false);
  expect(sizeChoices('image-to-image').map((p) => p.id)).toEqual([
    'edit-4mp',
    'edit-9mp',
    'edit-16mp',
  ]);
  expect(isResolutionSize('image-to-image', '480p', true)).toBe(false);
  expect(isResolutionSize('text-to-video', null, true)).toBe(false);
});

it.each([
  ['text-to-image', 'image-480', 864, 480],
  ['text-to-image', 'image-768', 1344, 768],
  ['text-to-image', 'image-1440', 2560, 1440],
  ['text-to-image', '2mp', 1920, 1080],
  ['text-to-video', '480p', 864, 480],
  ['reference-to-video', '768p', 1344, 768],
] as const)('resolves %s %s and transposes exactly', (workflow, size, width, height) => {
  expect(resolveDimensions(workflow, size, '16:9')).toEqual({ width, height });
  expect(resolveDimensions(workflow, size, '9:16')).toEqual({ width: height, height: width });
});

it('preserves source rounding, area targets and small-image behavior', () => {
  expect(editDimensions(4000, 2000)).toEqual({ width: 4000, height: 1984 });
  expect(editDimensions(4000, 2000, 'edit-4mp')).toEqual({ width: 2912, height: 1440 });
  expect(editDimensions(50, 50)).toEqual({ width: 32, height: 32 });
  expect(editDimensions(48, 80)).toEqual({ width: 32, height: 64 });
  expect(() => editDimensions(31, 80)).toThrow('Choose an image at least 32 pixels');
  expect(() => resolveDimensions('image-to-image', 'edit-4mp', 'source')).toThrow(
    'Choose a source',
  );
});

it('removes duplicate dimension rows without rewriting the active preset', () => {
  expect(
    resolutionOptions('image-to-image', 'source', 'edit-9mp', { width: 512, height: 512 }, true),
  ).toEqual([{ label: '512 × 512', size: 'edit-9mp' }]);
  expect(
    resolutionOptions('image-to-image', 'source', 'edit-9mp', { width: 1024, height: 1024 }, true),
  ).toEqual([{ label: '1024 × 1024', size: 'edit-9mp' }]);
});

it('lists only user sizes', () => {
  expect(resolutionOptions('text-to-image', '16:9', 'image-768').map((p) => p.label)).toEqual([
    '864 × 480',
    '1344 × 768',
    '1920 × 1080',
    '2560 × 1440',
  ]);
});

it('starts all fresh workflows with the common baseline, leaving saved selections alone', () => {
  for (const workflow of [
    'text-to-image',
    'image-to-image',
    'text-to-video',
    'reference-to-video',
  ] as const)
    expect(emptyDraft(workflow).request.output.size).toBe(
      workflow.includes('video')
        ? '768p'
        : workflow === 'image-to-image'
          ? 'edit-9mp'
          : 'image-768',
    );
  expect(
    restoreDrafts({
      'text-to-image': { request: { output: { aspect: '16:9', size: '1mp' } } },
    })['text-to-image'].request.output.size,
  ).toBe('1mp');
});

it('keeps image-edit size through ordinary patches and draft restoration', () => {
  const request = patchGeneration(emptyDraft('image-to-image').request, {
    output: { aspect: 'source', size: 'edit-16mp' },
  });
  expect(patchGeneration(request, { prompt: 'edit' }).output).toEqual({
    aspect: 'source',
    size: 'edit-16mp',
  });
  expect(
    restoreDrafts({ 'image-to-image': { request, sourceJob: 'original' } })['image-to-image'],
  ).toMatchObject({
    sourceJob: 'original',
    request: { output: { aspect: 'source', size: 'edit-16mp' } },
  });
  expect(
    restoreDrafts({
      'text-to-video': { request: { output: { aspect: '9:16', size: 'future' } } },
    })['text-to-video'].request.output.size,
  ).toBe('future');
});
