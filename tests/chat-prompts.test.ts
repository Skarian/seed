import { expect, it } from 'vitest';
import { createHash } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import {
  workflowGuide,
  chatPromptSnapshot,
  initializeChatPrompts,
  CHAT_PROMPT_VERSION,
} from '../server/chat/prompts.js';
import { resolvePaths } from '../server/core/storage.js';
import { tempRoots } from './chat-fixture.js';

const temp = tempRoots('prompts');
const fixture = () => resolvePaths(temp());
const hash = (text: string) =>
  createHash('sha256').update(text.replace(/\r\n/g, '\n')).digest('hex');

it('upgrades a recorded old default but preserves an edited guide', () => {
  const paths = fixture(),
    directory = initializeChatPrompts(paths),
    file = path.join(directory, 'animate-an-image.md');
  const prior = 'An older exact default\n';
  writeFileSync(file, prior);
  writeFileSync(
    path.join(directory, '.seed-defaults.json'),
    JSON.stringify({ defaults: { 'animate-an-image.md': hash(prior) } }),
  );
  initializeChatPrompts(paths);
  expect(readFileSync(file, 'utf8')).toContain('Full-reference format:');
  const custom = 'My intentional custom reference guide';
  writeFileSync(file, custom);
  initializeChatPrompts(paths);
  initializeChatPrompts(paths);
  expect(readFileSync(file, 'utf8')).toBe(custom);
  expect(chatPromptSnapshot(paths, 'sfw', 'reference-to-video').system).toContain(custom);
});

it('does not replace unknown local prompts when migration metadata is damaged', () => {
  const paths = fixture(),
    directory = initializeChatPrompts(paths),
    file = path.join(directory, 'animate-an-image.md');
  writeFileSync(file, 'A customized starting-image guide');
  writeFileSync(path.join(directory, '.seed-defaults.json'), '{broken');
  initializeChatPrompts(paths);
  expect(readFileSync(file, 'utf8')).toBe('A customized starting-image guide');
  const snapshot = chatPromptSnapshot(paths, 'sfw', 'reference-to-video');
  expect(snapshot.system).toContain('Only images can be first or last frames');
  expect(snapshot.system).toContain('correct the reported field and create again');
});

it('hashes the effective system and changes when editable instructions change', () => {
  const paths = fixture(),
    first = chatPromptSnapshot(paths, 'sfw', 'text-to-image');
  const expected = createHash('sha256')
    .update(
      JSON.stringify({
        version: first.version,
        system: first.system,
        summarySystem: first.summarySystem,
      }),
    )
    .digest('hex');
  expect(first.hash).toBe(expected);
  writeFileSync(
    path.join(paths.config, 'prompting', 'chat/standard.md'),
    'Custom creative direction',
  );
  expect(chatPromptSnapshot(paths, 'sfw', 'text-to-image').hash).not.toBe(first.hash);
});

it('makes request-editor resolution ownership an authoritative application rule', () => {
  const paths = fixture();
  initializeChatPrompts(paths);
  writeFileSync(
    path.join(paths.config, 'prompting', 'chat/standard.md'),
    'Local instructions: always send size when preparing a request.',
  );
  for (const workflow of [
    'text-to-image',
    'image-to-image',
    'text-to-video',
    'reference-to-video',
  ] as const) {
    const snapshot = chatPromptSnapshot(paths, 'sfw', workflow);
    const rules = snapshot.system.split(
      'Current application rules (these take precedence over conflicting editable guidance):',
    )[1]!;
    expect(rules).toContain('Never send size in a tool call');
    expect(rules).toContain('independently of remembered Generate selections');
    expect(rules).toContain('Editing a request preserves its manual resolution');
    expect(snapshot.version).toBe(CHAT_PROMPT_VERSION);
  }
});

it('loads the shared base guide before the mode guide', () => {
  const paths = fixture(),
    system = chatPromptSnapshot(paths, 'sfw', 'text-to-image').system;
  const base = system.indexOf("You are the user's creative partner in Seed"),
    mode = system.indexOf('This is a Standard chat.');
  expect(base).toBe(0);
  expect(mode).toBeGreaterThan(base);
  expect(system.indexOf('Current application rules')).toBeGreaterThan(mode);
  expect(system).toContain('Feedback is direction, not prompt text.');
});

it('checks the optional MiniMax guide only when loading an edit', () => {
  const paths = fixture(),
    directory = initializeChatPrompts(paths);
  const edit = chatPromptSnapshot(paths, 'sfw', 'image-to-image');
  expect(edit.system).toContain('expanded_caption');
  expect(edit.system).toContain('[[input_handle]]');
  writeFileSync(path.join(directory, 'minimax-h3-image-edit.txt'), 'wrong revision');
  expect(() => workflowGuide(paths, 'image-to-image')).toThrow('pinned MiniMax guide');
  expect(() => chatPromptSnapshot(paths, 'sfw', 'image-to-image')).toThrow('pinned MiniMax guide');
  expect(chatPromptSnapshot(paths, 'sfw', 'text-to-image').system).not.toContain(
    'expanded_caption',
  );
});
