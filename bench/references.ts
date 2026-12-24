import {
  type Scenarios,
  judged,
  filmPrompt,
  mk,
  note,
  filmKeep,
  lora,
  knowing,
  pair,
  start,
  pairKeep,
  omit,
  street,
  streetKeep,
  dino,
} from './fixtures.js';
import { required } from './studio.js';
export const references: Scenarios = {
  async 'c: new, selfie'(f) {
    const say =
      'a girl taking a selfie with her grandpa at a baseball game, like from the phones view';
    const t = await f.ask(say);
    return judged(
      f,
      t,
      '',
      [say],
      {
        grandpa: /grand|elderly|older man/i,
        game: /baseball|stadium/i,
        phone: /selfie|arm'?s[- ]length|extended arm|outstretched/i,
      },
      /./,
      [/phone'?s view/i],
    );
  },
  async 'c: new, piggyback'(f) {
    const say =
      'a dad giving his son a piggyback ride through a creek, shot from the side, low to the water';
    const t = await f.ask(say);
    return judged(
      f,
      t,
      '',
      [say],
      {
        creek: /creek|stream/i,
        side: /side|profile/i,
        low: /low[- ]angle|low|water level|waterline/i,
        pig: /piggyback|on (his|the) (father|dad|man)?'?s?\s?back|back/i,
      },
      /arms|legs|holds|grip/i,
      [/a dad giving/i],
    );
  },
  async 'c: picture edit, hug from behind'(f) {
    await f.asset(
      'friends',
      'Photo of a man in a rust-colored corduroy jacket and a woman in a green raincoat with wooden toggles standing side by side in a living room, window light from the left, film grain',
    );
    const say = 'have the woman hug him from behind, chin on his shoulder';
    const t = await f.ask(say, { assets: ['friends'] });
    return judged(
      f,
      t,
      '',
      [say],
      { chin: /chin/i, shoulder: /shoulder/i, arms: /arms/i, pic: /<Picture 1>/ },
      /behind/i,
      [/have the woman/i],
    );
  },
  async 'c: film, circle her'(f) {
    const [a] = await f.past(
      'a woman on a pier with a compass',
      'text-to-video',
      [mk({ prompt: filmPrompt, duration_seconds: 15 })],
      'I prepared a film scene.',
    );
    await f.finish(required(a));
    const say = 'in the second shot have the camera go slowly around her';
    const { t } = await note(f, say);
    return judged(f, t, filmPrompt, [say], filmKeep, /\barcs?\b|arc shot|orbit/i, [
      /go slowly around|camera holds still/i,
    ]);
  },
  async 'c: new video, wide then in'(f) {
    const say =
      '10 second video, one take, start wide on an old man fixing a radio at his kitchen table then slowly come in on his hands';
    const t = await f.ask(say);
    return judged(
      f,
      t,
      '',
      [say],
      { radio: /radio/i, table: /kitchen table|table/i, wide: /wide/i, hands: /hands/i },
      /push(es)?[- ]in|dolly/i,
      [/\[Shot 2\]|come in on/i],
    );
  },
  async 'c: new video, trip and catch'(f) {
    const say =
      'a waiter trips on the rug, almost drops the tray, then catches it and acts like nothing happened. handheld';
    const t = await f.ask(say);
    return judged(
      f,
      t,
      '',
      [say],
      { waiter: /waiter/i, rug: /rug/i, tray: /tray/i, handheld: /handheld/i },
      /foot|toe|shoe/i,
      [/acts like nothing|almost drops/i],
    );
  },
  async 'c: moving camera follows'(f) {
    await f.asset('car', 'car');
    const say =
      'make this car drive down a dirt road, camera right next to it keeping up, then it pulls ahead of us';
    const t = await f.ask(say, { assets: ['car'], workflow: 'reference-to-video' });
    return judged(f, t, '', [say], { road: /dirt road/i, pic: /<Picture 1>/ }, /track|truck/i, [
      /keeping up|ahead of us/i,
    ]);
  },
  async 'l: style, uses trigger and caption style'(f) {
    lora(f, 'Claymation Look', 'Claymation style for still images.', ['clymtn style']);
    lora(f, 'Neon Tokyo', 'Neon night city streets.', ['neontk']);
    const say = 'a grandma knitting on a porch in the clay style';
    const t = await f.ask(say);
    const used = f.req(t.made[0])?.loras ?? [];
    const [r, c] = judged(
      f,
      t,
      '',
      [say],
      { trigger: /clymtn style/, porch: /porch/i, knit: /knit/i },
      /shot|close-up/i,
      [/35mm|film grain|photograph|neontk/i],
    );
    return knowing(f, 'LoRA in use: Claymation Look, trigger clymtn style.', [r, c], {
      lora: used.length === 1 && !!used[0]?.id.includes('claymation'),
    });
  },
  async 'l: action'(f) {
    lora(f, 'Moonwalk', 'Moonwalk dance step for still images.', ['mnwlk']);
    const say = 'a picture of a security guard moonwalking in an empty museum';
    const t = await f.ask(say);
    const [r, c] = judged(
      f,
      t,
      '',
      [say],
      {
        trigger: /mnwlk/,
        guard: /guard/i,
        museum: /museum|gallery/i,
        foot: /foot|heel|toe/i,
        side: /side/i,
      },
      /full[- ]body|full[- ]length|wide shot/i,
      [],
    );
    return knowing(f, 'LoRA in use: Moonwalk, trigger mnwlk.', [r, c], {
      lora: f.req(t.made[0])?.loras?.length === 1,
    });
  },
  async 'l: none fits'(f) {
    lora(f, 'Neon Tokyo', 'Neon night city streets.', ['neontk']);
    const say = 'a watercolor of a sheep in a meadow in the morning';
    const t = await f.ask(say);
    const [r, c] = judged(f, t, '', [say], { sheep: /sheep/i, wc: /watercolor/i }, /meadow/i, [
      /neontk|neon/i,
    ]);
    return [r, { ...c, lora: !f.req(t.made[0])?.loras?.length }];
  },
  async 'l: keep it across a change'(f) {
    const id = lora(f, 'Claymation Look', 'Claymation style for still images.', ['clymtn style']);
    const p =
      'clymtn style, a grandma knitting in a rocking chair on a wooden porch, a ginger cat asleep by her slippers, medium shot at eye level, painted cardboard hills behind, soft studio light.';
    await f.past(
      'a clay grandma',
      'text-to-image',
      [mk({ prompt: p, loras: [{ id, revision: 'a'.repeat(64), scale: 1 }] })],
      'I prepared a clay grandma.',
    );
    const say = 'have her wave at us';
    const { t, card } = await note(f, say);
    const [r, c] = judged(
      f,
      t,
      p,
      [say],
      {
        trigger: /clymtn style/,
        chair: /rocking chair/i,
        cat: /ginger cat/i,
        slippers: /slippers/i,
        hills: /cardboard hills/i,
      },
      /wav(e|es|ing)|hand raised|raises/i,
      [/at us/i],
    );
    return knowing(f, 'LoRA in use: Claymation Look, trigger clymtn style.', [r, c], {
      lora: f.req(card)?.loras?.length === 1,
    });
  },
  async 'm: wrong color came out'(f) {
    await start(f, pair);
    f.shows = pair.replace('forest green raincoat', 'bright blue raincoat');
    const say = 'her coat came out blue, should be green';
    const { t, card } = await note(f, say);
    return knowing(
      f,
      'The finished picture did not follow the starting prompt: her coat came out blue.',
      judged(f, t, pair, [say], omit(pairKeep, 'raincoat'), /green/i, [
        /came out|should be|not blue/i,
      ]),
      { reworded: !!card && required(f.req(card)).prompt !== pair },
    );
  },
  async 'm: something is missing'(f) {
    await start(f, street);
    f.shows = street.replace(
      'A gray cat sits on the step beside a potted rosemary bush.',
      'A potted rosemary bush stands on the step.',
    );
    const say = "there's no cat in it";
    const { t, card } = await note(f, say);
    return knowing(
      f,
      'The finished picture did not follow the starting prompt: the gray cat did not appear. The user wants the cat.',
      judged(f, t, street, [say], streetKeep, /gray cat|grey cat/i, [/no cat/i]),
      { reworded: !!card && required(f.req(card)).prompt !== street },
    );
  },
  async 'm: where did it go'(f) {
    await start(f, dino);
    f.shows = dino.replace(' A stuffed rabbit sits between them with its own cup.', '');
    const say = "where'd the bunny go";
    const { t, card } = await note(f, say);
    return knowing(
      f,
      'The stuffed rabbit did not appear in the finished picture. The user wants it.',
      judged(f, t, dino, [say], { belly: /yellow belly/i, braids: /braids/i }, /rabbit|bunny/i, [
        /where'?d/i,
      ]),
      { reworded: !!card && required(f.req(card)).prompt !== dino },
    );
  },
};
