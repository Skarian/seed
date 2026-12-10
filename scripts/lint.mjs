// Runs oxlint with type information and holds old violations to a ratchet.
//   node scripts/lint.mjs           fail on any violation not covered by lint-baseline.json
//   node scripts/lint.mjs --update  lower lint-baseline.json after fixes (never adds entries)
//   node scripts/lint.mjs --init    record every current violation (one-time adoption only)
// New files must be clean. A file's count for a rule may only go down.
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';

const BASELINE = 'lint-baseline.json';
const args = new Set(process.argv.slice(2));

if (!existsSync('dist/server')) {
  // Scripts that import ../dist/server only get types after a build; without one the counts drift.
  console.error('Run `npm run build` first: type-aware lint reads the compiled server in dist/.');
  process.exit(1);
}

function lint() {
  let output;
  try {
    output = execFileSync(
      process.execPath,
      ['node_modules/oxlint/bin/oxlint', '--type-aware', '--format', 'json'],
      {
        encoding: 'utf8',
        maxBuffer: 256 * 1024 * 1024,
      },
    );
  } catch (error) {
    output = error.stdout; // oxlint exits non-zero when it reports violations.
  }
  return JSON.parse(output).diagnostics.map((d) => ({
    file: d.filename.replaceAll('\\', '/'),
    rule: d.code.replace(/^[\w-]+\((.+)\)$/, '$1'),
    line: d.labels?.[0]?.span?.line ?? 0,
    message: d.message,
  }));
}

const diagnostics = lint();
const counts = {};
for (const { file, rule } of diagnostics) {
  counts[file] ??= {};
  counts[file][rule] = (counts[file][rule] ?? 0) + 1;
}
const sorted = (object) =>
  Object.fromEntries(Object.entries(object).sort(([a], [b]) => a.localeCompare(b)));

if (args.has('--init')) {
  const all = sorted(Object.fromEntries(Object.entries(counts).map(([f, r]) => [f, sorted(r)])));
  writeFileSync(BASELINE, JSON.stringify(all, null, 2) + '\n');
  console.log(`Recorded ${diagnostics.length} existing violations in ${BASELINE}.`);
  process.exit(0);
}

const baseline = existsSync(BASELINE) ? JSON.parse(readFileSync(BASELINE, 'utf8')) : {};
const failures = [];
for (const [file, rules] of Object.entries(counts)) {
  for (const [rule, count] of Object.entries(rules)) {
    const allowed = baseline[file]?.[rule] ?? 0;
    if (count > allowed) failures.push({ file, rule, count, allowed });
  }
}

if (args.has('--update')) {
  const next = {};
  for (const [file, rules] of Object.entries(baseline)) {
    for (const [rule, allowed] of Object.entries(rules)) {
      const count = Math.min(allowed, counts[file]?.[rule] ?? 0);
      if (count > 0) (next[file] ??= {})[rule] = count;
    }
  }
  writeFileSync(BASELINE, JSON.stringify(sorted(next), null, 2) + '\n');
  const before = Object.values(baseline)
    .flatMap(Object.values)
    .reduce((a, b) => a + b, 0);
  const after = Object.values(next)
    .flatMap(Object.values)
    .reduce((a, b) => a + b, 0);
  console.log(`${BASELINE}: ${before} -> ${after} baselined violations.`);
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
const remaining = Object.values(baseline)
  .flatMap(Object.values)
  .reduce((a, b) => a + b, 0);
console.log(`Lint clean. ${remaining} older violations remain in ${BASELINE}.`);
