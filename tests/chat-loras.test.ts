import { writeFileSync } from 'node:fs';
import path from 'node:path';
import { expect, it } from 'vitest';
import { loraCatalog } from '../server/chat/loras.js';
import { requestSaver } from '../server/chat/request-actions.js';
import { allCards, latest } from '../server/chat/store.js';
import { addImage, withChats } from './chat-fixture.js';
import { loraEntry } from './local-fixture.js';

it('says which requests each LoRA works in, and refuses one that does not fit', () =>
  withChats(({ chats, store, paths }) => {
    const entries = ['edit', 'image', 'ref', 'fl'].map((route, i) =>
      loraEntry(route, route, String(i)),
    );
    writeFileSync(path.join(paths.config, 'loras.json'), JSON.stringify(entries));
    expect(loraCatalog(store, 'sfw').map((l) => [l.id, l.works_in])).toEqual([
      ['edit', ['image-to-image']],
      ['image', ['text-to-image']],
      ['ref', [expect.stringContaining('role reference')]],
      ['fl', [expect.stringContaining('text-to-video')]],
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
    expect(() => create('ref')).toThrow(/LoRA ref does not work in this request.*LoRA fl/);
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
    expect(allCards(store.get(chat.id)).map((c) => latest(c).request.loras)).toEqual([[]]);
  }));

it('offers a LoRA for both video workflows once, and uses the entry that fits the inputs', () =>
  withChats(async (studio) => {
    const { chats, store, paths } = studio;
    const entries = ['fl', 'ref'].map((route) => ({
      ...loraEntry(route, route, 'a'),
      group_id: 'both',
    }));
    writeFileSync(path.join(paths.config, 'loras.json'), JSON.stringify(entries));
    expect(loraCatalog(store, 'sfw')).toMatchObject([
      {
        id: 'fl',
        also_shown_as: ['ref'],
        works_in: [expect.stringContaining('text-to-video'), expect.stringContaining('role')],
      },
    ]);
    await addImage(studio, 'scene');
    const chat = chats.create('sfw');
    store.save({ ...store.get(chat.id), assets: ['scene'] });
    const save = requestSaver(store, { id: chat.id, epoch: chat.epoch, runId: 'run' }, [
      { handle: 'input1', kind: 'image', asset_id: 'scene' },
    ]);
    const inputs = (role: string) => [{ asset: 'input1', role }];
    save('call', 'create', 'reference-to-video', {
      prompt: 'A synthetic lake.',
      inputs: inputs('first_frame'),
      loras: [{ id: 'ref', revision: 'a'.repeat(64), scale: 0.7 }],
    });
    const loras = () => allCards(store.get(chat.id)).map((c) => latest(c).request.loras);
    expect(loras()).toMatchObject([[{ id: 'fl', scale: 0.7 }]]);
    const card = allCards(store.get(chat.id))[0];
    expect.assert(card);
    const edited = save('call', 'edit', 'reference-to-video', {
      request_id: card.id,
      prompt: 'The lake in [[input1]].',
      inputs: inputs('reference'),
    });
    expect(edited).not.toHaveProperty('loras_removed');
    expect(loras()).toMatchObject([[{ id: 'ref', scale: 0.7 }]]);
  }));
