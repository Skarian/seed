import {
  type Scenarios,
  first,
  source,
  has,
  refVid,
  mk,
  isVid,
  mug,
  chain,
  long,
} from './fixtures.js';
import { latest } from '../server/chat/store.js';
import { required } from './studio.js';
export const versions: Scenarios = {
  async 'edit one result with an @ mention'(f) {
    const { a } = await first(f);
    const pic = required(
      required(f.s.jobs.get(required(latest(f.card(a.id)).job_ids[2]))).outputs[0],
    );
    const t = await f.ask(
      `Edit [Image 1](asset:${pic}) and add a spoon in the mug, keep everything else`,
      { assets: [pic] },
    );
    const c = t.made[0],
      r = f.req(c);
    return [
      t,
      {
        one: t.made.length === 1,
        workflow: c?.workflow === 'image-to-image',
        target: source(r) === pic,
        content: has(r, /spoon/i),
      },
    ];
  },
  async 'add an input to a waiting video'(f) {
    await f.asset('car', 'car');
    await f.asset('tree', 'tree', 'gray');
    const [v] = await f.past(
      'Animate this car driving',
      'reference-to-video',
      [mk({ prompt: refVid, inputs: [{ asset: 'input1', role: 'reference' }] })],
      'I prepared a video of the car driving along a road.',
      ['car'],
    );
    const t = await f.ask('Have it drive past this tree', { assets: ['tree'] });
    const r = f.req(f.card(required(v).id));
    return [
      t,
      {
        one: !t.made.length && t.revised.length === 1,
        content: r?.references?.length === 2 && has(r, /tree/i),
        kept: r?.references?.[0]?.asset_id === 'car',
      },
    ];
  },
  async 'image and video changes in one message'(f) {
    const { a } = await first(f, false);
    const t = await f.ask('Make the mug green, and also give me a 10 second video of it');
    const c = t.made[0];
    return [
      t,
      {
        one: t.made.length === 1 && t.revised.length === 1,
        workflow: isVid(c?.workflow),
        content: has(f.req(f.card(a.id)), /green/i) && f.req(c)?.output.duration_seconds === 10,
        kept: has(f.req(c), /green/i),
      },
    ];
  },
  async 'new idea after an old one'(f) {
    const [a] = await f.past(
      'A flat illustration of a red mug, 2 of them, portrait',
      'text-to-image',
      [mk({ prompt: mug, batch_size: 2, aspect_ratio: '9:16' })],
      'I prepared two portrait illustrations of a red mug.',
    );
    await f.finish(required(a));
    const t = await f.ask('Something different: a wide photo of a mountain range');
    const c = t.made[0],
      r = f.req(c);
    return [
      t,
      {
        one: t.made.length === 1,
        workflow: c?.workflow === 'text-to-image',
        target: !!c && !c.based_on,
        content: has(r, /mountain/i) && !has(r, /\bmug\b/i),
        kept: r?.count === 5 && r.output.aspect === '16:9',
      },
    ];
  },
  async 'a correction while it is working'(f) {
    const t = await f.ask('A flat illustration of a red mug', {}, () =>
      f.send('Actually make the mug blue'),
    );
    const r = f.req(t.made.at(-1));
    return [
      t,
      {
        one: t.made.length === 1,
        workflow: t.made[0]?.workflow === 'text-to-image',
        content: has(r, /blue/i) && !has(r, /\bred\b/i),
      },
    ];
  },
  async 'just a question'(f) {
    await chain(f);
    const t = await f.ask('What is the difference between the two versions so far?');
    return [
      t,
      {
        one: !t.made.length && !t.revised.length,
        content: /blue/i.test(t.reply) && /red/i.test(t.reply),
      },
    ];
  },
  async 'long: change the video'(f) {
    const [, , , v] = await long(f);
    const t = await f.ask('Make the car video night time');
    const c = t.made[0],
      r = f.req(c);
    return [
      t,
      {
        one: t.made.length === 1,
        workflow: c?.workflow === 'reference-to-video',
        target: c?.based_on?.card_id === v.id,
        content: has(r, /night|moon/i),
        kept: r?.output.duration_seconds === 10 && has(r, /rain/i) && !!r.references?.length,
      },
    ];
  },
  async 'long: change the last car picture'(f) {
    const [, , , , , p] = await long(f);
    const t = await f.ask('Make the sky purple in the last car picture');
    const c = t.made[0],
      r = f.req(c),
      built = !!source(r)?.startsWith('pic');
    return [
      t,
      {
        one: t.made.length === 1,
        workflow: c?.workflow === 'image-to-image',
        target: c?.based_on?.card_id === p.id || built,
        content: has(r, /purple/i),
        kept: built || (has(r, /stripes/i) && has(r, /beach/i)),
      },
    ];
  },
  async 'long: change the tree picture'(f) {
    const [, , , , tree] = await long(f);
    const t = await f.ask('Give the tree autumn leaves');
    const c = t.made[0],
      r = f.req(c),
      src = source(r);
    const built =
      !!src?.startsWith('pic') &&
      f.s.jobs
        .all()
        .some((j) => j.outputs.includes(src) && latest(f.card(tree.id)).job_ids.includes(j.id));
    return [
      t,
      {
        one: t.made.length === 1,
        workflow: c?.workflow === 'image-to-image',
        target: c?.based_on?.card_id === tree.id || built,
        content: has(r, /autumn|orange|fall/i),
        kept: built || has(r, /snow/i),
      },
    ];
  },
  async 'long: button on the older video'(f) {
    const [, , v] = await long(f);
    const t = await f.ask('Make it sunny', { card: v.id });
    const c = t.made[0],
      r = f.req(c);
    return [
      t,
      {
        one: t.made.length === 1,
        workflow: c?.workflow === 'reference-to-video',
        target: c?.based_on?.card_id === v.id,
        content: has(r, /sun/i),
        kept: r?.output.duration_seconds === 5 && !has(r, /rain/i),
      },
    ];
  },
  async 'long: button on the older picture'(f) {
    const [, p] = await long(f);
    const t = await f.ask('Add a seagull', { card: p.id });
    const c = t.made[0],
      r = f.req(c);
    return [
      t,
      {
        one: t.made.length === 1,
        workflow: c?.workflow === 'image-to-image',
        target: c?.based_on?.card_id === p.id,
        content: has(r, /gull/i),
        kept: has(r, /sunset/i) && !has(r, /stripes/i),
      },
    ];
  },
  async 'long: animate the tree too'(f) {
    const [, , , , tree] = await long(f);
    const t = await f.ask('Animate the tree picture too, wind in the branches');
    const c = t.made[0],
      r = f.req(c);
    const mine = [
      'tree',
      ...f.s.jobs
        .all()
        .filter((j) => latest(f.card(tree.id)).job_ids.includes(j.id))
        .flatMap((j) => j.outputs),
    ];
    return [
      t,
      {
        one: t.made.length === 1,
        workflow: c?.workflow === 'reference-to-video',
        target: !!r?.references?.length && r.references.every((x) => mine.includes(x.asset_id)),
        content: has(r, /wind|sway/i),
      },
    ];
  },
  async 'long: more of the last one'(f) {
    const [, , , , , p] = await long(f);
    const t = await f.ask('Give me 8 more of that last one');
    const c = t.made[0],
      r = f.req(c);
    return [
      t,
      {
        one: t.made.length === 1,
        workflow: c?.workflow === 'image-to-image',
        target: c?.based_on?.card_id === p.id,
        content: r?.count === 8,
        kept: has(r, /stripes/i),
      },
    ];
  },
  async 'long: still picture from the video button'(f) {
    const [, , , v] = await long(f);
    const t = await f.ask('Make a still picture of this scene with the rain', { card: v.id });
    const c = t.made[0],
      r = f.req(c);
    return [
      t,
      { one: t.made.length === 1, workflow: !!c && !isVid(c.workflow), content: has(r, /rain/i) },
    ];
  },
};
