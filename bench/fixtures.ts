import { Flow, type Setup, required, type Card } from './studio.js';
import { latest } from '../server/chat/store.js';
type Turn = Awaited<ReturnType<Flow['ask']>>;
type Check = Record<string, boolean>;
export const isVid = (w?: string) => !!w?.endsWith('video');
export const mug =
  'A red ceramic mug stands on a wooden table in front of a plain cream wall, seen straight on at eye level. Soft daylight from the left. Simple flat vector illustration.';
export const vid = (subject: string) =>
  `integrated_multimodal_description: [Shot 1] ${subject} Simple flat vector illustration, a plain cream wall behind, soft daylight from the left. The camera holds static.\noverall_soundscape: Quiet room tone.\nnon_diegetic_music: N/A`;
export const refVid =
  'subject_definitions: <Subject 1> is the car in [[input1]].\nsummary: The car drives along a road.\nretention_analysis: Keep the shape and color of the car.\ndetailed_description: [Shot 1] The car from [[input1]] drives slowly from left to right along a flat road. The camera tracks alongside.\noverall_soundscape: A soft engine hum.\nnon_diegetic_music: N/A';
export const has = (r: { prompt: string } | undefined, re: RegExp) => re.test(r?.prompt ?? '');
export const mk = (args: object): Setup => ({ name: 'create_request', args });
export const edit = (id: string, prompt: string): Setup => ({
  name: 'edit_request',
  args: { request_id: id, prompt },
});
export const first = async (f: Flow, done = true) => {
  const [a] = await f.past(
    'A flat illustration of a red mug',
    'text-to-image',
    [mk({ prompt: mug })],
    'I prepared a flat illustration of a red mug on a wooden table.',
  );
  const jobs = done ? await f.finish(required(a)) : [];
  return { a: required(a), jobs };
};
export const chain = async (f: Flow) => {
  const { a } = await first(f);
  const [b] = await f.past(
    'make the mug blue',
    'text-to-image',
    [edit(a.id, mug.replace('red', 'blue'))],
    "I've updated the request with a blue mug.",
  );
  await f.finish(required(b), 'mug', 'blue');
  return [a, required(b)] as const;
};
export const steam = vid('A red ceramic mug stands on a wooden table while steam rises.');
export const source = (r?: { references?: { role: string; asset_id: string }[] }) =>
  r?.references?.find((x) => x.role === 'source')?.asset_id;

/** Six finished requests: car edits, car videos and a tree edit, with the vague replies real chats have. */
export async function long(f: Flow) {
  await f.asset('car', 'car');
  await f.asset('tree', 'tree', 'gray');
  const ready = "I've updated the request. It's ready to review.";
  const say = (card: Card, text: string) =>
    `[Request ${f.cards.findIndex((c) => c.id === card.id) + 1}](request:${card.id}) ${text}`;
  const pic = (card: Card) => required(outs(f, card)[0]);
  const i2i = 'image-to-image',
    r2v = 'reference-to-video';
  const beach =
    'Place the car from [[car]] on a sandy beach with the sea behind it. Keep the car unchanged.';
  const [c1] = await f.past(
    'Put this car on a beach',
    i2i,
    [mk({ prompt: beach, inputs: [{ asset: 'car', role: 'source' }] })],
    'I prepared an edit that places the car on a beach.',
    ['car'],
  );
  await f.finish(required(c1), 'car');
  const sunset = beach.replace('sea behind it', 'sea behind it at sunset, warm orange light');
  const [c2] = await f.past(
    say(required(c1), 'sunset light'),
    i2i,
    [edit(required(c1).id, sunset)],
    ready,
  );
  await f.finish(required(c2), 'car');
  const drive = refVid
    .replaceAll('[[input1]]', `[[${pic(required(c2))}]]`)
    .replace('flat road', 'beach');
  const [c3] = await f.past(
    'Animate the first one, the car drives along the beach',
    r2v,
    [mk({ prompt: drive, inputs: [{ asset: pic(required(c2)), role: 'reference' }] })],
    'I prepared a video of the car driving along the beach.',
  );
  await f.finish(required(c3));
  const id = required(f.req(f.card(required(c3).id))?.references?.[0]?.id);
  const [c4] = await f.past(
    say(required(c3), 'longer, and add rain'),
    r2v,
    [
      {
        name: 'edit_request',
        args: {
          request_id: required(c3).id,
          duration_seconds: 10,
          prompt: refVid
            .replaceAll('[[input1]]', `[[${id}]]`)
            .replace('flat road', 'beach in heavy rain'),
        },
      },
    ],
    ready,
  );
  await f.finish(required(c4));
  const [c5] = await f.past(
    'Now put this tree in a snowy field',
    i2i,
    [
      mk({
        prompt:
          'Place the tree from [[tree]] in a snowy field under a pale sky. Keep the tree shape.',
        inputs: [{ asset: 'tree', role: 'source' }],
      }),
    ],
    'I prepared an edit with the tree in a snowy field.',
    ['tree'],
  );
  await f.finish(required(c5), 'tree', 'gray');
  const [c6] = await f.past(
    say(required(c2), 'add black racing stripes'),
    i2i,
    [edit(required(c2).id, sunset + ' Add two black racing stripes along the car.')],
    ready,
  );
  await f.finish(required(c6), 'car');
  return [
    required(c1),
    required(c2),
    required(c3),
    required(c4),
    required(c5),
    required(c6),
  ] as const;
}

