import path from 'node:path';
import {
  type Scenarios,
  dino,
  chess,
  start,
  notes,
  note,
  judged,
  mk,
  outs,
  knowing,
  dinner,
} from './fixtures.js';
import { required, picture } from './studio.js';
import { copyFileSync } from 'node:fs';
export const actions: Scenarios = {
  async 'n: chess, it snows'(f) {
    const p = chess;
    await start(f, p);
    const says = ['make it winter, light snow'];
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
      /snow/i,
      [/make it/i],
    );
  },
  async 'n: chess, bird eye'(f) {
    const p = chess;
    await start(f, p);
    const says = ['straight down from above so i can see the board'];
    const t = await notes(f, says);
    return judged(
      f,
      t,
      p,
      says,
      { beard: /beard/i, cap: /cap/i, scarf: /mustard/i, board: /board/i },
      /overhead|top[- ]down|directly above|straight down/i,
      [/so i can/i],
    );
  },
  async 'n: chess, three notes'(f) {
    const p = chess;
    await start(f, p);
    const says = [
      'swap the coffee for two beers',
      'theyre laughing about something',
      'a bit wider',
    ];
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
        coat: /gray overcoat/i,
        stroller: /stroller/i,
      },
      /laugh/i,
      [/about something|a bit wider/i],
    );
  },
  async 'n: dino, clinks cups'(f) {
    const p = dino;
    await start(f, p);
    const says = ['have them clink their cups together'];
    const t = await notes(f, says);
    return judged(
      f,
      t,
      p,
      says,
      {
        belly: /yellow belly/i,
        spikes: /orange spikes/i,
        braids: /braids/i,
        dress: /striped purple dress/i,
        rabbit: /rabbit/i,
        bed: /bunk bed/i,
        wc: /watercolor/i,
      },
      /cup/i,
      [/have them/i],
    );
  },
  async 'n: dino, at night'(f) {
    const p = dino;
    await start(f, p);
    const says = ['make it late evening, dark outside the window'];
    const t = await notes(f, says);
    return judged(
      f,
      t,
      p,
      says,
      {
        belly: /yellow belly/i,
        spikes: /orange spikes/i,
        braids: /braids/i,
        dress: /striped purple dress/i,
        rabbit: /rabbit/i,
        bed: /bunk bed/i,
        wc: /watercolor/i,
      },
      /night|dark|lamp/i,
      [/make it/i],
    );
  },
  async 'n: dino, too cute'(f) {
    const p = dino;
    await start(f, p);
    const says = ['the dinosaur is a bit too cute, more like a real one but still friendly'];
    const t = await notes(f, says);
    return judged(
      f,
      t,
      p,
      says,
      {
        belly: /yellow belly/i,
        spikes: /orange spikes/i,
        braids: /braids/i,
        dress: /striped purple dress/i,
        rabbit: /rabbit/i,
        bed: /bunk bed/i,
        wc: /watercolor/i,
      },
      /dinosaur/i,
      [/too cute|a real one|still friendly/i],
    );
  },
  async 'n: dino, she whispers'(f) {
    const p = dino;
    await start(f, p);
    const says = ['she whispers a secret in his ear'];
    const t = await notes(f, says);
    return judged(
      f,
      t,
      p,
      says,
      {
        belly: /yellow belly/i,
        spikes: /orange spikes/i,
        braids: /braids/i,
        dress: /striped purple dress/i,
        rabbit: /rabbit/i,
        bed: /bunk bed/i,
        wc: /watercolor/i,
      },
      /ear/i,
      [],
    );
  },
  async 'n: dino, closer on her'(f) {
    const p = dino;
    await start(f, p);
    const says = ['closer on the girl pouring'];
    const t = await notes(f, says);
    return judged(
      f,
      t,
      p,
      says,
      { braids: /braids/i, dress: /purple/i, wc: /watercolor/i, pot: /pot/i },
      /close|medium/i,
      [/closer on/i],
    );
  },
  async 'n: new, moving day'(f) {
    const say = 'a couple carrying a couch up a narrow staircase, its stuck, theyre both annoyed';
    const t = await f.ask(say);
    return judged(
      f,
      t,
      '',
      [say],
      { couch: /couch|sofa/i, stairs: /stair/i },
      /stuck|wedged|jammed|pressed/i,
      [/theyre|both annoyed/i],
    );
  },
  async 'n: new video, bus stop'(f) {
    const say =
      'guy waiting for the bus in the rain, bus splashes him, he just sighs. 10 sec, camera doesnt move';
    const t = await f.ask(say);
    return judged(
      f,
      t,
      '',
      [say],
      { bus: /bus/i, rain: /rain/i, static: /static|still|locked|fixed/i },
      /splash|sheet of water|water/i,
      [/just sighs|doesn'?t move/i],
    );
  },
  async 'n: new video, piano'(f) {
    const say =
      'a little girl plays piano badly while her cat walks across the keys, camera starts on the cat and goes up to her face';
    const t = await f.ask(say);
    return judged(f, t, '', [say], { cat: /cat/i, keys: /keys/i, up: /tilt|pedestal/i }, /girl/i, [
      /plays piano badly|goes up to/i,
    ]);
  },
  async 'n: new, album cover'(f) {
    const say =
      'album cover, a horse standing in an empty swimming pool, flat midday light, kinda faded colors, no text';
    const t = await f.ask(say);
    return judged(f, t, '', [say], { horse: /horse/i, pool: /pool/i }, /faded|muted|washed/i, [
      /no text|kinda|without text/i,
    ]);
  },
  async 'p: the second one'(f) {
    const [a] = await f.past(
      'a vase of flowers',
      'text-to-image',
      [
        mk({
          prompt:
            'A clay vase with flowers stands on a windowsill in morning light. Medium shot at eye level. Color photograph.',
          batch_size: 3,
        }),
      ],
      'I prepared a vase.',
    );
    const looks = ['white daisies', 'orange tulips', 'purple irises'];
    await f.finish(required(a));
    for (const [i, id] of outs(f, required(a)).entries())
      copyFileSync(
        await picture(
          `A clay vase with ${looks[i]} stands on a windowsill in morning light. Color photograph.`,
        ),
        path.join(f.s.paths.data, `media/originals/${id}.png`),
      );
    const say =
      'love the flowers in the second one, do all of them like that but on a kitchen table';
    const t = await f.ask(say, { card: required(a).id });
    return knowing(
      f,
      'The second result showed orange tulips.',
      judged(
        f,
        t,
        'A clay vase with flowers stands on a windowsill in morning light. Medium shot at eye level. Color photograph.',
        [say],
        { tulips: /orange[^.]{0,12}tulips/i, vase: /clay vase/i },
        /kitchen table/i,
        [/daisies|irises|like that|second one/i],
      ),
    );
  },
  async 'p: vague complaint'(f) {
    await start(f, dinner);
    f.shows = dinner.replace(
      'A lamp hangs over the table.',
      'A huge bright lamp hangs right in front of the woman and covers her face.',
    );
    const say = 'whats that thing in front of her face, get it out of the way';
    const { t } = await note(f, say);
    return knowing(
      f,
      'In the finished picture the hanging lamp covered her face.',
      judged(
        f,
        t,
        dinner,
        [say],
        { sweater: /yellow sweater/i, soup: /soup/i, boy: /boy/i },
        /lamp/i,
        [/that thing|out of the way|not (covering|blocking)/i],
      ),
    );
  },
};
