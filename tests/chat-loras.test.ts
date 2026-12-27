import { writeFileSync } from 'node:fs';
import path from 'node:path';
import { expect, it } from 'vitest';
import { loraCatalog } from '../server/chat/loras.js';
import { requestSaver } from '../server/chat/request-actions.js';
import { allCards, latest } from '../server/chat/store.js';
import { withChats } from './chat-fixture.js';
import { loraEntry } from './local-fixture.js';

it('says which requests each LoRA works in, and refuses one that does not fit', () =>
  withChats(({ chats, store, paths }) => {
    const entries = ['edit', 'image', 'ref', 'fl'].map((route, i) =>
      loraEntry(route, route, String(i)),
    );
    writeFileSync(path.join(paths.config, 'loras.json'), JSON.stringify(entries));
    expect(loraCatalog(store, 'sfw').map((l) => [l.id, l.works_in])).toEqual([
      ['edit', 'image-to-image'],
      ['image', 'text-to-image'],
      ['ref', expect.stringContaining('role reference')],
      ['fl', expect.stringContaining('text-to-video')],
    ]);
    const chat = chats.create('sfw');
    const save = requestSaver(store, { id: chat.id, epoch: chat.epoch, runId: 'run' }, []);
    const pick = (id: string) => {
      const entry = store.readyLoras('sfw').find((l) => l.id === id);
      return { id, revision: entry?.revision ?? '', scale: 1 };
    };
    const create = (...ids: string[]) =>
      save('call', 'create', 'text-to-video', {
        prompt: 'A synthetic lake.',
        loras: ids.map(pick),
      });
    expect(() => create('ref')).toThrow(/works in reference-to-video.*\bfl\b/);
    expect(() => create('invented')).toThrow('invented is not in available_loras.');
    expect(create('fl')).toMatchObject({ saved: true });
    // A selection that stops fitting is left out of an edit, which says so.
    const current = store.get(chat.id),
      card = allCards(current)[0];
    expect.assert(card);
    writeFileSync(
      path.join(paths.config, 'loras.json'),
      JSON.stringify(entries.filter((entry) => entry.route !== 'fl')),
    );
    const edited = save('call', 'edit', 'text-to-video', {
      request_id: card.id,
      duration_seconds: 6,
    });
    expect(edited.loras_removed).toContain('fl');
    expect(latest(allCards(store.get(chat.id))[0]!).request.loras).toEqual([]);
  }));