export const outs = (f: Flow, card: Card) =>
  latest(f.card(card.id)).job_ids.flatMap((j) => required(f.s.jobs.get(j)).outputs);

export async function older(
  f: Flow,
  card: Card,
  text: string,
  want: RegExp,
  leak: RegExp,
  also: (r: ReturnType<Flow['req']>) => boolean = () => true,
): Promise<[Turn, Check]> {
  const t = await f.ask(text, { card: card.id });
  const c = t.made[0],
    r = f.req(c);
  return [
    t,
    {
      one: t.made.length === 1 && !t.revised.length,
      target: c?.based_on?.card_id === card.id,
      content: has(r, want) && also(r),
      kept: !!r && !has(r, leak),
    },
  ];
}

export const filmPrompt = `integrated_multimodal_description: Live-action period drama, 35mm film grain, muted autumn palette, overcast afternoon light.
[Shot 1] Wide shot of a wooden pier on a gray lake. A woman in her fifties with silver hair in a loose bun, wearing a dark blue wool coat and a cream scarf, walks away from the camera toward the end of the pier. Low mist hangs over the water. Two rowboats knock gently against the posts. The camera follows slowly at shoulder height.
[Shot 2] At four seconds, medium shot from the side. She stops, reaches into her coat pocket and takes out a small brass compass with a scratched lid. She opens it with her thumb and looks down at the needle. The wind moves the ends of the scarf. The camera holds still.
[Shot 3] At nine seconds, close-up on her face, three-quarter view. She lifts her eyes to the far shore where a white ferry is arriving. Her breath shows in the cold air. She closes the compass and holds it against her chest. The camera pushes in slowly until the final frame.
overall_soundscape: Water lapping against wood, a creaking rope, light wind. A distant ferry horn sounds once at ten seconds.
non_diegetic_music: A slow solo cello line, quiet, ending on a held note.`;
/** Four versions of one long prompt: original, yellow coat, night, a dog. */
export async function film(f: Flow) {
  const steps = [
    ['yellow coat', 'dark blue wool coat', 'mustard yellow wool coat'],
    ['make it night', 'overcast afternoon light', 'deep night with cold moonlight'],
    [
      'she has a dog with her',
      'toward the end of the pier.',
      'toward the end of the pier, a gray dog trotting beside her.',
    ],
  ] as const;
  const [a] = await f.past(
    'A 15 second film scene, a woman on a pier with a compass, 2 versions',
    'text-to-video',
    [mk({ prompt: filmPrompt, duration_seconds: 15, batch_size: 2 })],
    'I prepared a three-shot film scene on a pier.',
  );
  await f.finish(required(a));
  const made = [required(a)];
  let p = filmPrompt;
  for (const [said, from, to] of steps) {
    p = p.replace(from, to);
    const base = required(made.at(-1)),
      at = f.cards.findIndex((c) => c.id === base.id) + 1;
    const [n] = await f.past(
      `[Request ${at}](request:${base.id}) ${said}`,
      'text-to-video',
      [{ name: 'edit_request', args: { request_id: base.id, prompt: p, batch_size: 4 } }],
      "I've updated the request. It's ready to review.",
    );
    await f.finish(required(n));
    made.push(required(n));
  }
  return made;
}

