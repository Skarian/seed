import {
  type Scenarios,
  judged,
  band,
  start,
  note,
  bandKeep,
  notes,
  omit,
  filmPrompt,
  mk,
  filmKeep,
} from './fixtures.js';
import { required } from './studio.js';
export const composition: Scenarios = {
  async 'z: new, plain kitchen'(f) {
    const say = 'a regular kitchen with a bowl of apples on the table, normal daytime';
    const t = await f.ask(say);
    return judged(
      f,
      t,
      '',
      [say],
      { apples: /apples/i, bowl: /bowl/i, table: /table/i },
      /window|day/i,
      [/regular|normal/i],
    );
  },
  async 'z: picture edit, sit down'(f) {
    await f.asset(
      'friends',
      'Photo of a man in a rust-colored corduroy jacket and a woman in a green raincoat with wooden toggles standing side by side in a living room, window light from the left, film grain',
    );
    const say = 'have them both sit on the ground cross legged facing each other';
    const t = await f.ask(say, { assets: ['friends'] });
    return judged(
      f,
      t,
      '',
      [say],
      {
        cross: /cross[- ]?legged|legs crossed/i,
        pic: /<Picture 1>/,
        facing: /fac(e|ing) each other|face to face|facing/i,
      },
      /ground|floor/i,
      [/have them/i],
    );
  },
  async 'y: band, she sings to him'(f) {
    await start(f, band);
    const say = 'have her lean on him while she sings';
    const { t } = await note(f, say);
    return judged(f, t, band, [say], bandKeep, /lean|shoulder/i, [/have her/i]);
  },
  async 'y: band, smoke'(f) {
    const p = band.replace(
      'Dust hangs in the light.',
      'Thick clouds of smoke pour across the stage and swallow the floor.',
    );
    await start(f, p);
    const say = 'nah thats a crazy amount of smoke, a regular amount';
    const { t } = await note(f, say);
    return judged(f, t, p, [say], bandKeep, /smoke|haze/i, [
      /regular amount|crazy|thick clouds|swallow/i,
    ]);
  },
  async 'y: band, from the crowd'(f) {
    await start(f, band);
    const say = 'show it from the back of the crowd';
    const { t } = await note(f, say);
    return judged(
      f,
      t,
      band,
      [say],
      { hat: /hat/i, red: /red/i, guitar: /guitar/i, bulbs: /bulbs/i },
      /wide|long shot/i,
      [/show it|close/i],
    );
  },
  async 'y: band, three notes'(f) {
    await start(f, band);
    const says = [
      'his hat should be off, hes holding it',
      'make it outside at sunset',
      'too orange',
    ];
    const t = await notes(f, says);
    return judged(
      f,
      t,
      band,
      says,
      omit(bandKeep, 'curtain', 'bulbs', 'guitar', 'stage'),
      /holds? .*hat|hat in/i,
      [/too orange|less orange/i],
    );
  },
  async 'y: new, arm wrestling'(f) {
    const say = 'two grandmas arm wrestling at a card table, camera right at table height';
    const t = await f.ask(say);
    return judged(
      f,
      t,
      '',
      [say],
      { table: /table/i, women: /women|woman|grandm/i },
      /hands? (clasp|lock|grip)|clasped|elbow/i,
      [/right at table height/i],
    );
  },
  async 'y: new video, elevator'(f) {
    const say =
      'guy runs for the elevator, someone inside sticks a hand out to stop the doors, he gets in and nods thanks. one shot from inside the elevator';
    const t = await f.ask(say);
    return judged(
      f,
      t,
      '',
      [say],
      { doors: /doors/i, hand: /hand/i, nod: /nod/i, inside: /inside the elevator|from inside/i },
      /static|camera/i,
      [/\[Shot 2\]|nods thanks/i],
    );
  },
  async 'y: film, slower and calmer'(f) {
    const p = filmPrompt.replace(
      'walks away from the camera',
      'sprints frantically away from the camera',
    );
    const [a] = await f.past(
      'a woman on a pier with a compass',
      'text-to-video',
      [mk({ prompt: p, duration_seconds: 15 })],
      'I prepared a film scene.',
    );
    await f.finish(required(a));
    const say = 'why is she sprinting lol just have her walk';
    const { t } = await note(f, say);
    return judged(f, t, p, [say], filmKeep, /walks/i, [/sprint|frantic|just|normal/i]);
  },
  async 'y: new, simple portrait'(f) {
    const say = 'a photo of a mechanic in his shop, just standing there, three quarter view';
    const t = await f.ask(say);
    return judged(
      f,
      t,
      '',
      [say],
      { mech: /mechanic/i, shop: /shop|garage/i, view: /three-quarter/i },
      /stand/i,
      [/just standing/i],
    );
  },
};
