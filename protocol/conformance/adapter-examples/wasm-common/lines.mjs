/**
 * JSON-Lines framing for the Node side of an adapter: split on `\n` only. `node:readline` on Node 24 also splits on
 * U+2028/U+2029, which JSON allows raw inside a string, so one request would arrive as two.
 */
export async function* jsonLines(stream) {
  stream.setEncoding('utf8');
  let pending = '';
  for await (const chunk of stream) {
    const parts = (pending + chunk).split('\n');
    pending = parts.pop();
    yield* parts;
  }
  if (pending) yield pending;
}
