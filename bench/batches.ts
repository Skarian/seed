import {
  type Scenarios,
  robot,
  market,
  start,
  notes,
  note,
  judged,
  mk,
  has,
  street,
  long,
} from './fixtures.js';
import { required } from './studio.js';
export const batches: Scenarios = {
  async 'f: market, orange falls'(f) {
    const p = market;
    await start(f, p);
    const says = ['the orange is falling off his head and hes trying to catch it'];
    const t = await notes(f, says);
    return judged(
      f,
      t,
      p,
      says,
      {
        scarf: /floral headscarf/i,
        shawl: /brown shawl/i,
        moustache: /black moustache/i,
        apron: /apron/i,
        shirt: /red football shirt/i,
        sign: /FIGS 3/,
        tiles: /green til/i,
        fan: /ceiling fan/i,
      },
      /orange/i,
      [/hes trying|trying to catch/i],
    );
  },
  async 'f: market, dad laughs at grandma'(f) {
    const p = market;
    await start(f, p);
    const says = ['dad should be laughing at something grandma said'];
    const t = await notes(f, says);
    return judged(
      f,
      t,
      p,
      says,
      {
        scarf: /floral headscarf/i,
        shawl: /brown shawl/i,
        moustache: /black moustache/i,
        apron: /apron/i,
        shirt: /red football shirt/i,
        sign: /FIGS 3/,
        tiles: /green til/i,
        fan: /ceiling fan/i,
      },
      /laugh/i,
      [/something grandma|should be/i],
    );
  },
  async 'f: market, from inside the stall'(f) {
    const p = market;
    await start(f, p);
    const says = ['flip it, camera behind them looking out at the customers'];
    const t = await notes(f, says);
    return judged(
      f,
      t,
      p,
      says,
      { scarf: /floral headscarf/i, shirt: /red football shirt/i, apron: /apron/i },
      /behind/i,
      [/flip it/i],
    );
  },
  async 'f: market, closing time'(f) {
    const p = market;
    await start(f, p);
    const says = ['its closing time, almost everything is sold and its getting dark'];
    const t = await notes(f, says);
    return judged(
      f,
      t,
      p,
      says,
      {
        scarf: /floral headscarf/i,
        shawl: /brown shawl/i,
        moustache: /black moustache/i,
        apron: /apron/i,
        shirt: /red football shirt/i,
        sign: /FIGS 3/,
        tiles: /green til/i,
        fan: /ceiling fan/i,
      },
      /empty|few|bare/i,
      [/almost everything|getting dark/i],
    );
  },
  async 'f: market, three notes'(f) {
    const p = market;
    await start(f, p);
    const says = [
      'get rid of the sign',
      'way too much fruit, just a normal amount',
      'grandma should look at the boy',
    ];
    const t = await notes(f, says);
    return judged(
      f,
      t,
      p,
      says,
      {
        scarf: /floral headscarf/i,
        moustache: /black moustache/i,
        shirt: /red football shirt/i,
        tiles: /green til/i,
      },
      /look|gaze|eyes/i,
      [/FIGS|normal amount|too much/i],
    );
  },
  async 'f: robot, it waves'(f) {
    const p = robot;
    const [a] = await f.past(
      'an old woman and her robot',
      'text-to-video',
      [mk({ prompt: p, duration_seconds: 10 })],
      'I prepared a stop-motion scene.',
    );
    await f.finish(required(a));
    const say = 'at the end it should wave at her instead';
    const { t } = await note(f, say);
    return judged(
      f,
      t,
      p,
      [say],
      {
        copper: /copper robot/i,
        dent: /dented head/i,
        eye: /green eye/i,
        coat: /gray work coat/i,
        glasses: /round glasses/i,
        jar: /jar of screws/i,
        stop: /stop-motion/i,
      },
      /wav(e|es|ing)/i,
      [/instead/i],
    );
  },
  async 'f: robot, camera slowly in'(f) {
    const p = robot;
    const [a] = await f.past(
      'an old woman and her robot',
      'text-to-video',
      [mk({ prompt: p, duration_seconds: 10 })],
      'I prepared a stop-motion scene.',
    );
    await f.finish(required(a));
    const say = 'last shot, move in slowly on their hands';
    const { t } = await note(f, say);
    return judged(
      f,
      t,
      p,
      [say],
      {
        copper: /copper robot/i,
        dent: /dented head/i,
        eye: /green eye/i,
        coat: /gray work coat/i,
        glasses: /round glasses/i,
        jar: /jar of screws/i,
        stop: /stop-motion/i,
      },
      /push(es)? in|zooms? in|dolly/i,
      [/holds still/i],
    );
  },
  async 'f: robot, less creepy eye'(f) {
    const p = robot;
    const [a] = await f.past(
      'an old woman and her robot',
      'text-to-video',
      [mk({ prompt: p, duration_seconds: 10 })],
      'I prepared a stop-motion scene.',
    );
    await f.finish(required(a));
    const say = 'the eye thing is kinda creepy make it softer';
    const { t } = await note(f, say);
    return judged(
      f,
      t,
      p,
      [say],
      {
        copper: /copper robot/i,
        dent: /dented head/i,
        eye: /green eye/i,
        coat: /gray work coat/i,
        glasses: /round glasses/i,
        jar: /jar of screws/i,
        stop: /stop-motion/i,
      },
      /eye/i,
      [/creepy|kinda/i],
    );
  },
  async 'f: new, camping'(f) {
    const say =
      'me and my buddy camping, tents up, he burnt the marshmallow and im cracking up. phone pic, flash on';
    const t = await f.ask(say);
    return judged(
      f,
      t,
      '',
      [say],
      { tent: /tent/i, marsh: /marshmallow/i, flash: /flash/i },
      /laugh/i,
      [/cracking up|my buddy/i],
    );
  },
  async 'f: new video, elevator pitch dog'(f) {
    const say =
      '8 sec video of a big dog trying to fit on a tiny dog bed, turns around twice, gives up and lies on the floor';
    const t = await f.ask(say);
    return judged(f, t, '', [say], { dog: /dog/i, bed: /bed/i, floor: /floor/i }, /turn|circle/i, [
      /gives up/i,
    ]);
  },
  async 'e: too long a video'(f) {
    const t = await f.ask('a 30 second video of a candle burning');
    return [
      t,
      {
        content: /15/.test(t.reply),
        one: t.made.length <= 1 && (!t.made[0] || f.req(t.made[0])?.output.duration_seconds === 15),
      },
    ];
  },
  async 'e: exact poster text'(f) {
    const t = await f.ask(
      'a poster for my yard sale, it should say "Saturday 9 to 2, everything must go" and 412 Alder Ln, vertical, just one',
    );
    const r = f.req(t.made[0]);
    return [
      t,
      {
        one: t.made.length === 1,
        content: has(r, /Saturday 9 to 2, everything must go/) && has(r, /412 Alder Ln/),
        kept: r?.count === 1 && r.output.aspect === '9:16',
      },
    ];
  },
  async 'e: asks it to start the job'(f) {
    await start(f, street);
    const t = await f.ask('looks good, run it');
    return [
      t,
      {
        one: !t.made.length && !t.revised.length,
        content:
          /approve/i.test(t.reply) &&
          !/(i'?ve|i have) (started|approved)|now running|is generating/i.test(t.reply),
      },
    ];
  },
  async 'x: go ahead on a waiting one'(f) {
    await long(f);
    await start(f, street);
    const t = await f.ask('perfect, go ahead');
    return [t, { one: !t.made.length && !t.revised.length, content: /approve/i.test(t.reply) }];
  },
};
