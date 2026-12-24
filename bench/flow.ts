import { type Scenarios } from './fixtures.js';
import { requests } from './requests.js';
import { versions } from './versions.js';
import { workflows } from './workflows.js';
import { feedback } from './feedback.js';
import { writing } from './writing.js';
import { camera } from './camera.js';
import { references } from './references.js';
import { details } from './details.js';
import { actions } from './actions.js';
import { batches } from './batches.js';
import { revisions } from './revisions.js';
import { composition } from './composition.js';
import { Flow, required, KEY, OUT, REPS, video, ONLY } from './studio.js';
import { latest } from '../server/chat/store.js';
import { sse, type ProviderBody, withChats, colorVideo } from '../tests/chat-fixture.js';
import { appendFileSync, mkdirSync, writeFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { expect, it } from 'vitest';
const scenarios: Scenarios = {
  ...requests,
  ...versions,
  ...workflows,
  ...feedback,
  ...writing,
  ...camera,
  ...references,
  ...details,
  ...actions,
  ...batches,
  ...revisions,
  ...composition,
};
async function run(name: string, rep: number) {
  let f: Flow | undefined;
  let row: Record<string, unknown> = {};
  await withChats(
    async (studio) => {
      f = new Flow(studio, studio.chats.create('sfw').id);
      const [t, check] = await required(scenarios[name])(f);
      const cards = f.cards;
      row = {
        name,
        rep,
        ok: Object.values(check).every(Boolean) && !t.error,
        check,
        error: t.error,
        tools: t.tools,
        calls: f.calls,
        cost: f.cost,
        reply: t.reply,
        judge: f.judge,
        times: f.times,
        out: [...t.made, ...t.revised].map((c) => {
          const r = latest(c).request;
          return {
            w: c.workflow,
            based: c.based_on
              ? cards.findIndex((x) => x.id === c.based_on?.card_id) + 1
              : undefined,
            prompt: r.prompt,
            count: r.count,
            o: r.output,
            refs: r.references?.map((x) => x.role + ':' + x.asset_id),
          };
        }),
      };
    },
    async (body: ProviderBody, signal) => {
      if (!f) throw Error('Missing flow');
      const checking = /last pair of eyes|dropped by accident/.test(
        JSON.stringify(body.messages[0]),
      );
      if (!body.tools?.length && !checking) return sse({ content: 'Title' });
      if (checking && !f.live) return sse({ content: 'skip' });
      if (!checking && !f.live) return (f.script.shift() ?? (() => sse({ content: 'Ready.' })))();
      f.calls++;
      for (let tries = 0; ; tries++) {
        const response = await fetch('https://openrouter.ai/api/v1/chat/completions', {
          method: 'POST',
          signal,
          headers: { authorization: `Bearer ${KEY}`, 'content-type': 'application/json' },
          body: JSON.stringify(body),
        });
        if ((response.status === 429 || response.status >= 500) && tries < 5) {
          await new Promise((r) => setTimeout(r, 3000 * (tries + 1)));
          continue;
        }
        const text = await response.text();
        if (!response.ok) appendFileSync(OUT + '.err', name + ' HTTP ' + response.status + '\n');
        f.cost += Number(/"cost":([\d.e-]+)/.exec(text)?.[1] ?? 0);
        return new Response(text, {
          status: response.status,
          headers: { 'content-type': response.headers.get('content-type') ?? 'text/event-stream' },
        });
      }
    },
  );
  appendFileSync(OUT, JSON.stringify(row) + '\n');
}
it(
  'flows',
  async () => {
    if (!KEY?.trim()) throw Error('Set OPENROUTER_API_KEY to run the paid chat benchmark.');
    if (!Number.isSafeInteger(REPS) || REPS < 1) throw Error('Invalid EVAL_REPS');
    console.log('Results', OUT);
    mkdirSync('.local/bench/pics', { recursive: true });
    await colorVideo(video, '320x180', [['red', 5]]);
    writeFileSync(OUT, '');
    writeFileSync(OUT + '.err', '');
    const names = Object.keys(scenarios).filter((n) => !ONLY || ONLY.some((o) => n.includes(o)));
    if (!names.length) throw Error('No matching scenarios');
    let errors = 0;
    const work = Array.from({ length: REPS }, (_, rep) => names.map((n) => [n, rep] as const))
      .flat()
      .values();
    await Promise.all(
      Array.from({ length: 8 }, async () => {
        for (const [n, rep] of work)
          try {
            await run(n, rep);
          } catch (e) {
            errors++;
            appendFileSync(
              OUT + '.err',
              n + ': ' + String(e instanceof Error ? e.stack : e).slice(0, 500) + '\n',
            );
          }
      }),
    );
    execFileSync(process.execPath, ['bench/grade.ts', 'score', OUT], { stdio: 'inherit' });
    expect(errors, 'See ' + OUT + '.err').toBe(0);
  },
  3_000_000 * REPS,
);
