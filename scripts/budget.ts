// Measures tracked source per area and enforces the size budgets in budget.json.
//   node scripts/budget.ts          check against budget.json (CI)
//   node scripts/budget.ts --write  lower budget.json to the current size (never raises it)
//   node scripts/budget.ts --json   print the measurement as JSON
import { execFileSync } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';
import { Type } from 'typebox';
import { Value } from 'typebox/value';

const SOURCE = /\.(ts|tsx|mts|cts|js|mjs|cjs|css|py)$/;
const AREAS = ['web', 'server', 'shared', 'worker', 'tests', 'scripts'] as const;
const METRICS = ['files', 'lines'] as const;
const BUDGET_FILE = 'budget.json';
const Budget = Type.Record(
  Type.String(),
  Type.Object({ files: Type.Optional(Type.Number()), lines: Type.Optional(Type.Number()) }),
);

function measure() {
  const files = execFileSync('git', ['ls-files', '--cached', '--others', '--exclude-standard'], {
    encoding: 'utf8',
  })
    .split('\n')
    .filter((file) => SOURCE.test(file));
  const result = new Map<string, { files: number; lines: number; bytes: number }>(
    AREAS.map((area) => [area, { files: 0, lines: 0, bytes: 0 }]),
  );
  for (const file of files) {
    const size = result.get(file.split('/')[0] ?? '');
    if (!size) continue;
    let text;
    try {
      text = readFileSync(file, 'utf8');
    } catch {
      continue; // Deleted in the working tree but still in the index.
    }
    size.files += 1;
    size.lines += text.split('\n').filter((line) => line.trim() !== '').length;
    size.bytes += Buffer.byteLength(text);
  }
  return Object.fromEntries(result);
}

const current = measure();
const args = new Set(process.argv.slice(2));

if (args.has('--json')) {
  console.log(JSON.stringify(current, null, 2));
  process.exit(0);
}

const budget: unknown = JSON.parse(readFileSync(BUDGET_FILE, 'utf8'));
if (!Value.Check(Budget, budget))
  throw Error(`${BUDGET_FILE} must map areas to file and line limits.`);
const rows = [];
let failed = false;
for (const area of AREAS) {
  for (const metric of METRICS) {
    const limit = budget[area]?.[metric];
    const value = current[area]?.[metric] ?? 0;
    const over = limit !== undefined && value > limit;
    failed ||= over;
    rows.push(
      `${area.padEnd(8)} ${metric.padEnd(6)} ${String(value).padStart(7)} / ${String(limit ?? '-').padStart(7)}${over ? '  OVER BUDGET' : ''}`,
    );
  }
}
console.log(rows.join('\n'));

if (args.has('--write')) {
  for (const area of AREAS) {
    const limits = (budget[area] ??= {});
    for (const metric of METRICS) {
      const value = current[area]?.[metric] ?? 0;
      limits[metric] = Math.min(limits[metric] ?? value, value);
    }
  }
  writeFileSync(BUDGET_FILE, JSON.stringify(budget, null, 2) + '\n');
  console.log(`\nLowered ${BUDGET_FILE} to the current size where it shrank.`);
} else if (failed) {
  console.error(
    `\nOver budget. Delete code to make room, or raise the number in ${BUDGET_FILE} with a reason in the PR.`,
  );
  process.exit(1);
}
