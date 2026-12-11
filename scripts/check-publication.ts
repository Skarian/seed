// Fails if tracked or new files contain credentials or private details that must not be published.
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { parseEnv } from 'node:util';
import envPaths from 'env-paths';

const files = execFileSync(
  'git',
  ['ls-files', '-z', '--cached', '--others', '--exclude-standard'],
  {
    encoding: 'utf8',
  },
)
  .split('\0')
  .filter(Boolean);

// Values of the owner's own keys, so a pasted key is caught even without a known prefix.
const secretName = /key|token|secret/i;
const known: string[] = [];
if (existsSync('.env'))
  for (const [name, value] of Object.entries(parseEnv(readFileSync('.env', 'utf8'))))
    if (secretName.test(name) && value && value.length >= 16) known.push(value);
const config = process.env.STUDIO_DEV_ROOT
  ? path.resolve(process.env.STUDIO_DEV_ROOT, 'config')
  : envPaths('Seed', { suffix: '' }).config;
const credentials = path.join(config, 'credentials.json');
const saved: unknown = existsSync(credentials) ? JSON.parse(readFileSync(credentials, 'utf8')) : {};
if (typeof saved === 'object' && saved !== null)
  for (const [name, value] of Object.entries(saved))
    if (secretName.test(name) && typeof value === 'string' && value.length >= 16) known.push(value);
const knownVariants = known.flatMap((v) => [
  v,
  Buffer.from(v).toString('base64'),
  encodeURIComponent(v),
]);

const forbiddenPaths = [/^research\//, /^worker\/(?:build|publication)-evidence\.json$/];
const forbiddenText = [
  { label: 'private key', pattern: /-----BEGIN (?:RSA |EC |OPENSSH |DSA )?PRIVATE KEY-----/ },
  {
    label: 'GitHub token',
    pattern: /\b(?:gh[pousr]_[A-Za-z0-9]{30,}|github_pat_[A-Za-z0-9_]{30,})\b/,
  },
  { label: 'AWS key', pattern: /\b(?:AKIA|ASIA)[A-Z0-9]{16}\b/ },
  { label: 'API key', pattern: /\bsk-(?:proj-|or-v1-)?[A-Za-z0-9_-]{30,}\b/ },
  { label: 'personal email address', pattern: /\b[A-Z0-9._%+-]+@(?:gmail|outlook|icloud)\.com\b/i },
  {
    label: 'private IPv4 address',
    pattern:
      /(?<!==)\b(?:10\.(?:\d{1,3}\.){2}\d{1,3}|192\.168\.(?:\d{1,3}\.)\d{1,3}|172\.(?:1[6-9]|2\d|3[01])\.(?:\d{1,3}\.)\d{1,3})\b/,
  },
  {
    label: 'local user path',
    pattern: /(?:[A-Z]:\\Users\\[^\\\r\n]+\\|(?:^|[\s"'=(])\/(?:Users|home)\/[^/\r\n]+\/)/im,
  },
  {
    label: 'temporary private endpoint',
    pattern: /(?:trycloudflare\.com|ngrok(?:-free)?\.(?:app|io)|\.ts\.net)\b/i,
  },
];

let issues = 0;
for (const file of files) {
  if (!existsSync(file)) continue; // Deleted in the working tree.
  if (forbiddenPaths.some((pattern) => pattern.test(file))) {
    console.error(`${file}: private path`);
    issues++;
    continue;
  }
  const content = readFileSync(file);
  if (content.includes(0)) continue; // Binary.
  const text = content.toString('utf8');
  if (knownVariants.some((v) => text.includes(v))) {
    console.error(`${file}: contains a saved credential (value withheld)`);
    issues++;
  }
  for (const { label, pattern } of forbiddenText)
    if (pattern.test(text)) {
      console.error(`${file}: ${label}`);
      issues++;
    }
}
console.log(
  `Checked ${files.length} files; ${issues} publication issue${issues === 1 ? '' : 's'}.`,
);
process.exitCode = issues ? 1 : 0;
