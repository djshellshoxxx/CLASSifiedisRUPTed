import { test } from 'node:test';
import assert from 'node:assert/strict';
import { PassThrough } from 'node:stream';
import { jsonLines } from './lines.mjs';

async function collect(chunks) {
  const stream = new PassThrough();
  for (const chunk of chunks) stream.write(chunk);
  stream.end();
  const out = [];
  for await (const line of jsonLines(stream)) out.push(line);
  return out;
}

// Node 24 `readline` also splits on U+2028/U+2029, which JSON allows raw inside a string.
test('splits on newline only: U+2028 and U+2029 stay inside their line', async () => {
  assert.deepEqual(await collect(['{"a":"x\u2028y\u2029z"}\n{"b":1}\n']), ['{"a":"x\u2028y\u2029z"}', '{"b":1}']);
});

test('joins a line cut inside a multi-byte character and keeps a last line without newline', async () => {
  const bytes = Buffer.from('{"a":"\u2028"}\n{"b":2}');
  assert.deepEqual(await collect([bytes.subarray(0, 7), bytes.subarray(7)]), ['{"a":"\u2028"}', '{"b":2}']);
});
