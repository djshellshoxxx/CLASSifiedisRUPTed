// Comment stripping that understands regex literals and template expressions, shared by the gates that must not be fooled
// by comment-like text (dup-protocol: code hidden from the scan; matrix: a commented-out test title read as live).
// Linear time. A scanner, not a parser; see stripComments for the one ambiguity it cannot settle and how callers handle it.

const REGEX_PRECEDERS = /[(,=:[&|?{};*%<>~^]$/;
const REGEX_KEYWORDS = /(?:^|[^\w$])(?:return|typeof|case|in|of|delete|void|throw|new|else|do|yield|await|default|instanceof|extends)$/;
const isLineTerm = (c) => c === '\n' || c === '\r' || c === '\u2028' || c === '\u2029';

function findLineEnd(text, from) {
  for (let k = from; k < text.length; k += 1) {
    if (isLineTerm(text[k])) return k;
  }
  return text.length;
}

/**
 * Replaces comments with spaces (line terminators kept), so offsets and line structure are unchanged. String, template and
 * regex literal text is preserved. A small scanner, not a parser: regex-versus-division is decided by the previous
 * token, and a template `${ ... }` is scanned as code.
 *
 * After `)`, `]`, `}`, postfix `!`, `++` or `--`, a `/` is ambiguous (`if (x) /re/.test(s)` versus `(a + b) / 2`). The
 * default reading is division; `regexAfterCloser: true` reads it as a regex. A misreading CAN blank real code (a regex
 * literal such as `/\/\//` read as division exposes a `//` that then comments out the rest of the line), so scanText scans
 * under both readings and reports the union: misjudging one reading hides nothing the other keeps.
 */
export function stripComments(text, { regexAfterCloser = false } = {}) {
  const n = text.length;
  const blank = (chunk) => chunk.replace(/[^\n\r\u2028\u2029]/g, ' ');
  function code(start, inTemplateExpr) {
    let out = '';
    let sig = ''; // the last ~40 significant characters of `out` (single spaces between tokens): what a `/` is judged by, in O(1)
    const emit = (chunk) => {
      out += chunk;
      const t = chunk.trimEnd();
      if (t !== '') sig = `${sig}${t}${t.length < chunk.length ? ' ' : ''}`.slice(-40);
      else if (sig !== '' && !sig.endsWith(' ')) sig += ' ';
    };
    let i = start;
    let depth = 0;
    while (i < n) {
      const c = text[i];
      const d = text[i + 1];
      if (c === '/' && d === '/') {
        const end = findLineEnd(text, i + 2);
        emit(blank(text.slice(i, end)));
        i = end;
      } else if (c === '/' && d === '*') {
        const e = text.indexOf('*/', i + 2);
        const end = e < 0 ? n : e + 2;
        emit(blank(text.slice(i, end)));
        i = end;
      } else if (c === '"' || c === "'") {
        let j = i + 1;
        while (j < n && text[j] !== c && text[j] !== '\n' && text[j] !== '\r') j += text[j] === '\\' ? 2 : 1;
        j = Math.min(j + 1, n);
        emit(text.slice(i, j));
        i = j;
      } else if (c === '`') {
        const t = template(i + 1);
        emit(`\`${t.out}`);
        i = t.next;
      } else if (c === '/') {
        const before = sig.trimEnd();
        const isBinaryPlusMinus = (before.endsWith('+') && !before.endsWith('++')) || (before.endsWith('-') && !before.endsWith('--'));
        const isPrefixBang = before.endsWith('!') && !/[\w$)\]]!$/.test(before);
        const isAmbiguousCloser = /[)\]}]$/.test(before) || /(?:\+\+|--)$/.test(before) || /[\w$)\]]!$/.test(before);
        const isRegex =
          before === '' ||
          REGEX_PRECEDERS.test(before) ||
          isBinaryPlusMinus ||
          isPrefixBang ||
          REGEX_KEYWORDS.test(before) ||
          (regexAfterCloser && isAmbiguousCloser);
        if (!isRegex) {
          emit(c);
          i += 1;
          continue;
        }
        let j = i + 1;
        let inClass = false;
        while (j < n && !isLineTerm(text[j]) && (inClass || text[j] !== '/')) {
          if (text[j] === '\\') j += 1;
          else if (text[j] === '[') inClass = true;
          else if (text[j] === ']') inClass = false;
          j += 1;
        }
        j = Math.min(j + 1, n);
        emit(text.slice(i, j));
        i = j;
      } else if (c === '{') {
        depth += 1;
        emit(c);
        i += 1;
      } else if (c === '}') {
        if (inTemplateExpr && depth === 0) return { out, next: i };
        depth -= 1;
        emit(c);
        i += 1;
      } else {
        emit(c);
        i += 1;
      }
    }
    return { out, next: i };
  }
  function template(start) {
    let out = '';
    let i = start;
    while (i < n) {
      const c = text[i];
      if (c === '\\') {
        out += text.slice(i, i + 2);
        i += 2;
      } else if (c === '`') {
        return { out: `${out}\``, next: i + 1 };
      } else if (c === '$' && text[i + 1] === '{') {
        const inner = code(i + 2, true);
        out += `\${${inner.out}`;
        i = inner.next;
      } else {
        out += c;
        i += 1;
      }
    }
    return { out, next: i };
  }
  return code(0, false).out;
}

/**
 * Both readings of an ambiguous `/` (see stripComments), deduplicated: usually one string, two when they differ. A gate that
 * must not MISS code scans every reading and unions its findings; a gate that must not ACCEPT text that is really a comment
 * keeps only what every reading agrees on.
 */
export function strippedReadings(text) {
  return [...new Set([stripComments(text), stripComments(text, { regexAfterCloser: true })])];
}
