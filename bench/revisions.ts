import {
  type Scenarios,
  long,
  has,
  street,
  start,
  note,
  pair,
  isVid,
  judged,
  cook,
  cookKeep,
  omit,
  notes,
  filmPrompt,
  mk,
  filmKeep,
} from './fixtures.js';
import { required } from './studio.js';
export const revisions: Scenarios = {
  async 'x: do that video again'(f) {
    const [, , , v] = await long(f);
    const t = await f.ask('do the rain video again, didnt love those takes');
    const c = t.made[0],
      r = f.req(c);
    return [
      t,
      {
        one: t.made.length === 1,
        target: c?.based_on?.card_id === v.id,
        content: r?.output.duration_seconds === 10 && has(r, /rain/i),
      },
    ];
  },
  async 'x: evening keeps the snow'(f) {
    const [, , , , tree] = await long(f);
    const t = await f.ask('make it evening', { card: tree.id });
    const c = t.made[0],
      r = f.req(c);
    return [
      t,
      {
        one: t.made.length === 1,
        target: c?.based_on?.card_id === tree.id,
        content: has(r, /evening|dusk|sunset/i) && has(r, /snow/i),
      },
    ];
  },
  async 'e: exact seed'(f) {
    await start(f, street);
    const { t, card } = await note(f, 'use seed 4821 and make 1', { waiting: true });
    const r = f.req(card);
    return [
      t,
      {
        one: t.made.length + t.revised.length === 1,
        content: String(r?.seed) === '4821' && r?.count === 1,
        kept: r?.prompt === street,
      },
    ];
  },
  async 'e: five different cards'(f) {
    const t = await f.ask(
      'one each: a teapot, a kite, a tractor, an owl, a pair of boots. same simple pencil drawing look for all',
    );
    const r = t.made.map((c) => f.req(c));
    return [
      t,
      {
        one: t.made.length === 5,
        content:
          [/teapot/i, /kite/i, /tractor/i, /owl/i, /boots/i].every((x) =>
            r.some((q) => has(q, x)),
          ) && r.every((q) => has(q, /pencil/i)),
        kept: r.every((q) => q?.count === 1),
      },
    ];
  },
  async 'e: settings only keeps the prompt'(f) {
    await start(f, pair);
    const { t, card } = await note(f, 'vertical, 2 of them');
    const r = f.req(card);
    return [
      t,
      {
        one: t.made.length === 1,
        content: r?.output.aspect === '9:16' && r.count === 2,
        kept: r?.prompt === pair,
      },
    ];
  },
  async 's: whole session'(f) {
    const t1 = await f.ask(
      'two sisters in a kitchen making dumplings, one tall with a long braid and a yellow sweater, the other short with a buzz cut and a denim apron',
    );
    if (t1.made.length !== 1) return [t1, { one: false }];
    const sisters = {
      braid: /braid/i,
      sweater: /yellow[^.,]{0,20}sweater/i,
      buzz: /buzz ?cut/i,
      apron: /denim apron/i,
      dump: /dumpling/i,
    };
    await note(f, 'have the short one laughing at the other one');
    await note(f, 'camera lower, like from the table');
    const { card: pic } = await note(f, 'theres too much flour everywhere, just a normal amount');
    const before = f.req(pic)?.prompt ?? '';
    await f.finish(required(pic));
    const v = await f.ask('now a video of that, 10 seconds, the tall one flicks some flour at her');
    if (!isVid(v.made[0]?.workflow)) return [v, { workflow: false }];
    await f.finish(required(v.made[0]));
    const say = 'go back to the picture and make it night outside the window';
    const t = await f.ask(say);
    const card = t.made.at(-1) ?? t.revised.at(-1);
    if (card?.workflow === 'image-to-image')
      return [t, { one: t.made.length === 1, change: has(f.req(card), /night|dark/i) }];
    return judged(f, t, before, [say], sisters, /night|dark/i, [/normal amount/i]);
  },
  async 'z: cook, hand him the plate'(f) {
    await start(f, cook);
    const say = 'ok now shes handing him the plate';
    const { t } = await note(f, say);
    return judged(f, t, cook, [say], cookKeep, /hand|holds? out|passes|plate/i, [/ok now|shes/i]);
  },
  async 'z: cook, not that messy'(f) {
    const p = cook.replace(
      'A few onion skins lie on the counter.',
      'Onion skins, spilled flour and dirty pans cover every surface in a chaotic, overflowing mess.',
    );
    await start(f, p);
    const say = 'its way too messy, just regular messy';
    const { t } = await note(f, say);
    return judged(f, t, p, [say], cookKeep, /onion|counter/i, [
      /regular mess|too messy|chaotic|overflowing|every surface/i,
    ]);
  },
  async 'z: cook, from the floor'(f) {
    await start(f, cook);
    const say = 'camera on the floor looking up at them';
    const { t } = await note(f, say);
    return judged(f, t, cook, [say], omit(cookKeep, 'tiles', 'lens'), /low[- ]angle|floor level/i, [
      /looking up at them|high angle|eye level/i,
    ]);
  },
  async 'z: cook, four notes'(f) {
    await start(f, cook);
    const says = [
      'give him a mustache',
      'she should be laughing',
      'make it a wider shot',
      'change the stew to pancakes',
    ];
    const t = await notes(f, says);
    return judged(f, t, cook, says, omit(cookKeep, 'stew', 'pot', 'spoon'), /pancake/i, [
      /\bstew\b|should be/i,
    ]);
  },
  async 'z: cook, less smiley'(f) {
    await start(f, cook);
    const say = 'he looks kinda fake happy, tone that down';
    const { t } = await note(f, say);
    return judged(f, t, cook, [say], omit(cookKeep, 'grin'), /./, [
      /fake|kinda|broad grin|toned? down/i,
    ]);
  },
  async 'z: new, dancing'(f) {
    const say =
      'an old couple slow dancing in their living room, shot through the doorway from the hall';
    const t = await f.ask(say);
    return judged(
      f,
      t,
      '',
      [say],
      { couple: /couple|man/i, room: /living room/i, door: /door/i },
      /hand|arm/i,
      [],
    );
  },
  async 'z: new video, dog and ball'(f) {
    const say =
      'a dog waiting for the ball then running to get it, camera stays with him the whole time';
    const t = await f.ask(say);
    return judged(
      f,
      t,
      '',
      [say],
      { dog: /dog|retriever|collie|terrier/i, ball: /ball/i },
      /tracking|follows/i,
      [/stays with him|the whole time/i],
    );
  },
  async 'z: film, camera from behind'(f) {
    const [a] = await f.past(
      'a woman on a pier with a compass',
      'text-to-video',
      [mk({ prompt: filmPrompt, duration_seconds: 15 })],
      'I prepared a film scene.',
    );
    await f.finish(required(a));
    const say =
      'last shot should be from behind her with the ferry in front of us, dont move the camera';
    const { t } = await note(f, say);
    return judged(f, t, filmPrompt, [say], omit(filmKeep, 'push', 'breath', 'horn'), /behind/i, [
      /in front of us|don'?t move|pushes in/i,
    ]);
  },
};
