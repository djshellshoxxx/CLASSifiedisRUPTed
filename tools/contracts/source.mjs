// Tiny source-text helpers shared by the structural gates. Linear time, no dependencies.

/**
 * Replaces JS/TS comments with spaces (newlines kept, so offsets and line numbers stay valid).
 * String and template literals are respected, so `'http://x'` is not mistaken for a comment.
 * Regex literals are not parsed: a regex literal that holds an unbalanced quote can desync the scan.
 * That only ever hides or adds a candidate in a heuristic gate, and each gate documents it.
 */
export function stripComments(text) {
  let out = '';
  let i = 0;
  const n = text.length;
  while (i < n) {
    const c = text[i];
    const d = text[i + 1];
    if (c === '/' && d === '/') {
      let j = i;
      while (j < n && text[j] !== '\n') j += 1;
      out += ' '.repeat(j - i);
      i = j;
    } else if (c === '/' && d === '*') {
      let j = text.indexOf('*/', i + 2);
      j = j < 0 ? n : j + 2;
      out += text.slice(i, j).replace(/[^\n]/g, ' ');
      i = j;
    } else if (c === '"' || c === "'" || c === '`') {
      let j = i + 1;
      while (j < n && text[j] !== c && !(c !== '`' && text[j] === '\n')) j += text[j] === '\\' ? 2 : 1;
      j = Math.min(j + 1, n);
      out += text.slice(i, j);
      i = j;
    } else {
      out += c;
      i += 1;
    }
  }
  return out;
}

/** Reads the string literal that starts at text[start] (a quote char). Returns { value, end } or null. */
export function readStringLiteral(text, start) {
  const quote = text[start];
  if (quote !== '"' && quote !== "'" && quote !== '`') return null;
  let j = start + 1;
  let value = '';
  while (j < text.length) {
    const c = text[j];
    if (c === '\\') {
      value += text.slice(j, j + 2);
      j += 2;
    } else if (c === quote) {
      return { value, end: j + 1 };
    } else if (c === '\n' && quote !== '`') {
      return null;
    } else {
      value += c;
      j += 1;
    }
  }
  return null;
}
