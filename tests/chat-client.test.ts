// The Chat client's version floor and request card status, with synthetic chats.
import { describe, expect, it } from 'vitest';
import { QueryClient } from '@tanstack/react-query';
import type {
  ChatCard,
  ChatDetails,
  ChatGroup,
  ChatMessage,
  ChatRevision,
} from '../shared/contracts/chat.js';
import { accept, newer, patch } from '../web/chat-api.js';
import { requestStatus } from '../web/chat-cards.js';
import { emptyDraft } from '../web/drafts.js';

const message = (id: string, text: string): ChatMessage => ({
  id,
  role: 'assistant',
  text,
  assets: [],
  created_at: '2026-01-01T00:00:00Z',
});
const chat = (version: number, values: Partial<ChatDetails> = {}): ChatDetails => ({
  id: 'chat-1',
  title: 'Synthetic chat',
  mode: 'sfw',
  workflow: 'text-to-image',
  version,
  epoch: 0,
  reasoning: false,
  messages: [],
  groups: [],
  assets: [],
  activity: 'idle',
  error: null,
  created_at: '2026-01-01T00:00:00Z',
  updated_at: '2026-01-01T00:00:00Z',
  asset_manifest: [],
  jobs: [],
  accounting: [],
  ...values,
});

describe('chat version floor', () => {
  it('keeps the shown chat over an older read and takes a newer or equal one', () => {
    const shown = chat(5, { messages: [message('m1', 'Shown reply')] });
    expect(newer(shown, chat(4))).toBe(shown);
    const next = chat(6);
    expect(newer(shown, next)).toBe(next);
    const same = chat(5, { messages: [message('m1', 'Shown reply')] });
    expect(newer(shown, same)).toBe(same);
    expect(newer(undefined, shown)).toBe(shown);
  });

  it('never lets a delayed action reply replace a newer cached chat', () => {
    const client = new QueryClient();
    const key = ['chat', 'chat-1'];
    accept(client, chat(7, { activity: 'generating' }));
    accept(client, chat(6, { activity: 'idle' }));
    expect(client.getQueryData<ChatDetails>(key)).toMatchObject({
      version: 7,
      activity: 'generating',
    });
    accept(client, chat(8, { activity: 'idle' }));
    expect(client.getQueryData<ChatDetails>(key)).toMatchObject({ version: 8, activity: 'idle' });
  });

  it('applies stream events at or above the shown version and ignores older or malformed ones', () => {
    const shown = chat(5, { activity: 'thinking', messages: [message('m1', 'Hello')] });
    const event = (value: object) => JSON.stringify(value);
    expect(patch(shown, event({ version: 4, activity: 'idle', partial: 'Old' }))).toBeUndefined();
    expect(patch(shown, 'not json')).toBeUndefined();
    expect(patch(shown, event({ activity: 'idle' }))).toBeUndefined();
    expect(patch(shown, event({ version: '6', activity: 'idle' }))).toBeUndefined();

    const streaming = patch(shown, event({ version: 5, activity: 'thinking', partial: 'Wri' }));
    expect(streaming).toMatchObject({ version: 5, activity: 'thinking', partial: 'Wri' });

    const reply = message('m2', 'Written reply');
    const settled = patch(
      shown,
      event({ version: 6, activity: 'idle', partial: '', stream_message: reply }),
    );
    expect(settled).toMatchObject({ version: 6, activity: 'idle' });
    expect(settled?.messages.map((item) => item.text)).toEqual(['Hello', 'Written reply']);
    const unknown = patch(shown, event({ version: 6, activity: 'dancing' }));
    expect(unknown?.activity).toBe('thinking');
  });
});

const revision = (
  number: number,
  decision: ChatRevision['decision'],
  jobIds: string[] = [],
): ChatRevision => ({
  number,
  request: emptyDraft('text-to-image').request,
  notes: {},
  decision,
  job_ids: jobIds,
});
const card = (id: string, ...revisions: ChatRevision[]): ChatCard => ({
  id,
  workflow: 'text-to-image',
  revisions,
});
const group = (state: ChatGroup['state'], cards: ChatCard[], error?: string): ChatGroup => ({
  id: 'group-1',
  workflow: 'text-to-image',
  state,
  cards,
  ...(error ? { submission_error: error } : {}),
});
/** The status of the latest revision of `cards[0]` in a group. */
function statusOf(state: ChatGroup['state'], cards: ChatCard[], values: Partial<ChatDetails> = {}) {
  const [first] = cards;
  const latest = first?.revisions.at(-1);
  if (!first || !latest) throw Error('A card needs a revision.');
  return requestStatus(chat(3, values), group(state, cards), first, latest);
}

describe('request card status', () => {
  it('labels replaced, denied, stopped and revising requests', () => {
    const replaced = card('a', revision(1, 'undecided'), revision(2, 'undecided'));
    const [older] = replaced.revisions;
    if (!older) throw Error('Missing revision.');
    expect(requestStatus(chat(3), group('reviewing', [replaced]), replaced, older)).toEqual({
      label: 'Replaced',
    });
    expect(statusOf('reviewing', [card('a', revision(1, 'denied'))])).toEqual({ label: 'Denied' });
    expect(statusOf('stopped', [card('a', revision(1, 'approved'))])).toEqual({
      label: 'Stopped',
    });
    expect(statusOf('revising', [card('a', revision(1, 'approved'))])).toEqual({
      label: 'Revising…',
    });
  });

  it('shows nothing while undecided or once jobs report their own state', () => {
    expect(statusOf('reviewing', [card('a', revision(1, 'undecided'))])).toBeUndefined();
    expect(statusOf('released', [card('a', revision(1, 'approved'))])).toBeUndefined();
    expect(statusOf('reviewing', [card('a', revision(1, 'approved', ['job-1']))])).toBeUndefined();
  });

  it('shows preparing, then waits for the other decisions and points at the next request', () => {
    const approved = card('a', revision(1, 'approved'));
    expect(statusOf('reviewing', [approved], { activity: 'preparing' })).toEqual({
      label: 'Preparing…',
    });
    const second = card('b', revision(1, 'undecided'));
    const third = card('c', revision(1, 'undecided'));
    expect(statusOf('reviewing', [approved, second])).toEqual({
      label: 'Waiting for 1 other decision',
      next: second,
    });
    expect(statusOf('reviewing', [approved, second, third])).toMatchObject({
      label: 'Waiting for 2 other decisions',
      next: second,
    });
  });

  it('offers to retry a request that could not start, naming one or all approved requests', () => {
    const approved = card('a', revision(1, 'approved'));
    expect(statusOf('reviewing', [approved, card('b', revision(1, 'denied'))])).toEqual({
      label: 'Couldn’t start',
      error: 'These approved requests did not start. Retry to continue.',
      retry: 'Retry start',
    });
    const both = [approved, card('b', revision(1, 'approved'))];
    const [first] = both;
    const latest = first?.revisions[0];
    if (!first || !latest) throw Error('Missing revision.');
    expect(
      requestStatus(chat(3), group('reviewing', both, 'No worker accepted it.'), first, latest),
    ).toEqual({
      label: 'Couldn’t start',
      error: 'No worker accepted it.',
      retry: 'Retry approved requests',
    });
  });
});