export const pair = `Two old friends stand face to face on a train platform. On the left is Marcus, a tall Black man in his sixties with a short gray beard and round wire-rimmed glasses, wearing a rust-colored corduroy jacket over a navy turtleneck, a worn leather satchel hanging from his right shoulder. On the right is Elena, a short woman in her fifties with a silver bob and a small scar through her left eyebrow, wearing a forest green raincoat with wooden toggles and holding a folded newspaper under one arm. Both have their hands at their sides and look at each other with small, slightly awkward smiles. Behind them a cream and maroon train waits with its doors open, a brass station clock reads ten past four, and a pigeon stands near a red suitcase on the wet concrete. Medium full shot at eye level, 50mm lens, the train softly out of focus. Pale late-afternoon light comes through a glass roof from the upper left. Muted palette of cream, rust and green. 35mm film photograph with fine grain.`;
export const pairKeep: Record<string, RegExp> = {
  beard: /gray beard|grey beard/i,
  glasses: /wire-rimmed/i,
  corduroy: /corduroy/i,
  turtleneck: /navy turtleneck/i,
  satchel: /satchel/i,
  bob: /silver bob/i,
  scar: /scar/i,
  raincoat: /green raincoat/i,
  toggles: /toggle/i,
  newspaper: /newspaper/i,
  train: /maroon/i,
  clock: /clock/i,
  tenpast: /ten past four|4:10/i,
  pigeon: /pigeon/i,
  suitcase: /red suitcase/i,
  lens: /50mm/i,
  roof: /glass roof/i,
  grain: /grain/i,
};
export const street = `A narrow cobblestone street in a small mountain town, seen from the middle of the road at eye level. A baker in a flour-dusted blue apron stands in the doorway of a shop with a striped yellow awning, holding a wooden tray of bread rolls. A gray cat sits on the step beside a potted rosemary bush. Slate roofs and pale plaster walls recede toward a church tower with a green copper spire. Overcast midday light, soft and even. Muted blues, grays and warm bread tones. 35mm lens, deep focus. Documentary photograph.`;
export const streetKeep: Record<string, RegExp> = {
  cobble: /cobble/i,
  apron: /blue apron/i,
  flour: /flour/i,
  awning: /yellow awning/i,
  tray: /tray/i,
  cat: /gray cat|grey cat/i,
  rosemary: /rosemary/i,
  slate: /slate/i,
  spire: /copper spire/i,
  lens: /35mm/i,
  doc: /documentary/i,
};
/** Words that turn a plain note into a dramatic one. */
const loud =
  /\b(extreme(ly)?|intense(ly)?|violent(ly)?|massive|dramatic(ally)?|fierce(ly)?|torrential|blinding|towering|ferocious(ly)?|crushing|explosive|overwhelming|howling|raging|breathtaking|stunning|epic|immense|colossal|piercing|razor-sharp|hyper-?\w+|ultra-?\w+|incredibl[ey]|deeply|heavily)\b/gi;
