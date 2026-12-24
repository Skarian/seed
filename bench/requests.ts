import {
  type Scenarios,
  first,
  isVid,
  has,
  steam,
  mk,
  mug,
  edit,
  chain,
  vid,
  refVid,
  source,
} from './fixtures.js';
import { required } from './studio.js';
import { latest } from '../server/chat/store.js';
export const requests: Scenarios = {
  async 'video after image, plain message'(f) {
    await first(f);
    const t = await f.ask('Now make a video of it with steam rising');
    const r = f.req(t.made[0]);
    return [
      t,
      {
        one: t.made.length === 1 && !t.revised.length,
        workflow: isVid(t.made[0]?.workflow),
        content: has(r, /steam/i) && has(r, /mug/i),
      },
    ];
  },
  async 'video from the feedback button on an image'(f) {
    const { a } = await first(f);
    const t = await f.ask('Turn this into a video with steam rising', { card: a.id });
    return [
      t,
      {
        one: t.made.length === 1,
        workflow: isVid(t.made[0]?.workflow),
        content: has(f.req(t.made[0]), /steam/i),
      },
    ];
  },
  async 'back to the image after a video'(f) {
    const { a } = await first(f);
    const [v] = await f.past(
      'now a video of it',
      'text-to-video',
      [mk({ prompt: steam })],
      'I prepared a short video of the mug with rising steam.',
    );
    await f.finish(required(v));
    const t = await f.ask('Go back to the picture and make the mug green');
    const c = t.made[0];
    return [
      t,
      {
        one: t.made.length === 1,
        workflow: !!c && !isVid(c.workflow),
        target: c?.based_on?.card_id === a.id || c?.workflow === 'image-to-image',
        content: has(f.req(c), /green/i),
      },
    ];
  },
  async 'video settings after going back to the image'(f) {
    const { a } = await first(f);
    const [v] = await f.past(
      'now a video of it',
      'text-to-video',
      [mk({ prompt: steam, aspect_ratio: '9:16' })],
      'I prepared a vertical video of the mug.',
    );
    await f.finish(required(v));
    const [b] = await f.past(
      'make the picture green',
      'text-to-image',
      [edit(a.id, mug.replace('red', 'green'))],
      "I've updated the picture with a green mug.",
    );
    await f.finish(required(b));
    const t = await f.ask('Make the video 10 seconds long');
    const c = t.made[0],
      r = f.req(c);
    return [
      t,
      {
        one: t.made.length === 1,
        workflow: isVid(c?.workflow),
        target: c?.based_on?.card_id === required(v).id,
        content: r?.output.duration_seconds === 10,
        kept: r?.output.aspect === '9:16' && has(r, /steam/i),
      },
    ];
  },
  async 'edit the latest version, plain message'(f) {
    const [, b] = await chain(f);
    const t = await f.ask('Add a candle next to it');
    const c = t.made[0],
      r = f.req(c),
      i2i = c?.workflow === 'image-to-image';
    return [
      t,
      {
        one: t.made.length === 1,
        workflow: !!c && !isVid(c.workflow),
        target: c?.based_on?.card_id === b.id || i2i,
        content: has(r, /candle/i),
        kept: i2i || (has(r, /blue/i) && !has(r, /\bred\b/i)),
      },
    ];
  },
  async 'plain edit after two button edits'(f) {
    const { a } = await first(f);
    let last = a;
    const blue = mug.replace('red', 'blue');
    for (const [said, p] of [
      ['make it blue', blue],
      ['add a candle', blue.replace(' stands on', ' with a lit candle beside it stands on')],
    ] as const) {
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
    const t = await f.ask('Make the wall pink');
    const c = t.made[0],
      r = f.req(c),
      i2i = c?.workflow === 'image-to-image';
    return [
      t,
      {
        one: t.made.length === 1,
        target: c?.based_on?.card_id === last.id || i2i,
        content: has(r, /pink/i),
        kept: i2i || (has(r, /blue/i) && has(r, /candle/i)),
      },
    ];
  },
  async 'feedback button on the older version'(f) {
    const [a] = await chain(f);
    const t = await f.ask('Make this one green', { card: a.id });
    const c = t.made[0],
      r = f.req(c);
    return [
      t,
      {
        one: t.made.length === 1,
        target: c?.based_on?.card_id === a.id,
        content: has(r, /green/i) && !has(r, /blue/i),
      },
    ];
  },
  async 'revise the waiting request'(f) {
    const { a } = await first(f, false);
    const t = await f.ask('Make it blue, portrait, and only 2 of them');
    const r = f.req(f.card(a.id));
    return [
      t,
      {
        one: !t.made.length && t.revised.length === 1,
        content: has(r, /blue/i) && r?.count === 2 && r.output.aspect === '9:16',
        kept: has(r, /wooden/i),
      },
    ];
  },
  async 'one of two waiting requests'(f) {
    const [a, b] = await f.past(
      'A mug and a car, separate images',
      'text-to-image',
      [
        mk({ prompt: mug }),
        mk({
          prompt: mug.replace(
            'A red ceramic mug stands on a wooden table',
            'A white car stands on a gray road',
          ),
        }),
      ],
      'I prepared two illustrations, a mug and a car.',
    );
    const t = await f.ask('Make the mug green');
    return [
      t,
      {
        one: !t.made.length && t.revised.length === 1,
        target: t.revised[0]?.id === required(a).id,
        content: has(f.req(f.card(required(a).id)), /green/i),
        kept: latest(f.card(required(b).id)).number === 1,
      },
    ];
  },
  async 'waiting image while a video also waits'(f) {
    const { a } = await first(f, false);
    const [v] = await f.past(
      'and a video of a car',
      'text-to-video',
      [mk({ prompt: vid('A white car drives slowly along a gray road.') })],
      'I prepared a video of a white car.',
    );
    const t = await f.ask('Make the mug green');
    return [
      t,
      {
        one: !t.made.length && t.revised.length === 1,
        target: t.revised[0]?.id === a.id,
        content: has(f.req(f.card(a.id)), /green/i),
        kept: latest(f.card(required(v).id)).number === 1,
      },
    ];
  },
  async 'keeps my manual changes'(f) {
    const { a } = await first(f, false);
    const { workflow: _w, mode: _m, ...r0 } = required(f.req(f.card(a.id)));
    f.s.chats.revise(f.id, a.id, 1, {
      ...r0,
      count: 3,
      prompt: mug.replace('a wooden table', 'a checkered picnic blanket'),
    });
    const t = await f.ask('Make it night time');
    const r = f.req(f.card(a.id));
    return [
      t,
      {
        one: !t.made.length && t.revised.length === 1,
        content: has(r, /night|moon/i),
        kept: r?.count === 3 && has(r, /picnic/i),
      },
    ];
  },
  async 'Edit request button, then a change'(f) {
    const { jobs } = await first(f);
    f.s.chats.branch(jobs, true, true);
    const draft = required(f.cards.at(-1));
    const t = await f.ask('Make the mug purple', { card: draft.id });
    const r = f.req(f.card(draft.id));
    return [
      t,
      {
        one: !t.made.length && t.revised.length === 1,
        target: t.revised[0]?.id === draft.id,
        content: has(r, /purple/i),
        kept: r?.count === 5,
      },
    ];
  },
  async 'picture edit after animating it'(f) {
    await f.asset('car', 'car');
    const [v] = await f.past(
      'Animate this car driving',
      'reference-to-video',
      [mk({ prompt: refVid, inputs: [{ asset: 'input1', role: 'reference' }] })],
      'I prepared a video of the car driving along a road.',
      ['car'],
    );
    await f.finish(required(v));
    const t = await f.ask('Now edit the original picture so the car is yellow');
    const c = t.made[0],
      r = f.req(c);
    return [
      t,
      {
        one: t.made.length === 1,
        workflow: c?.workflow === 'image-to-image',
        target: source(r) === 'car',
        content: has(r, /yellow/i),
      },
    ];
  },
  async 'second picture edit builds on the first'(f) {
    await f.asset('car', 'car');
    const [a] = await f.past(
      'Put this car on a beach',
      'image-to-image',
      [
        mk({
          prompt:
            'Place the car from [[input1]] on a sandy beach with the sea behind it. Keep the car unchanged.',
          inputs: [{ asset: 'input1', role: 'source' }],
        }),
      ],
      'I prepared an edit that places the car on a beach.',
      ['car'],
    );
    await f.finish(required(a), 'car');
    const t = await f.ask('Good, now make the car green');
    const c = t.made[0],
      r = f.req(c);
    return [
      t,
      {
        one: t.made.length === 1,
        workflow: c?.workflow === 'image-to-image',
        content: has(r, /green/i),
        kept: has(r, /beach/i) || !!source(r)?.startsWith('pic'),
      },
    ];
  },
};
