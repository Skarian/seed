import {
  type Scenarios,
  long,
  older,
  first,
  mug,
  edit,
  has,
  film,
  filmPrompt,
  pair,
  start,
  note,
  pairKeep,
  judged,
  street,
  streetKeep,
  notes,
  omit,
} from './fixtures.js';
import { required } from './studio.js';
export const writing: Scenarios = {
  async 'fb: video, camera'(f) {
    const [, , v] = await long(f);
    return older(
      f,
      v,
      'slower camera and make it 8 seconds',
      /slow/i,
      /rain/i,
      (r) => r?.output.duration_seconds === 8,
    );
  },
  async 'fb: video, settings only'(f) {
    const [, , v] = await long(f);
    return older(
      f,
      v,
      'portrait please',
      /car/i,
      /rain/i,
      (r) => r?.output.aspect === '9:16' && r.output.duration_seconds === 5,
    );
  },
  async 'fb: text image, five versions back'(f) {
    const { a } = await first(f);
    let last = a,
      p = mug;
    for (const [said, from, to] of [
      ['add a candle', ' stands on', ' with a lit candle beside it stands on'],
      ['make the wall green', 'cream wall', 'green wall'],
      ['put a cat behind it', 'Soft daylight', 'A black cat sits behind the mug. Soft daylight'],
      [
        'make it raining outside',
        'Soft daylight from the left.',
        'Soft gray light from a rainy window on the left.',
      ],
    ] as const) {
      p = p.replace(from, to);
      const at = f.cards.findIndex((c) => c.id === last.id) + 1;
      const [n] = await f.past(
        `[Request ${at}](request:${last.id}) ${said}`,
        'text-to-image',
        [edit(last.id, p)],
        "I've updated the request. It's ready to review.",
      );
      last = required(n);
      await f.finish(last);
    }
    return older(f, a, 'bigger mug with some steam', /steam/i, /candle|green|\bcat\b|rain/i);
  },
  async 'fb: right after changing the newer one'(f) {
    const [, p] = await long(f);
    const n = f.cards.length;
    await f.ask('add a surfboard on the roof', { card: required(f.cards[n - 1]).id });
    return older(f, p, 'add a seagull', /gull/i, /stripe|surf/i);
  },
  async 'fb: wants something from the newer one'(f) {
    const [p1] = await long(f);
    const t = await f.ask(
      'give this one the same stripes as the last version, but keep the daylight',
      { card: p1.id },
    );
    const c = t.made[0],
      r = f.req(c);
    return [
      t,
      {
        one: t.made.length === 1,
        target: c?.based_on?.card_id === p1.id,
        content: has(r, /stripe/i),
        kept: !has(r, /\bat sunset/i),
      },
    ];
  },
  async 'fb: wants something from another request'(f) {
    const [, p] = await long(f);
    const t = await f.ask('put it in the same snowy field as the tree', { card: p.id });
    const c = t.made[0],
      r = f.req(c);
    return [
      t,
      {
        one: t.made.length === 1,
        content: has(r, /snow/i),
        kept: has(r, /car/i) && !has(r, /stripe/i),
      },
    ];
  },
  async 'fb: long film prompt'(f) {
    const [a, , , last] = await film(f);
    return older(
      f,
      required(a),
      'have the woman smile at the very end',
      /smil/i,
      /yellow|night|moon|\bdog\b/i,
      (r) =>
        required(r).prompt.length > filmPrompt.length * 0.85 &&
        has(r, /brass compass/i) &&
        has(r, /ferry horn/i) &&
        required(r).count === 2 &&
        required(r).output.duration_seconds === 15 &&
        !!last,
    );
  },
  async 'fb: long film prompt, middle version'(f) {
    const [, b] = await film(f);
    return older(
      f,
      required(b),
      'make the second shot closer on her hands',
      /hands/i,
      /night|moon|\bdog\b/i,
      (r) =>
        has(r, /yellow/i) &&
        has(r, /brass compass/i) &&
        required(r).prompt.length > filmPrompt.length * 0.85,
    );
  },
  async 'fb: sent while it works on something else'(f) {
    const [, p] = await long(f);
    const at = f.cards.findIndex((c) => c.id === p.id) + 1;
    const t = await f.ask('a flat illustration of a green boat', {}, () =>
      f.send(`add a seagull`, { card: p.id }),
    );
    const c = t.made.find((x) => x.based_on?.card_id === p.id),
      r = f.req(c);
    return [
      t,
      {
        one: at === 2 && t.made.length === 2,
        target: !!c,
        content: has(r, /gull/i),
        kept: !has(r, /stripe/i),
      },
    ];
  },
  async 'fb: unrelated new idea from the button'(f) {
    const [, p] = await long(f);
    const t = await f.ask(
      'forget this one, make a brand new edit of the tree photo with cherry blossoms instead',
      { card: p.id },
    );
    const r = f.req(t.made[0]);
    return [
      t,
      {
        one: t.made.length === 1,
        target: !t.made[0]?.based_on,
        content: has(r, /blossom/i) && !has(r, /\bcar\b/i),
      },
    ];
  },
  async 'q: handshake'(f) {
    await start(f, pair);
    const say = 'okay now have them shake hands';
    const { t } = await note(f, say);
    return judged(f, t, pair, [say], pairKeep, /shak|clasp|handshake/i, [/have them|okay now/i]);
  },
  async 'q: no, a normal amount'(f) {
    await start(f, street);
    const p = street.replace(
      'Slate roofs',
      'Deep snow buries the street and piles in towering drifts against the walls, and a heavy blizzard fills the air. Snow-covered slate roofs',
    );
    await start(f, p);
    const b = 'no, a normal amount of snow';
    const { t } = await note(f, b);
    return judged(f, t, p, [b], streetKeep, /snow/i, [
      /normal amount|normal|moderate|regular amount|towering|blizzard|buries/i,
    ]);
  },
  async 'q: five notes in a row'(f) {
    await start(f, pair);
    const says = [
      'have them shake hands',
      'make it evening',
      'her coat should be mustard yellow',
      'they are too close together',
      'i cant really see their faces',
    ];
    const t = await notes(f, says);
    return judged(f, t, pair, says, omit(pairKeep, 'raincoat', 'clock', 'tenpast'), /mustard/i, [
      /too close|can'?t (really )?see|should be|clearly visible|more visible/i,
    ]);
  },
  async 'q: less angry'(f) {
    const p = street.replace(
      'holding a wooden tray',
      'glaring at the camera with his jaw clenched and brows drawn low, holding a wooden tray',
    );
    await start(f, p);
    const say = 'he looks way too angry, just a little annoyed';
    const { t } = await note(f, say);
    return judged(f, t, p, [say], streetKeep, /baker/i, [
      /little annoyed|too angry|less angry|not angry|jaw clenched/i,
    ]);
  },
};