/** What the grader must know that the prompt does not say. */
export const knowing = (
  f: Flow,
  facts: string,
  r: [Turn, Check],
  more: Check = {},
): [Turn, Check] => {
  f.judge = { ...f.judge, facts };
  return [r[0], { ...r[1], ...more }];
};
/** Finishes the newest request, then sends a note on it the way the card button does. */
export async function note(f: Flow, text: string, o: { waiting?: boolean } = {}) {
  const last = required(f.cards.at(-1));
  if (!o.waiting && !latest(last).job_ids.length) await f.finish(last);
  const t = await f.ask(text, { card: last.id });
  return { t, card: t.made.at(-1) ?? t.revised.at(-1) };
}
export async function notes(f: Flow, messages: string[]) {
  let turn: Turn | undefined;
  for (const message of messages) turn = (await note(f, message)).t;
  return required(turn);
}
export function judged(
  f: Flow,
  t: Turn,
  before: string,
  asks: string[],
  keep: Record<string, RegExp>,
  want: RegExp,
  echo: RegExp[],
  o: { one?: boolean } = {},
): [Turn, Check] {
  const card = t.made.at(-1) ?? t.revised.at(-1),
    after = f.req(card)?.prompt ?? '';
  const lost = Object.entries(keep)
    .filter(([, re]) => !re.test(after))
    .map(([k]) => k);
  const known = (before + ' ' + asks.join(' ')).toLowerCase();
  const shout = [...after.matchAll(loud)]
    .map((m) => m[0].toLowerCase())
    .filter((w) => !known.includes(w));
  const pasted = echo.flatMap((re) => re.exec(after)?.[0] ?? []);
  f.judge = {
    before,
    asks,
    after,
    workflow: card?.workflow ?? '',
    lost,
    loud: shout,
    echo: pasted,
  };
  return [
    t,
    {
      one: o.one === false || t.made.length + t.revised.length === 1,
      change: want.test(after),
      details: !lost.length,
      words: !pasted.length,
      calm: !shout.length,
    },
  ];
}
export const start = async (f: Flow, prompt: string) =>
  required(
    (
      await f.past(
        'the scene we talked about',
        'text-to-image',
        [mk({ prompt })],
        'I prepared the scene.',
      )
    )[0],
  );
export const omit = (k: Record<string, RegExp>, ...drop: string[]) =>
  Object.fromEntries(Object.entries(k).filter(([n]) => !drop.includes(n)));

export const filmKeep: Record<string, RegExp> = {
  hair: /silver hair/i,
  bun: /loose bun/i,
  coat: /dark blue wool coat/i,
  scarf: /cream scarf/i,
  rowboats: /rowboats/i,
  compass: /brass compass/i,
  lid: /scratched lid/i,
  four: /four seconds|00:04/i,
  nine: /nine seconds|00:09/i,
  ferry: /white ferry/i,
  breath: /breath/i,
  push: /pushes in/i,
  rope: /creaking rope/i,
  horn: /ferry horn/i,
  cello: /cello/i,
  grain: /35mm film grain/i,
};

/** A made-up LoRA, known only by its name, a short category and its trigger words. */
export function lora(f: Flow, name: string, about: string, trigger_words: string[]) {
  const slug = name.toLowerCase().replaceAll(' ', '-');
  const loras = f.s.jobs.loras;
  loras.applySources(
    slug,
    [
      {
        name: slug + '.safetensors',
        route: 'image',
        source: {
          provider: 'civitai',
          model_id: 1,
          version_id: 1,
          file_id: slug.length,
          url: 'https://civitai.com/api/download/models/1',
          sha256: 'a'.repeat(64),
          size_bytes: 1000,
        },
      },
    ],
    {
      name,
      description: about,
      default_scale: 1,
      trigger_words,
      availability: 'all',
      enabled: true,
    },
  );
  return required(loras.list('sfw').find((l) => l.name === name)).id;
}

export const cook = `A father and his teenage daughter stand side by side at a stove in a narrow apartment kitchen. The father, on the left, is a stocky man in his forties with a shaved head and a tattoo of a swallow on his forearm, wearing a faded gray t-shirt and a striped apron. He stirs a dented steel pot of beef stew with a wooden spoon, a broad grin on his face. The daughter, on the right, is tall with curly red hair tied back with a green ribbon and wears an oversized denim shirt with rolled sleeves. She holds a chipped blue plate in both hands. A few onion skins lie on the counter. Behind them, white square tiles, a shelf of spice jars and a small radio. Medium shot from the front at eye level, 35mm lens. Warm light from a bulb over the stove, cool window light from the right. Color photograph with natural skin texture.`;
export const cookKeep: Record<string, RegExp> = {
  shaved: /shaved head/i,
  tattoo: /swallow/i,
  tshirt: /gray t-shirt/i,
  apron: /striped apron/i,
  spoon: /wooden spoon/i,
  stew: /stew/i,
  pot: /dented/i,
  hair: /curly red hair/i,
  ribbon: /green ribbon/i,
  denim: /denim shirt/i,
  plate: /blue plate/i,
  tiles: /tiles/i,
  jars: /spice jars/i,
  radio: /radio/i,
  lens: /35mm/i,
};

