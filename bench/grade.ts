import { readFileSync, writeFileSync } from 'node:fs';
import { Type } from 'typebox';
import { Value } from 'typebox/value';

const Judge = Type.Object({
  before: Type.String(),
  asks: Type.Array(Type.String()),
  after: Type.String(),
  workflow: Type.String(),
  facts: Type.Optional(Type.String()),
});
const Mistakes = Type.Array(Type.Object({ kind: Type.String(), what: Type.String() }));
const Row = Type.Object({
  name: Type.String(),
  rep: Type.Integer(),
  ok: Type.Boolean(),
  tools: Type.Array(Type.String()),
  calls: Type.Number(),
  cost: Type.Number(),
  check: Type.Record(Type.String(), Type.Boolean()),
  judge: Type.Optional(Judge),
  seen: Type.Optional(Mistakes),
});
const Reply = Type.Object({
  choices: Type.Array(Type.Object({ message: Type.Object({ content: Type.String() }) })),
  usage: Type.Optional(Type.Object({ cost: Type.Optional(Type.Number()) })),
});
const Winner = Type.Object({ better: Type.Enum(['1', '2', 'tie']), why: Type.String() });
function rows(file: string) {
  return readFileSync(file, 'utf8')
    .split('\n')
    .filter(Boolean)
    .map((line) => {
      const row: unknown = JSON.parse(line);
      if (!Value.Check(Row, row)) throw Error('Invalid benchmark row');
      return row;
    });
}
const [mode, file, other] = process.argv.slice(2);
if (!file) throw Error('Expected score, judge or compare and a results file');
const data = rows(file);
const key = process.env.OPENROUTER_API_KEY;
let cost = 0;
async function judge(system: string, user: string, max_tokens: number) {
  for (let i = 0; i < 4; i++) {
    try {
      const response = await fetch('https://openrouter.ai/api/v1/chat/completions', {
        method: 'POST',
        headers: { authorization: 'Bearer ' + key, 'content-type': 'application/json' },
        body: JSON.stringify({
          model: 'anthropic/claude-sonnet-5.5',
          max_tokens,
          messages: [
            { role: 'system', content: system },
            { role: 'user', content: user },
          ],
        }),
      });
      const body: unknown = await response.json();
      if (!Value.Check(Reply, body)) throw Error('Invalid judge reply');
      cost += body.usage?.cost ?? 0;
      const text = body.choices[0]?.message.content ?? '';
      const result: unknown = JSON.parse(text.slice(text.indexOf('{'), text.lastIndexOf('}') + 1));
      return result;
    } catch {
      await new Promise((resolve) => setTimeout(resolve, 2000));
    }
  }
  return undefined;
}
const sys = `A user gives short casual notes and an assistant writes a prompt for an image or video model. You see two versions. Pick the one a careful art director would rather send: it shows what the user meant, keeps the starting prompt's unaffected details on the right person, matches the strength of the user's words, uses clear standard camera and action wording, is consistent with its own camera, and is not padded or melodramatic. Duration, orientation and count are set elsewhere. A new camera may drop what it cannot see. Reply only JSON {"better":"1"|"2"|"tie","why":"one short sentence"}`;
const rubric = `An assistant turns a user's casual notes into a prompt for an image or video model. Imagine the model draws exactly what the prompt says, filling anything unsaid with ordinary choices. Now look at that picture as the user who wrote the notes and list the MISTAKES they would notice and complain about. Kinds:
- note: a note is not carried out, is carried out in the wrong place or on the wrong person, or goes clearly further than asked.
- lost: something from the starting prompt that no note touched, and that the camera still shows, is gone, changed or on another person. Only count things a person would miss in the picture: a person, garment, prop, action, place, medium. Not a lens number, focus wording or which of two shot-size names is used.
- clash: the prompt contradicts itself or physics in a way that would spoil the picture: three hands' worth of actions, a face described while the camera is behind it, a tabletop seen from the floor, two times of day.
- words: the user's chat words sit in the prompt as text a model would misread, or it says what is absent.
- strength: melodrama, or people or events the user did not ask for.
- format: only for video. Text and image prompts are one paragraph. The reference-image format ("<Subject 1> is ...", "The target image shows ...", "fully preserved") is required for reference prompts and is correct. Labelled fields and [Shot N] are required for other videos.
Do not list: wording taste, possible improvements, reasonable small additions, details that a new camera, light or place would naturally hide or change, or things set outside the prompt (duration, orientation, count, silence). Two careful people must agree it is a mistake. Most good prompts have none.
Return only JSON: {"mistakes":[{"kind":"...","what":"short, quoting the prompt"}]}`;

