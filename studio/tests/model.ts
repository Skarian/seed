import { createHash } from 'node:crypto';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { gunzipSync } from 'node:zlib';
import { unpack } from '../character/kernel.ts';
import meta from '../character/anny.json' with { type: 'json' };
const bytes = gunzipSync(readFileSync(new URL('../public/character/anny.bin.gz', import.meta.url)));
assert.equal(createHash('sha256').update(bytes).digest('hex'), meta.sha256);
export const asset = unpack(
  meta,
  bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.length),
);
