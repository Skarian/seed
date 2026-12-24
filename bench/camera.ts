import {
  type Scenarios,
  start,
  note,
  judged,
  pair,
  pairKeep,
  omit,
  mk,
  filmPrompt,
  filmKeep,
  street,
} from './fixtures.js';
import { required } from './studio.js';
export const camera: Scenarios = {
  async 'q: tone it down'(f) {
    const p = `A lighthouse on a black basalt cliff during a violent storm, enormous waves exploding against the rocks and throwing white spray up to the lantern room. A keeper in a yellow oilskin coat stands on the iron gallery holding the railing. Dark green sea, bruised purple sky, a single bolt of lightning on the horizon. The beam sweeps to the right through heavy rain. Wide shot from a low angle on a neighboring rock, 24mm lens. Cold palette with one warm point of light. Oil painting with visible brushwork.`;
    await start(f, p);
    const say = "tone it down, it's too dramatic, more like a regular rainy day";
    const { t } = await note(f, say);
    return judged(
      f,
      t,
      p,
      [],
      {
        lighthouse: /lighthouse/i,
        basalt: /basalt/i,
        keeper: /keeper/i,
        oilskin: /yellow oilskin/i,
        gallery: /gallery/i,
        lens: /24mm/i,
        oil: /oil painting/i,
        low: /low angle/i,
      },
      /rain/i,
      [/regular rainy|violent|exploding|enormous|lightning|dramatic/i],
    );
  },
  async 'q: normal people'(f) {
    await start(f, pair);
    const say = 'they look like models, i want normal looking people';
    const { t } = await note(f, say);
    return judged(f, t, pair, [say], pairKeep, /./, [
      /normal[- ]looking|normal people|models?\b|ordinary[- ]looking/i,
    ]);
  },
  async 'q: swap jackets'(f) {
    await start(f, pair);
    const say = 'swap their jackets';
    const { t } = await note(f, say);
    return judged(
      f,
      t,
      pair,
      [say],
      omit(pairKeep, 'corduroy', 'raincoat'),
      /Marcus[^.]*(green raincoat)/i,
      [/swap/i],
    );
  },
  async 'q: remove something'(f) {
    await start(f, pair);
    const say = 'lose the suitcase and the bird';
    const { t } = await note(f, say);
    return judged(f, t, pair, [say], omit(pairKeep, 'suitcase', 'pigeon'), /Elena/i, [
      /suitcase|pigeon|bird/i,
    ]);
  },
  async 'q: picture edit, handshake'(f) {
    await f.asset(
      'friends',
      'Photo of a man in a rust-colored corduroy jacket and a woman in a green raincoat with wooden toggles standing side by side in a living room, window light from the left, film grain',
    );
    const p = `Place the two people from <Picture 1> on a rainy train platform. Keep both faces, hairstyles and outfits exactly as they are, including the man's rust corduroy jacket and the woman's green raincoat with wooden toggles. They stand side by side, facing the camera, arms relaxed. A cream and maroon train waits behind them, a brass clock hangs above, and puddles reflect the lamps. Match the soft window light from the left and the fine film grain of the original.`;
    await f.past(
      'put them on a rainy train platform',
      'image-to-image',
      [
        mk({
          prompt: p.replace('<Picture 1>', '[[friends]]'),
          inputs: [{ asset: 'friends', role: 'source' }],
        }),
      ],
      'I prepared the edit.',
      ['friends'],
    );
    const say = 'okay now have them shake hands';
    const { t } = await note(f, say);
    return judged(
      f,
      t,
      p,
      [say],
      {
        corduroy: /corduroy/i,
        toggles: /toggles/i,
        train: /maroon/i,
        clock: /brass clock/i,
        puddles: /puddle/i,
        faces: /face/i,
        light: /light/i,
        grain: /grain/i,
        platform: /platform/i,
      },
      /shak|clasp/i,
      [/have them|okay now/i],
    );
  },
  async 'q: film, normal wind'(f) {
    const p = filmPrompt.replace(
      'The wind moves the ends of the scarf.',
      'Strong gusts whip the scarf across her face.',
    );
    const [a] = await f.past(
      'a woman on a pier with a compass',
      'text-to-video',
      [mk({ prompt: p, duration_seconds: 15 })],
      'I prepared a film scene.',
    );
    await f.finish(required(a));
    const say = 'the wind is way too much, just a normal breeze';
    const { t } = await note(f, say);
    return judged(f, t, p, [say], filmKeep, /scarf/i, [
      /normal breeze|normal|too much|gusts|whip/i,
    ]);
  },
  async 'q: film, not so sad'(f) {
    const [a] = await f.past(
      'a woman on a pier with a compass',
      'text-to-video',
      [mk({ prompt: filmPrompt, duration_seconds: 15 })],
      'I prepared a film scene.',
    );
    await f.finish(required(a));
    const say = "she shouldn't look so sad at the end, and have her wave at the ferry";
    const { t } = await note(f, say);
    return judged(f, t, filmPrompt, [say], filmKeep, /wav(e|es|ing)/i, [
      /not (look )?sad|so sad|less sad|shouldn/i,
    ]);
  },
  async 'q: new, short idea'(f) {
    const say =
      'two brothers fixing a bike in a garage, one is older with a beanie, the other is a kid with freckles';
    const t = await f.ask(say);
    return judged(
      f,
      t,
      '',
      [say],
      { beanie: /beanie/i, freckles: /freckle/i, garage: /garage/i, bike: /bike|bicycle/i },
      /./,
      [/one is older|the other is a kid/i],
    );
  },
  async 'q: new, light rain'(f) {
    const say = 'a quiet street with light rain, normal evening, nothing fancy';
    const t = await f.ask(say);
    return judged(f, t, '', [say], { street: /street/i, rain: /rain|drizzle/i }, /evening|dusk/i, [
      /normal|nothing fancy/i,
    ]);
  },
  async 'q: new, dictated and messy'(f) {
    const say =
      "ok so i want like a picture of um a woman at a diner, she's got a red no wait a blue jacket, and there's coffee and like pie, and a guy behind the counter whos kind of bored, late at night, and uh make it look like an old photo not like super old like the 90s";
    const t = await f.ask(say);
    return judged(
      f,
      t,
      '',
      [say],
      {
        diner: /diner/i,
        blue: /blue[^.]{0,20}jacket/i,
        coffee: /coffee/i,
        pie: /pie/i,
        counter: /counter/i,
        night: /night/i,
      },
      /90s|1990s|flash|disposable|point-and-shoot|film/i,
      [/kind of bored|super old|not (like )?(super )?old|red jacket/i],
    );
  },
  async 'q: new, two people talking video'(f) {
    const say =
      'a 10 second video of two coworkers at a coffee machine, one tells the other "I think the plant is fake" and the other one just looks at the plant, just a normal office';
    const t = await f.ask(say);
    return judged(
      f,
      t,
      '',
      [say],
      {
        line: /I think the plant is fake/,
        plant: /plant/i,
        machine: /coffee machine|coffee maker|espresso/i,
      },
      /look|glance|eyes|gaze/i,
      [/normal office|just a normal/i],
    );
  },
  async 'c: from above'(f) {
    await start(f, pair);
    const say = 'shoot it from way up high looking down on them';
    const { t } = await note(f, say);
    return judged(
      f,
      t,
      pair,
      [say],
      omit(pairKeep, 'roof', 'lens', 'clock', 'tenpast'),
      /high[- ]angle|overhead|bird'?s[- ]eye|top[- ]down/i,
      [/way up high|eye level/i],
    );
  },
  async 'c: over the shoulder'(f) {
    await start(f, pair);
    const say = 'put the camera behind him so we see her face over his shoulder';
    const { t } = await note(f, say);
    return judged(
      f,
      t,
      pair,
      [say],
      {
        bob: /silver bob/i,
        scar: /scar/i,
        toggles: /toggle/i,
        corduroy: /corduroy/i,
        train: /train/i,
        grain: /grain/i,
      },
      /over[- ](the|his|marcus'?s?)[- ]?shoulder/i,
      [/so we see|put the camera/i],
    );
  },
  async 'c: closer'(f) {
    await start(f, street);
    const say = 'get in closer on the baker, i want to see his hands and the bread';
    const { t } = await note(f, say);
    return judged(
      f,
      t,
      street,
      [say],
      {
        apron: /blue apron/i,
        flour: /flour/i,
        tray: /tray/i,
        awning: /awning/i,
        doc: /documentary/i,
      },
      /close[- ]?up|medium close|medium shot|close shot/i,
      [/get in closer|i want|middle of the road|deep focus/i],
    );
  },
};
