// Runs oxlint with type information and holds old violations to a ratchet.
//   node scripts/lint.ts           fail on any violation not covered by lint-baseline.json
//   node scripts/lint.ts --update  lower lint-baseline.json after fixes (never adds entries)
//   node scripts/lint.ts --init    record every current violation (one-time adoption only)
// New files must be clean. A file's count for a rule may only go down.
import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { Type } from 'typebox';
import { Value } from 'typebox/value';

const BASELINE = 'lint-baseline.json';
const args = new Set(process.argv.slice(2));
const Report = Type.Object({
  diagnostics: Type.Array(
    Type.Object({
      filename: Type.String(),
      code: Type.String(),
      message: Type.String(),
      labels: Type.Optional(
        Type.Array(Type.Object({ span: Type.Object({ line: Type.Number() }) })),
      ),
    }),
  ),
});
const Counts = Type.Record(Type.String(), Type.Record(Type.String(), Type.Number()));
type Counts = Record<string, Record<string, number>>;

// oxlint exits non-zero when it reports violations, so read its output either way.
const { stdout } = spawnSync(
  process.execPath,
  ['node_modules/oxlint/bin/oxlint', '--type-aware', '--format', 'json'],
  { encoding: 'utf8', maxBuffer: 256 * 1024 * 1024 },
);
const report: unknown = JSON.parse(stdout);
if (!Value.Check(Report, report)) throw Error('Unexpected oxlint output.');
const diagnostics = report.diagnostics.map((d) => ({
  file: d.filename.replaceAll('\\', '/'),
  rule: d.code.replace(/^[\w-]+\((.+)\)$/, '$1'),
  line: d.labels?.[0]?.span.line ?? 0,
  message: d.message,
}));
const counts: Counts = {};
for (const { file, rule } of diagnostics) {
  const rules = (counts[file] ??= {});
  rules[rule] = (rules[rule] ?? 0) + 1;
}
const sorted = <T>(object: Record<string, T>) =>
  Object.fromEntries(Object.entries(object).sort(([a], [b]) => a.localeCompare(b)));
const total = (all: Counts) =>
  Object.values(all)
    .flatMap((rules) => Object.values(rules))
    .reduce((a, b) => a + b, 0);

if (args.has('--init')) {
  const all = sorted(Object.fromEntries(Object.entries(counts).map(([f, r]) => [f, sorted(r)])));
  writeFileSync(BASELINE, JSON.stringify(all, null, 2) + '\n');
  console.log(`Recorded ${diagnostics.length} existing violations in ${BASELINE}.`);
  process.exit(0);
}

const baseline: unknown = existsSync(BASELINE) ? JSON.parse(readFileSync(BASELINE, 'utf8')) : {};
if (!Value.Check(Counts, baseline)) throw Error(`${BASELINE} must map files to rule counts.`);
const failures = [];
for (const [file, rules] of Object.entries(counts)) {
  for (const [rule, count] of Object.entries(rules)) {
    const allowed = baseline[file]?.[rule] ?? 0;
    if (count > allowed) failures.push({ file, rule, count, allowed });
  }
}

if (args.has('--update')) {
  const next: Counts = {};
  for (const [file, rules] of Object.entries(baseline)) {
    for (const [rule, allowed] of Object.entries(rules)) {
      const count = Math.min(allowed, counts[file]?.[rule] ?? 0);
      if (count > 0) (next[file] ??= {})[rule] = count;
    }
  }
  writeFileSync(BASELINE, JSON.stringify(sorted(next), null, 2) + '\n');
  console.log(`${BASELINE}: ${total(baseline)} -> ${total(next)} baselined violations.`);
}

if (failures.length) {
  for (const { file, rule, count, allowed } of failures) {
    console.error(`${file}  ${rule}  ${count} found, ${allowed} allowed`);
    for (const d of diagnostics.filter((x) => x.file === file && x.rule === rule))
      console.error(`  ${file}:${d.line}  ${d.message}`);
  }
  console.error(
    `\n${failures.length} rule/file pairs have new violations. Fix them; do not baseline them.`,
  );
  process.exit(1);
}
console.log(`Lint clean. ${total(baseline)} older violations remain in ${BASELINE}.`);