if (mode === 'score') {
  for (const name of new Set(data.map((r) => r.name))) {
    const group = data.filter((r) => r.name === name);
    const missed: Record<string, number> = {};
    for (const [k, v] of group.flatMap((row) => Object.entries(row.check)))
      if (!v) missed[k] = (missed[k] ?? 0) + 1;
    console.log(
      name,
      group.filter((r) => r.ok).length + '/' + group.length,
      'rejected',
      group.filter((r) => r.tools.some((t) => t.includes('!'))).length,
      'calls',
      (group.reduce((n, r) => n + r.calls, 0) / group.length).toFixed(1),
      missed,
    );
  }
  console.log(
    'TOTAL',
    data.filter((r) => r.ok).length + '/' + data.length,
    'cost $' + data.reduce((n, r) => n + r.cost, 0).toFixed(2),
  );
} else {
  if (!key?.trim()) throw Error('Set OPENROUTER_API_KEY');
  if (mode !== 'judge' && (mode !== 'compare' || !other))
    throw Error('Expected judge or compare with two files');
  const baseline = mode === 'compare' && other ? rows(other) : [];
  const candidates = data.filter((r) => r.judge);
  const work = candidates.values();
  const totals = { A: 0, B: 0, tie: 0 };
  await Promise.all(
    Array.from({ length: 10 }, async () => {
      for (const a of work) {
        const j = a.judge;
        if (!j) continue;
        if (mode === 'judge') {
          const user = `Workflow: ${j.workflow}\n${j.facts ? '\nWHAT IS KNOWN: ' + j.facts + '\n' : ''}\nSTARTING PROMPT:\n${j.before || '(none, this is a new idea)'}\n\nUSER NOTES, in order:\n${j.asks.map((note, i) => `${i + 1}. ${note}`).join('\n') || "1. tone it down, it's too dramatic, more like a regular rainy day"}\n\nPROMPT TO CHECK:\n${j.after || '(nothing was written)'}`;

          const result = await judge(rubric, user, 1500);
          if (Value.Check(Type.Object({ mistakes: Mistakes }), result)) a.seen = result.mistakes;
          continue;
        }
        const b = baseline.find((r) => r.name === a.name && r.rep === a.rep)?.judge;
        if (!b) continue;
        const flip = Math.random() < 0.5;
        const [x, y] = flip ? [b, j] : [j, b];
        const user = `Workflow: ${j.workflow}\nSTARTING PROMPT:\n${a.name.startsWith('s:') ? '(from earlier in a long session)' : j.before || '(new idea)'}\n\nNOTES:\n${j.asks.join('\n') || "tone it down, it's too dramatic, more like a regular rainy day"}\n\nVERSION 1:\n${x.after || '(nothing)'}\n\nVERSION 2:\n${y.after || '(nothing)'}`;

        const result = await judge(sys, user, 800);
        if (!Value.Check(Winner, result)) continue;
        const winner =
          result.better === 'tie' ? 'tie' : (result.better === '1') === flip ? 'B' : 'A';
        totals[winner]++;
        console.log(a.name, a.rep, winner, result.why);
      }
    }),
  );
  if (mode === 'judge') {
    writeFileSync(file + '.seen', candidates.map((r) => JSON.stringify(r)).join('\n'));
    console.log(
      'CLEAN',
      candidates.filter((r) => r.seen?.length === 0).length + '/' + candidates.length,
      'ungraded',
      candidates.filter((r) => !r.seen).length,
    );
  } else
    console.log(
      'TOTAL',
      totals,
      'unmatched or ungraded',
      candidates.length - totals.A - totals.B - totals.tie,
    );
  console.log('cost $' + cost.toFixed(2));
}
