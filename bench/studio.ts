import path from 'node:path';
import sharp from 'sharp';
import { Type } from 'typebox';
import { readFileSync, existsSync, appendFileSync, copyFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { Value } from 'typebox/value';
import { allCards, latest } from '../server/chat/store.js';
import { type Studio, toolCalls, sse } from '../tests/chat-fixture.js';
import { type WorkflowId } from '../shared/studio.js';
import { ffmpegPath } from '../server/core/runtime.js';
import { execFileSync } from 'node:child_process';
// Multi-step chat scenarios against the real model, with synthetic content only.
export function required<T>(value: T | null | undefined): T {
  if (value == null) throw Error('Missing synthetic fixture');
  return value;
}
const Generated = Type.Object({
  choices: Type.Array(
    Type.Object({
      message: Type.Object({
        images: Type.Array(Type.Object({ image_url: Type.Object({ url: Type.String() }) })),
      }),
    }),
  ),
  usage: Type.Optional(Type.Object({ cost: Type.Optional(Type.Number()) })),
});

export const KEY = process.env.OPENROUTER_API_KEY;
export const OUT = path.resolve('.local/bench', Date.now() + '.jsonl');
export const REPS = Number(process.env.EVAL_REPS ?? 1);
export const ONLY = process.env.EVAL_ONLY?.split(',');
export const video = path.resolve('.local/bench/flow.mp4');
const hex: Record<string, string> = {
  red: '#d01c1c',
  blue: '#1f49c9',
  white: '#eeeeee',
  gray: '#999',
};
const things: Record<string, string> = {
  mug: 'M70 -130H110Q150 -130 150 -90T110 -45H70M-80 -170H75V0H-80Z',
  car: 'M-160 -40V-85H-110L-70 -140H55L100 -85H155V-40ZM-125 -35a35 35 0 1 0 70 0a35 35 0 1 0 -70 0M55 -35a35 35 0 1 0 70 0a35 35 0 1 0 -70 0',
  tree: 'M-15 0V-90H-90L0 -240L90 -90H15V0Z',
};
const draw = (thing: string, color: string) =>
  sharp(
    Buffer.from(
      `<svg xmlns="http://www.w3.org/2000/svg" width="1024" height="576"><rect width="1024" height="576" fill="#cfe3ea"/><rect y="430" width="1024" height="146" fill="#d8c7a5"/><g transform="translate(512,470)"><path d="${things[thing]}" fill="${hex[color]}" stroke="#222" stroke-width="5"/></g></svg>`,
    ),
  ).png();
/** A picture that follows a synthetic prompt, made once and cached. */
const making = new Map<string, Promise<string>>();
export function picture(prompt: string, from?: string) {
  const key = createHash('sha256')
    .update(prompt + (from ? createHash('sha256').update(readFileSync(from)).digest('hex') : ''))
    .digest('hex')
    .slice(0, 20);
  const file = path.resolve('.local/bench/pics', key + '.png');
  const task =
    making.get(key) ??
    (async () => {
      if (existsSync(file)) return file;
      for (let k = 0; ; k++)
        try {
          const content = [
            { type: 'text', text: (from ? 'Edit this picture. ' : 'Make one picture. ') + prompt },
            ...(from
              ? [
                  {
                    type: 'image_url',
                    image_url: {
                      url: 'data:image/png;base64,' + readFileSync(from).toString('base64'),
                    },
                  },
                ]
              : []),
          ];
          const d: unknown = await (
            await fetch('https://openrouter.ai/api/v1/chat/completions', {
              method: 'POST',
              headers: { authorization: `Bearer ${KEY}`, 'content-type': 'application/json' },
              body: JSON.stringify({
                model: 'google/gemini-3.1-flash-lite-image',
                modalities: ['image', 'text'],
                messages: [{ role: 'user', content }],
              }),
            })
          ).json();
          if (!Value.Check(Generated, d)) throw Error('No generated image');
          await sharp(
            Buffer.from(
              required(d.choices[0]?.message.images[0]?.image_url.url.split(',')[1]),
              'base64',
            ),
          )
            .resize(1024, 1024, { fit: 'inside' })
            .png()
            .toFile(file);
          appendFileSync(OUT + '.pics', key + ' ' + (d.usage?.cost ?? 0) + '\n');
          return file;
        } catch (e) {
          if (k === 3) throw e;
          await new Promise((r) => setTimeout(r, 3000));
        }
    })();
  making.set(key, task);
  return task;
}
export type Card = ReturnType<typeof allCards>[number];
export type Setup = { name: 'create_request' | 'edit_request'; args: object };

export class Flow {
  live = false;
  script: (() => Response)[] = [];
  calls = 0;
  cost = 0;
  n = 0;
  judge?: object;
  times: number[] = [];
  s: Studio;
  id: string;
  constructor(s: Studio, id: string) {
    this.s = s;
    this.id = id;
  }
  get cards() {
    return allCards(this.s.chats.view(this.id));
  }
  req(card: Card | undefined) {
    return card && latest(card).request;
  }
  card(id: string) {
    return required(this.cards.find((c) => c.id === id));
  }
  insert(id: string, kind: string, rel: string, metadata: object) {
    this.s.db
      .prepare('INSERT INTO assets VALUES (?,?,?,?,?,?)')
      .run(
        id,
        kind,
        id,
        rel,
        JSON.stringify({ mode: 'sfw', state: 'ready', ...metadata }),
        '2026-01-01',
      );
  }
  /** What the next finished pictures show, when they do not follow their prompt. */
  shows?: string;
  async asset(id: string, thing: string, color = 'white', from?: string) {
    const rel = `media/originals/${id}.png`;
    if (things[thing]) await draw(thing, color).toFile(path.join(this.s.paths.data, rel));
    else copyFileSync(await picture(thing, from), path.join(this.s.paths.data, rel));
    this.insert(id, 'image', rel, {});
  }
  async wait() {
    for (let i = 0; i < 6000; i++) {
      const c = this.s.chats.view(this.id);
      if (!['thinking', 'preparing'].includes(c.activity)) return c;
      await new Promise((r) => setTimeout(r, 30));
    }
    throw Error('timeout');
  }
  send(text: string, o: { assets?: string[]; workflow?: WorkflowId; card?: string } = {}) {
    const c = this.s.chats.view(this.id);
    const number = this.cards.findIndex((x) => x.id === o.card) + 1;
    this.s.chats.send(this.id, {
      version: c.version,
      text: (o.card ? `[Request ${number}](request:${o.card}) ` : '') + text,
      assets: o.assets ?? [],
      ...(o.workflow ? { workflow: o.workflow } : {}),
    });
  }
  /** A finished earlier turn with scripted tool calls, so each test starts from an exact state. */
  async past(
    text: string,
    workflow: WorkflowId,
    calls: Setup[],
    reply: string,
    assets: string[] = [],
  ) {
    this.live = false;
    const before = this.cards.length;
    this.script = [
      () => toolCalls(calls.map((c, i) => ({ id: `s${++this.n}-${i}`, ...c }))),
      () => sse({ content: reply }),
    ];
    this.send(text, { assets, workflow });
    const c = await this.wait();
    if (c.error) throw Error('setup: ' + c.error);
    const failed = c.messages.at(-1)?.transcript?.steps.find((s) => s.state === 'failed');
    if (failed) throw Error('setup tool: ' + JSON.stringify(failed.result).slice(0, 400));
    return this.cards.length > before ? this.cards.slice(before) : [required(this.cards.at(-1))];
  }
  async finish(card: Card, thing = 'mug', color = 'red') {
    await this.s.chats.decide(this.id, card.id, latest(this.card(card.id)).number, 'approved');
    const fresh = latest(this.card(card.id));
    if (!fresh.job_ids.length) throw Error('not started: ' + fresh.start_error);
    const clip = card.workflow.endsWith('video');
    const r = fresh.request,
      source = r.references?.[0]?.asset_id;
    const drawn = !!source && /^(car|tree|pic|clip)/.test(source) && !this.shows;
    const seen = this.shows ?? (clip ? 'One frame from the middle of this video: ' : '') + r.prompt;
    this.shows = undefined;
    const from =
      source && !drawn && !clip
        ? path.join(this.s.paths.data, `media/originals/${source}.png`)
        : undefined;
    let still = video;
    if (clip && !drawn) {
      const png = await picture(seen, from);
      still = png.replace('.png', '.mp4');
      if (!existsSync(still))
        execFileSync(required(ffmpegPath), [
          '-loglevel',
          'error',
          '-y',
          '-loop',
          '1',
          '-i',
          png,
          '-t',
          '5',
          '-vf',
          'scale=640:-2',
          '-pix_fmt',
          'yuv420p',
          still,
        ]);
    }
    for (const id of fresh.job_ids) {
      const job = required(this.s.jobs.get(id));
      const out = `${clip ? 'clip' : 'pic'}-${crypto.randomUUID()}`;
      if (clip) {
        const rel = `media/originals/${out}.mp4`;
        copyFileSync(still, path.join(this.s.paths.data, rel));
        this.insert(out, 'video', rel, { duration: 5 });
      } else await this.asset(out, drawn ? thing : seen, color, from);
      this.s.jobs.save({ ...job, state: 'completed', outputs: [out] });
    }
    return fresh.job_ids;
  }
  async ask(text: string, o: Parameters<Flow['send']>[1] = {}, then?: () => void) {
    this.live = true;
    const before = structuredClone(this.cards);
    const from = Date.now();
    this.send(text, o);
    then?.();
    const c = await this.wait();
    this.times.push(Date.now() - from);
    const steps = c.messages
      .flatMap((m) => m.transcript?.steps ?? [])
      .filter((s) => !s.id.startsWith('s'));
    const cards = this.cards;
    const revised = cards
      .slice(0, before.length)
      .filter((x, i) => x.revisions.length > required(before[i]).revisions.length);
    this.live = false;
    return {
      made: cards.slice(before.length),
      revised,
      reply: c.messages.at(-1)?.text ?? '',
      error: c.error,
      tools: steps
        .filter((s) => s.kind === 'tool')
        .map(
          (s) =>
            `${s.name}${s.state === 'failed' ? '!' + JSON.stringify(s.result).slice(0, 300) : ''}`,
        ),
    };
  }
}
