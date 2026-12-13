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
const group = (state: ChatGroup['state'], cards: ChatCard[]): ChatGroup => ({
  id: 'group-1',
  state,
  cards,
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
    expect(requestStatus(chat(3), group('reviewing', [replaced]), replaced, older)).toBe(
      'replaced',
    );
    expect(statusOf('reviewing', [card('a', revision(1, 'denied'))])).toBe('denied');
    expect(statusOf('stopped', [card('a', revision(1, 'approved'))])).toBe('stopped');
    // Only a request the assistant is changing in its running turn waits for it.
    const editing = card('a', { ...revision(1, 'undecided'), run_id: 'turn' });
    const turn = { id: 'turn', role: 'assistant' as const, text: '', assets: [], created_at: '' };
    const thinking = { activity: 'thinking' as const, messages: [turn] };
    expect(statusOf('revising', [editing], thinking)).toBe('revising');
    expect(statusOf('revising', [card('b', revision(1, 'undecided'))], thinking)).toBeUndefined();
  });

  it('holds feedback while queued and after steering, but ignores past turns', () => {
    const cards = [card('a', revision(1, 'undecided'))];
    const feedback: ChatMessage = { ...message('m', '[Request 1](request:a)'), role: 'user' };
    const reply = message('reply', '');
    const status = (messages: ChatMessage[], queued: ChatMessage[] = []) =>
      statusOf('revising', cards, { activity: 'thinking', messages, queued });
    expect(status([reply], [feedback])).toBe('revising');
    expect(status([feedback, reply])).toBe('revising');
    expect(status([feedback, reply, message('next', '')])).toBeUndefined();
  });

  it('shows nothing while undecided or once jobs report their own state', () => {
    expect(statusOf('reviewing', [card('a', revision(1, 'undecided'))])).toBeUndefined();
    expect(statusOf('released', [card('a', revision(1, 'approved'))])).toBeUndefined();
    expect(statusOf('reviewing', [card('a', revision(1, 'approved', ['job-1']))])).toBeUndefined();
  });

  it('shows an approved request preparing, without waiting for the others', () => {
    const approved = card('a', revision(1, 'approved'));
    const others = [approved, card('b', revision(1, 'undecided'))];
    expect(statusOf('reviewing', others)).toBe('preparing');
  });

  it('offers to retry a request that could not start', () => {
    const failed = { ...revision(1, 'approved'), start_error: 'No worker accepted it.' };
    expect(statusOf('reviewing', [card('a', failed)])).toBe('refused');
  });
});