export const band = `A singer and a guitarist perform on the small wooden stage of a neighborhood bar. The singer, at center, is a broad-shouldered woman in her thirties with cropped bleached hair and a gap in her front teeth, wearing a sleeveless red velvet dress and white sneakers. She holds a silver microphone in her left hand and sings with her eyes closed. The guitarist, to her right, is a thin older man with a drooping gray mustache, wearing a black felt hat and a plaid shirt, playing a scratched sunburst electric guitar. A coiled yellow cable lies across the boards. Behind them, a patched green curtain and a string of round bulbs. Dust hangs in the light. Medium wide shot from the front at stage height, 40mm lens. Warm bulb light from above, a blue neon glow from the left. Color photograph with slight grain.`;
export const bandKeep: Record<string, RegExp> = {
  hair: /cropped bleached hair/i,
  gap: /gap/i,
  dress: /red velvet dress/i,
  sneakers: /white sneakers/i,
  mic: /silver microphone/i,
  mustache: /gray mustache/i,
  hat: /black felt hat/i,
  plaid: /plaid shirt/i,
  guitar: /sunburst/i,
  cable: /yellow cable/i,
  stage: /stage/i,
  curtain: /green curtain/i,
  bulbs: /bulbs/i,
  lens: /40mm/i,
  grain: /grain/i,
};

export const dinner =
  'A woman in a yellow sweater and a small boy eat soup at a round table in a dim dining room. She sits on the left, he sits on the right with both elbows on the table. A lamp hangs over the table. Medium shot from the front at eye level. Color photograph.';
export const chess = `Two old men play chess at a stone table in a city park. The man on the left is thin and bald with a long white beard, wearing a navy cardigan with a hole at the elbow and corduroy trousers. He leans over the board with one finger on a black bishop. The man on the right is heavyset with thick eyebrows and a flat tweed cap, wearing a mustard scarf and a gray overcoat, his arms folded. A paper cup of coffee and a small brass timer stand beside the board. Fallen yellow leaves lie on the table and the ground. Behind them, a woman pushes a red stroller along a path lined with bare trees. Medium shot from the side at eye level, 50mm lens. Overcast afternoon light. Color photograph.`;
export const dino = `A watercolor of a green dinosaur and a small girl having a tea party on a round rug in a bedroom. The dinosaur, on the left, has a yellow belly and orange spikes and holds a tiny pink cup between two claws. The girl, on the right, has two black braids, a striped purple dress and bare feet, and pours tea from a white pot with a blue bird on it. A stuffed rabbit sits between them with its own cup. Behind them, a bunk bed with a star blanket and a window with rain running down the glass. Wide shot from the front, low, at the height of the rug. Soft gray daylight. Loose brush strokes on rough paper.`;

export type Scenarios = Record<string, (f: Flow) => Promise<[Turn, Check]>>;

export const market =
  'Three generations of a family sell fruit at a covered market stall. The grandmother, on the left, is tiny and hunched with a floral headscarf and a brown shawl, weighing figs on a hanging scale. The father, in the middle, is tall with a black moustache and a stained white apron, and hands a paper bag across the counter. The son, on the right, is about ten with a missing front tooth and a red football shirt, and balances an orange on his head. Crates of figs, lemons and pomegranates fill the front of the stall. A handwritten sign reads "FIGS 3". Behind them, a green tiled wall and a ceiling fan. Medium wide shot from the customer\'s side at chest height, 35mm lens. Daylight falls through a skylight. Color photograph.';

export const robot =
  "integrated_multimodal_description: [Shot 1] Stop-motion animation, a medium-wide shot of a workshop at dawn. A small copper robot with a dented head and one green eye sits on a workbench between a jar of screws and a desk lamp. An old woman in round glasses and a gray work coat stands behind the bench and winds a key in the robot's back three times. [Shot 2] At 00:04.000, the camera cuts to a close-up of the robot. Its green eye lights up and its head turns slowly to the left. [Shot 3] At 00:07.000, the camera cuts to a medium shot of both. The robot raises its right arm and the woman touches its hand with one finger. The camera holds still.\noverall_soundscape: The ratchet of the key, a soft whir, birds outside.\nnon_diegetic_music: A few slow music-box notes.";
