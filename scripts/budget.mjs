// Measures tracked source per area and enforces the size budgets in budget.json.
//   node scripts/budget.mjs          check against budget.json (CI)
//   node scripts/budget.mjs --write  lower budget.json to the current size (never raises it)
//   node scripts/budget.mjs --json   print the measurement as JSON
import { execFileSync } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';

const SOURCE = /\.(ts|tsx|mts|cts|js|mjs|cjs|css|py)$/;
const AREAS = ['web', 'server', 'shared', 'worker', 'tests', 'scripts'];
const BUDGET_FILE = 'budget.json';

function measure() {
  const files = execFileSync('git', ['ls-files', '--cached', '--others', '--exclude-standard'], {
    encoding: 'utf8',
  })
    .split('\n')
    .filter((file) => SOURCE.test(file));
  const result = Object.fromEntries(AREAS.map((area) => [area, { files: 0, lines: 0, bytes: 0 }]));
  for (const file of files) {
    const area = AREAS.find((name) => file.startsWith(name + '/'));
    if (!area) continue;
    let text;
    try {
      text = readFileSync(file, 'utf8');
    } catch {
      continue; // Deleted in the working tree but still in the index.
    }
    result[area].files += 1;
    result[area].lines += text.split('\n').filter((line) => line.trim() !== '').length;
    result[area].bytes += Buffer.byteLength(text);
  }
  return result;
}

const current = measure();
const args = new Set(process.argv.slice(2));

if (args.has('--json')) {
  console.log(JSON.stringify(current, null, 2));
  process.exit(0);
}

const budget = JSON.parse(readFileSync(BUDGET_FILE, 'utf8'));
const rows = [];
let failed = false;
for (const area of AREAS) {
  for (const metric of ['files', 'lines']) {
    const limit = budget[area]?.[metric];
    const value = current[area][metric];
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
    budget[area] ??= {};
    for (const metric of ['files', 'lines']) {
      const value = current[area][metric];
      budget[area][metric] = Math.min(budget[area][metric] ?? value, value);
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
