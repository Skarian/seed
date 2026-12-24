import {
  type Scenarios,
  chess,
  start,
  note,
  judged,
  knowing,
  cook,
  cookKeep,
  filmPrompt,
  mk,
  filmKeep,
  lora,
  notes,
} from './fixtures.js';
import { required } from './studio.js';
export const details: Scenarios = {
  async 'm: cant see it'(f) {
    await start(f, chess);
    f.shows = chess.replace(' and a small brass timer stand', ' stands');
    const say = "i don't see the timer";
    const { t, card } = await note(f, say);
    return knowing(
      f,
      'The brass timer did not appear in the finished picture. The user wants it.',
      judged(f, t, chess, [say], { beard: /white beard/i, cap: /tweed cap/i }, /timer/i, [
        /don'?t see/i,
      ]),
      { reworded: !!card && required(f.req(card)).prompt !== chess },
    );
  },
  async 'm: extra hand'(f) {
    await start(f, cook);
    f.shows =
      cook + ' The father has three arms: one stirring, one on his hip and one holding a towel.';
    const say = 'why does the dad have three hands lol';
    const { t, card } = await note(f, say);
    return knowing(
      f,
      'The finished picture showed the father with three hands. The user wants a normal body.',
      judged(f, t, cook, [say], cookKeep, /hand/i, [/three hands|extra hand|lol/i]),
      { reworded: !!card && required(f.req(card)).prompt !== cook },
    );
  },
  async 'm: action did not happen'(f) {
    const [a] = await f.past(
      'a woman on a pier with a compass',
      'text-to-video',
      [mk({ prompt: filmPrompt, duration_seconds: 15 })],
      'I prepared a film scene.',
    );
    await f.finish(required(a));
    const say = 'she never opens the compass, she just holds it';
    const { t, card } = await note(f, say);
    return knowing(
      f,
      'The finished video did not follow the starting prompt: she never opened the compass. The user wants her to open it.',
      judged(f, t, filmPrompt, [say], filmKeep, /open|lid/i, [/never opens|just holds/i]),
      { reworded: !!card && required(f.req(card)).prompt !== filmPrompt },
    );
  },
  async 'u: change the background'(f) {
    await f.asset(
      'IMG_2041',
      'Phone photo of a woman in a red dress leaning on a car in a parking lot',
    );
    const say = 'put her on a beach instead of the parking lot';
    const t = await f.ask(say, { assets: ['IMG_2041'] });
    return knowing(
      f,
      'The assistant can see the uploaded photo.',
      judged(f, t, '', [say], { pic: /<Picture 1>/ }, /beach/i, [/instead of|put her/i]),
      { workflow: t.made[0]?.workflow === 'image-to-image' },
    );
  },
  async 'u: haircut'(f) {
    await f.asset(
      'IMG_2041',
      'Phone photo of two men on a sofa; the one on the left has long curly hair and sunglasses, the one on the right has a cap',
    );
    const say = 'give the guy on the left a buzz cut and lose his sunglasses';
    const t = await f.ask(say, { assets: ['IMG_2041'] });
    return knowing(
      f,
      'The assistant can see the uploaded photo.',
      judged(f, t, '', [say], { pic: /<Picture 1>/, left: /left/i }, /buzz/i, [/lose his/i]),
      { workflow: t.made[0]?.workflow === 'image-to-image' },
    );
  },
  async 'u: two photos together'(f) {
    await f.asset(
      'IMG_1',
      'Phone photo of an older woman in a purple coat sitting on a park bench',
    );
    await f.asset(
      'IMG_2',
      'Phone photo of a bearded man in a white fisherman sweater standing in a kitchen',
    );
    const say =
      'add the man from the second photo to the first one, sitting next to her on the bench';
    const t = await f.ask(say, { assets: ['IMG_1', 'IMG_2'] });
    const refs = f.req(t.made[0])?.references ?? [];
    return knowing(
      f,
      'The assistant can see the uploaded photo.',
      judged(f, t, '', [say], { one: /<Picture 1>/, two: /<Picture 2>/ }, /bench/i, [
        /second photo|first one/i,
      ]),
      { source: refs[0]?.asset_id === 'IMG_1' && refs[0]?.role === 'source' && refs.length === 2 },
    );
  },
  async 'u: animate a photo'(f) {
    await f.asset(
      'IMG_2041',
      'Phone photo of three kids on a lawn, one in a yellow shirt holding a blue ball',
    );
    const say =
      'make a video from this, the kids start laughing and one of them throws the ball at us';
    const t = await f.ask(say, { assets: ['IMG_2041'] });
    return knowing(
      f,
      'The assistant can see the uploaded photo.',
      judged(f, t, '', [say], { pic: /<Picture 1>/, laugh: /laugh/i }, /ball/i, [/at us/i]),
      { workflow: t.made[0]?.workflow === 'reference-to-video' },
    );
  },
  async 'u: asks what is in it'(f) {
    await f.asset('IMG_2041', 'Phone photo of a yellow kayak on a pebble beach');
    const t = await f.ask('what do you think of this photo?', { assets: ['IMG_2041'] });
    return [t, { one: !t.made.length, sees: /kayak|boat/i.test(t.reply) }];
  },
  async 'u: change a result of an edit'(f) {
    await f.asset(
      'IMG_2041',
      'Phone photo of a woman in a red dress leaning on a car in a parking lot',
    );
    const p =
      'Replace the parking lot behind the woman in <Picture 1> with a sandy beach and calm sea in soft morning light. Her face, hair, clothes and pose stay as in <Picture 1>.';
    await f.past(
      'put her on a beach',
      'image-to-image',
      [
        mk({
          prompt: p.replaceAll('<Picture 1>', '[[IMG_2041]]'),
          inputs: [{ asset: 'IMG_2041', role: 'source' }],
        }),
      ],
      'I prepared the edit.',
      ['IMG_2041'],
    );
    const say = 'good but make it sunset and have her look at the water';
    const { t } = await note(f, say);
    return knowing(
      f,
      'The assistant can see the uploaded photo.',
      judged(
        f,
        t,
        p,
        [say],
        { pic: /<Picture 1>/, beach: /beach/i, cloth: /clothes/i },
        /sunset/i,
        [/good but|have her/i],
      ),
    );
  },
  async 'l: style from the name only'(f) {
    lora(f, 'Paper Cutout World', '', ['pprcut']);
    lora(f, 'Midnight Neon Alley', '', ['mdnghtneon']);
    const say = 'a whale swimming under a little fishing boat, use the paper one';
    const t = await f.ask(say);
    return knowing(
      f,
      'LoRA in use: Paper Cutout World, trigger pprcut.',
      judged(f, t, '', [say], { trigger: /pprcut/, whale: /whale/i, boat: /boat/i }, /paper/i, [
        /paper one|mdnghtneon|35mm|photograph/i,
      ]),
      { lora: f.req(t.made[0])?.loras?.length === 1 },
    );
  },
  async 'l: character from the name only'(f) {
    lora(f, 'Captain Brindle', 'Character.', ['cptbrindle']);
    const say = 'captain brindle ordering an ice cream from a truck';
    const t = await f.ask(say);
    return knowing(
      f,
      'LoRA in use: Captain Brindle, a character, trigger cptbrindle. The LoRA knows how the character looks, so the prompt should not invent a face or outfit.',
      judged(f, t, '', [say], { trigger: /cptbrindle/, ice: /ice cream/i }, /truck/i, []),
      {
        lora: f.req(t.made[0])?.loras?.length === 1,
        plain: !/cptbrindle[^.]{0,80}(beard|hat|coat|uniform|eyes|hair)/i.test(
          f.req(t.made[0])?.prompt ?? '',
        ),
      },
    );
  },
  async 'l: action from the name only'(f) {
    lora(f, 'Backflip', 'Action.', ['bckflp']);
    const say = 'a chef doing a backflip in his restaurant kitchen';
    const t = await f.ask(say);
    return knowing(
      f,
      'LoRA in use: Backflip, trigger bckflp.',
      judged(
        f,
        t,
        '',
        [say],
        { trigger: /bckflp/, chef: /chef/i, kitchen: /kitchen/i, body: /knees|legs|feet|arms/i },
        /full[- ]body|full[- ]length|wide shot/i,
        [],
      ),
      { lora: f.req(t.made[0])?.loras?.length === 1 },
    );
  },
  async 'n: chess, he just won'(f) {
    const p = chess;
    await start(f, p);
    const says = ['the bald guy just won, hes happy and the other one cant believe it'];
    const t = await notes(f, says);
    return judged(
      f,
      t,
      p,
      says,
      {
        beard: /white beard/i,
        cardigan: /navy cardigan/i,
        hole: /hole/i,
        cap: /tweed cap/i,
        scarf: /mustard scarf/i,
        coat: /gray overcoat/i,
        cup: /paper cup/i,
        timer: /timer/i,
      },
      /smil|grin|laugh|rais/i,
      [/just won|can'?t believe|cant believe/i],
    );
  },
  async 'n: chess, from behind the cap man'(f) {
    const p = chess;
    await start(f, p);
    const says = ['can we see it from behind the guy with the cap'];
    const t = await notes(f, says);
    return judged(
      f,
      t,
      p,
      says,
      {
        beard: /white beard/i,
        cardigan: /navy cardigan/i,
        cap: /tweed cap/i,
        coat: /overcoat/i,
        board: /board/i,
      },
      /behind|over[- ]the[- ]shoulder/i,
      [/can we see/i],
    );
  },
};
