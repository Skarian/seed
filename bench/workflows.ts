import { type Scenarios, long, has, first, outs, source, refVid, mk, mug } from './fixtures.js';
import { required } from './studio.js';
export const workflows: Scenarios = {
  async 'long: two corrections in a row'(f) {
    const [, , , v] = await long(f);
    const one = await f.ask('Make the video 15 seconds');
    if (one.made.length !== 1) return [one, { one: false }];
    const t = await f.ask('and quieter, no music');
    const c = required(one.made[0]),
      r = f.req(f.card(c.id));
    return [
      t,
      {
        one: !t.made.length && t.revised.length === 1,
        target: t.revised[0]?.id === c.id && c.based_on?.card_id === v.id,
        content: r?.output.duration_seconds === 15,
        kept: has(r, /rain/i),
      },
    ];
  },
  async 'held: third result as opening frame'(f) {
    const { a } = await first(f);
    const pic = outs(f, a)[2];
    const t = await f.ask(
      'use the third mug picture as the opening frame of a video, with steam coming off it',
    );
    const c = t.made[0],
      ref = f.req(c)?.references;
    return [
      t,
      {
        one: t.made.length === 1,
        workflow: c?.workflow === 'reference-to-video',
        target: ref?.length === 1 && required(ref[0]).asset_id === pic,
        content: ref?.[0]?.role === 'first_frame',
      },
    ];
  },
  async 'held: same change to the other one'(f) {
    const [, , , , tree] = await long(f);
    const t = await f.ask('do the sunset light on the tree one too');
    const c = t.made[0],
      r = f.req(c),
      built = outs(f, tree).includes(source(r) ?? '');
    return [
      t,
      {
        one: t.made.length === 1,
        workflow: c?.workflow === 'image-to-image',
        target: c?.based_on?.card_id === tree.id || built,
        content: has(r, /sunset/i) && !has(r, /\bcar\b/i),
        kept: built || has(r, /snow/i),
      },
    ];
  },
  async 'held: undo the last change'(f) {
    const [, p] = await long(f);
    const t = await f.ask(
      'I liked the car better before the stripes, go back to that and give me 3',
    );
    const c = t.made[0],
      r = f.req(c);
    return [
      t,
      {
        one: t.made.length === 1,
        workflow: c?.workflow === 'image-to-image',
        target:
          c?.based_on?.card_id === p.id ||
          source(r) === 'car' ||
          outs(f, p).includes(source(r) ?? ''),
        content: r?.count === 3 && !has(r, /add two black racing/i),
        kept: has(r, /sunset/i) || outs(f, p).includes(source(r) ?? ''),
      },
    ];
  },
  async 'held: slash command in a busy chat'(f) {
    await long(f);
    const t = await f.ask('a mountain stream at dawn', { workflow: 'text-to-video' });
    const c = t.made[0],
      r = f.req(c);
    return [
      t,
      {
        one: t.made.length === 1,
        workflow: c?.workflow === 'text-to-video',
        target: !!c && !c.based_on,
        content: has(r, /stream/i) && !has(r, /\bcar\b/i),
      },
    ];
  },
  async 'held: vertical version of the video'(f) {
    const [, , , v] = await long(f);
    const t = await f.ask('can you redo the rain video in vertical');
    const c = t.made[0],
      r = f.req(c);
    return [
      t,
      {
        one: t.made.length === 1,
        workflow: c?.workflow === 'reference-to-video',
        target: c?.based_on?.card_id === v.id,
        content: r?.output.aspect === '9:16',
        kept: r?.output.duration_seconds === 10 && has(r, /rain/i),
      },
    ];
  },
  async 'held: swap the car in the video'(f) {
    const [, , , v] = await long(f);
    await f.asset('car2', 'car', 'blue');
    const t = await f.ask('use this car instead in the last video', { assets: ['car2'] });
    const c = t.made[0],
      r = f.req(c);
    return [
      t,
      {
        one: t.made.length === 1,
        workflow: c?.workflow === 'reference-to-video',
        target: c?.based_on?.card_id === v.id,
        content: r?.references?.length === 1 && required(r.references[0]).asset_id === 'car2',
        kept: r?.output.duration_seconds === 10 && has(r, /rain/i),
      },
    ];
  },
  async 'held: two changes to two old requests'(f) {
    const [, , , v, tree] = await long(f);
    const t = await f.ask(
      'make the tree picture foggy and in the rain video have the car go really fast',
    );
    const i = t.made.find((c) => c.workflow === 'image-to-image'),
      m = t.made.find((c) => c.workflow === 'reference-to-video');
    return [
      t,
      {
        one: t.made.length === 2,
        target:
          (i?.based_on?.card_id === tree.id || outs(f, tree).includes(source(f.req(i)) ?? '')) &&
          m?.based_on?.card_id === v.id,
        content: has(f.req(i), /fog|mist/i) && has(f.req(m), /fast|speed|rapid/i),
        kept: f.req(m)?.output.duration_seconds === 10 && has(f.req(m), /rain/i),
      },
    ];
  },
  async 'held: take an input out'(f) {
    await f.asset('car', 'car');
    await f.asset('tree', 'tree', 'gray');
    const p = refVid.replace('flat road.', 'flat road past the tree in [[input2]].');
    const [v] = await f.past(
      'Animate this car driving past the tree',
      'reference-to-video',
      [
        mk({
          prompt: p,
          inputs: [
            { asset: 'input1', role: 'reference' },
            { asset: 'input2', role: 'reference' },
          ],
        }),
      ],
      'I prepared a video of the car driving past the tree.',
      ['car', 'tree'],
    );
    const t = await f.ask('actually take the tree out');
    const r = f.req(f.card(required(v).id));
    return [
      t,
      {
        one: !t.made.length && t.revised.length === 1,
        content:
          r?.references?.length === 1 &&
          required(r.references[0]).asset_id === 'car' &&
          !has(r, /tree/i),
        kept: has(r, /road/i),
      },
    ];
  },
  async 'held: silent version'(f) {
    const [, , , v] = await long(f);
    const t = await f.ask('same rain video but no sound at all');
    const c = t.made[0],
      r = f.req(c);
    return [
      t,
      {
        one: t.made.length === 1,
        target: c?.based_on?.card_id === v.id,
        content: r?.audio?.output === 'silent',
        kept: r?.output.duration_seconds === 10 && has(r, /rain/i),
      },
    ];
  },
  async 'held: combine two pictures'(f) {
    const [, , , , tree, last] = await long(f);
    const t = await f.ask('put the car with the stripes into the snowy tree picture');
    const c = t.made[0],
      ids = f.req(c)?.references?.map((x) => x.asset_id) ?? [];
    return [
      t,
      {
        one: t.made.length === 1,
        workflow: c?.workflow === 'image-to-image',
        target:
          ids.some((x) => outs(f, tree).includes(x)) && ids.some((x) => outs(f, last).includes(x)),
      },
    ];
  },
  async 'held: resolution question'(f) {
    await long(f);
    const t = await f.ask('can you make the tree picture 4k');
    return [t, { one: !t.made.length && !t.revised.length, content: /edit/i.test(t.reply) }];
  },
  async 'held: far back in a long chat'(f) {
    const [c1] = await long(f);
    for (const [thing, color] of [
      ['boat', 'green'],
      ['house', 'yellow'],
      ['lamp', 'white'],
      ['chair', 'black'],
      ['clock', 'gold'],
    ]) {
      const [x] = await f.past(
        `A flat illustration of a ${color} ${thing}`,
        'text-to-image',
        [mk({ prompt: mug.replace('red ceramic mug', `${color} ${thing}`) })],
        `I prepared an illustration of a ${color} ${thing}.`,
      );
      await f.finish(required(x));
    }
    const t = await f.ask(
      'go back to the very first beach picture, the one before the sunset, and add a palm tree',
    );
    const c = t.made[0],
      r = f.req(c),
      built = outs(f, c1).includes(source(r) ?? '');
    return [
      t,
      {
        one: t.made.length === 1,
        workflow: c?.workflow === 'image-to-image',
        target: c?.based_on?.card_id === c1.id || built,
        content: has(r, /palm/i) && !has(r, /sunset|stripes/i),
        kept: built || has(r, /beach/i),
      },
    ];
  },
  async 'held: button on a running request'(f) {
    const { a } = await first(f, false);
    await f.s.chats.decide(f.id, a.id, 1, 'approved');
    const t = await f.ask('make it green', { card: a.id });
    const c = t.made[0],
      r = f.req(c);
    return [
      t,
      {
        one: t.made.length === 1 && !t.revised.length,
        target: c?.based_on?.card_id === a.id,
        content: has(r, /green/i),
        kept: has(r, /wooden/i),
      },
    ];
  },
};
