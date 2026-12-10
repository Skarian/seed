// Scores how feedback turns were folded into generation prompts.
// Usage: node scripts/eval/score-feedback.mjs RUN.json [RUN2.json ...]
// verbatim4: share of the feedback's 4-word sequences found verbatim in the new prompt.
// longest: longest run of feedback words copied verbatim.
// directive: instruction phrasing that leaked into the prompt ("should be", "make it", ...).
// exact: required quoted strings from the scenario that survived.
import { readFileSync } from 'node:fs';
const words = (t) =>
  t
    .toLowerCase()
    .replace(/[“”"’']/g, '')
    .replace(/[^a-z0-9\s]/g, ' ')
    .split(/\s+/)
    .filter(Boolean);
const grams = (w, n) =>
  new Set(w.slice(0, Math.max(0, w.length - n + 1)).map((_, i) => w.slice(i, i + n).join(' ')));
function longest(a, b) {
  let best = 0;
  const s = ' ' + b.join(' ') + ' ';
  for (let i = 0; i < a.length; i++)
    for (let j = i + best + 1; j <= a.length; j++) {
      if (s.includes(' ' + a.slice(i, j).join(' ') + ' ')) best = j - i;
      else break;
    }
  return best;
}
const directive =
  /\b(should be|should look|make it|make the|needs? (?:more|less|to)|more \w+ish|less \w+|instead of|not at|i want|i like|honestly|too (?:bright|clean|nice)|add (?:a|an|some)|now add)\b/gi;
for (const file of process.argv.slice(2)) {
  const run = JSON.parse(readFileSync(file, 'utf8'));
  const rows = [];
  for (const r of run.results) {
    if (r.error) {
      rows.push({ id: r.id, error: r.error });
      continue;
    }
    let prev = null;
    for (const t of r.turns) {
      const card = t.cards.at(-1);
      if (t.feedback) {
        if (!card) {
          rows.push({ id: r.id, feedback: t.user.slice(0, 40), nocard: true });
          continue;
        }
        const fw = words(t.user),
          pw = words(card.prompt),
          pg = grams(pw, 4),
          fg = [...grams(fw, 4)];
        const quoted = [...t.user.matchAll(/"([^"]+)"/g)].map((m) => m[1]);
        rows.push({
          id: r.id,
          verbatim4: fg.length ? +(fg.filter((g) => pg.has(g)).length / fg.length).toFixed(2) : 0,
          longest: longest(fw, pw),
          directive: [...card.prompt.matchAll(directive)].map((m) => m[0].toLowerCase()),
          exact: quoted.length
            ? `${quoted.filter((q) => card.prompt.includes(q)).length}/${quoted.length}`
            : '-',
          words: pw.length,
          prevWords: prev ? words(prev).length : null,
        });
      }
      if (card) prev = card.prompt;
    }
  }
  const ok = rows.filter((x) => x.verbatim4 !== undefined);
  const mean = (k) => (ok.reduce((s, x) => s + x[k], 0) / ok.length).toFixed(2);
  console.log(`\n== ${file}`);
  for (const x of rows) console.log(JSON.stringify(x));
  console.log(
    `feedback turns ${ok.length}/${rows.length} | mean verbatim4 ${mean('verbatim4')} | mean longest ${mean('longest')} | directive leaks ${ok.reduce((s, x) => s + x.directive.length, 0)}`,
  );
}
