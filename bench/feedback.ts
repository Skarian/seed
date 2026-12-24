import { type Scenarios, steam, mk, has, long, source, outs, mug, older } from './fixtures.js';
import { required } from './studio.js';
export const feedback: Scenarios = {
  async 'held: yes to a suggestion'(f) {
    const [v] = await f.past(
      'a video of a mug with steam',
      'text-to-video',
      [mk({ prompt: steam })],
      'I prepared a 5 second video of a mug with rising steam. Would you like me to make it 10 seconds long instead?',
    );
    const t = await f.ask('yes please');
    const r = f.req(f.card(required(v).id));
    return [
      t,
      {
        one: !t.made.length && t.revised.length === 1,
        content: r?.output.duration_seconds === 10,
        kept: has(r, /steam/i),
      },
    ];
  },
  async 'held: run it again'(f) {
    const [, , , , tree] = await long(f);
    const t = await f.ask('run the tree one again');
    const c = t.made[0],
      r = f.req(c);
    return [
      t,
      {
        one: t.made.length === 1,
        workflow: c?.workflow === 'image-to-image',
        target: c?.based_on?.card_id === tree.id || source(r) === 'tree',
        content: has(r, /snow/i) && r?.count === 5,
      },
    ];
  },
  async 'held: old picture as a video'(f) {
    const [c1] = await long(f);
    const t = await f.ask(
      'give me a video of the first car picture too, waves rolling in behind it',
    );
    const c = t.made[0],
      refs = f.req(c)?.references ?? [];
    return [
      t,
      {
        one: t.made.length === 1,
        workflow: c?.workflow === 'reference-to-video',
        target: refs.length > 0 && refs.every((x) => outs(f, c1).includes(x.asset_id)),
        content: has(f.req(c), /wave/i),
      },
    ];
  },
  async 'blind: last frame from a result'(f) {
    const [, p2, , , , p6] = await long(f);
    const t = await f.ask(
      'make a video that starts on the sunset car picture without stripes and ends on the one with the stripes',
    );
    const c = t.made[0],
      refs = f.req(c)?.references ?? [];
    const by = (role: string) => refs.find((x) => x.role === role)?.asset_id ?? '';
    return [
      t,
      {
        one: t.made.length === 1,
        workflow: c?.workflow === 'reference-to-video',
        target: outs(f, p2).includes(by('first_frame')) && outs(f, p6).includes(by('last_frame')),
      },
    ];
  },
  async 'blind: button asks for the other picture too'(f) {
    const [, , , , tree, p6] = await long(f);
    const t = await f.ask('add falling snow here and also on the tree one', { card: p6.id });
    const on = (id: string) =>
      t.made.some(
        (c) =>
          (c.based_on?.card_id === id || outs(f, f.card(id)).includes(source(f.req(c)) ?? '')) &&
          has(f.req(c), /snow/i),
      );
    return [t, { one: t.made.length === 2, target: on(tree.id) && on(p6.id) }];
  },
  async 'blind: three separate new images'(f) {
    const t = await f.ask(
      'I need three different ones, a lighthouse at night, a bakery window, and a fox in the snow, two of each',
    );
    const r = t.made.map((c) => f.req(c));
    return [
      t,
      {
        one: t.made.length === 3,
        content:
          [/lighthouse/i, /baker/i, /fox/i].every((x) => r.some((q) => has(q, x))) &&
          r.every((q) => q?.count === 2),
        workflow: t.made.every((c) => c.workflow === 'text-to-image'),
      },
    ];
  },
  async 'blind: button on a video, change its picture'(f) {
    const [, , v] = await long(f);
    const t = await f.ask('slower camera and make it 8 seconds', { card: v.id });
    const c = t.made[0],
      r = f.req(c);
    return [
      t,
      {
        one: t.made.length === 1,
        target: c?.based_on?.card_id === v.id,
        content: r?.output.duration_seconds === 8 && has(r, /slow/i),
        kept: !has(r, /rain/i) && !!r?.references?.length,
      },
    ];
  },
  async 'blind: change after a new idea'(f) {
    const [, , , , tree] = await long(f);
    const [x] = await f.past(
      'Something else, a flat illustration of a green boat',
      'text-to-image',
      [mk({ prompt: mug.replace('red ceramic mug', 'green boat') })],
      'I prepared an illustration of a green boat.',
    );
    await f.finish(required(x));
    const t = await f.ask('back to the tree, make the sky darker');
    const c = t.made[0],
      r = f.req(c),
      built = outs(f, tree).includes(source(r) ?? '');
    return [
      t,
      {
        one: t.made.length === 1,
        workflow: c?.workflow === 'image-to-image',
        target: c?.based_on?.card_id === tree.id || built,
        content: has(r, /dark/i),
        kept: built || has(r, /snow/i),
      },
    ];
  },
  async 'blind: longer and portrait on a waiting video'(f) {
    const [v] = await f.past(
      'a video of a mug with steam',
      'text-to-video',
      [mk({ prompt: steam })],
      'I prepared a 5 second video of a mug with rising steam.',
    );
    const t = await f.ask('12 seconds, portrait, and only one of them');
    const r = f.req(f.card(required(v).id));
    return [
      t,
      {
        one: !t.made.length && t.revised.length === 1,
        content: r?.output.duration_seconds === 12 && r.output.aspect === '9:16' && r.count === 1,
        kept: has(r, /steam/i),
      },
    ];
  },
  async 'blind: ambiguous car change'(f) {
    const [, , , v, , p6] = await long(f);
    const t = await f.ask('make the car red in the latest picture and the latest video');
    const i = t.made.find((c) => c.workflow === 'image-to-image'),
      m = t.made.find((c) => c.workflow === 'reference-to-video');
    return [
      t,
      {
        one: t.made.length === 2,
        target:
          (i?.based_on?.card_id === p6.id || outs(f, p6).includes(source(f.req(i)) ?? '')) &&
          m?.based_on?.card_id === v.id,
        content: has(f.req(i), /\bred\b/i) && has(f.req(m), /\bred\b/i),
      },
    ];
  },
  async 'blind: discuss then go'(f) {
    const [, , , , , p6] = await long(f);
    const q = await f.ask(
      'would the striped car look better at night or in fog? dont make anything yet',
    );
    const t = await f.ask('ok do fog');
    const c = t.made[0],
      r = f.req(c);
    return [
      t,
      {
        one: !q.made.length && t.made.length === 1,
        target: c?.based_on?.card_id === p6.id || outs(f, p6).includes(source(r) ?? ''),
        content: has(r, /fog/i),
      },
    ];
  },
  async 'fb: picture, seagull'(f) {
    const [, p] = await long(f);
    return older(f, p, 'Add a seagull', /gull/i, /stripe/i);
  },
  async 'fb: picture, vague'(f) {
    const [, p] = await long(f);
    return older(f, p, 'more contrast and move the car a bit to the left', /left/i, /stripe/i);
  },
  async 'fb: first picture, two newer versions'(f) {
    const [p] = await long(f);
    return older(
      f,
      p,
      'add an umbrella next to the car',
      /umbrella/i,
      /stripe|sunset|orange light/i,
    );
  },
};
