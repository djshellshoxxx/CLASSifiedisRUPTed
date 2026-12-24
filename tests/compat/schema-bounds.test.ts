import { readdirSync, readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

// CTR-SCH-001:SCH-6: every z.string() declares a maximum length and every z.array() a maximum item count.
const PACKAGES = ['auctions', 'bazaar', 'blindmatch', 'commerce', 'comms', 'discovery', 'governance', 'identity', 'kernel', 'mutiny', 'notify', 'platform', 'privacy', 'security', 'vault'];

// Not yet bounded, each owned by the offer, negotiation and deal rewrite. Remove an entry when its file is done.
const PENDING: readonly (readonly [file: string, linePrefix: string])[] = [
  ['bazaar/src/pricing/', ''],
  ['bazaar/src/listings/model.ts', 'export const publicationRepo'],
  ['bazaar/src/listings/model.ts', 'const holdSchema'],
];

// Named patterns that accept any length; a schema using one still needs .max().
const OPEN_PATTERNS = new Set(['B64URL_RE', 'SECRET_ENV_NAME_RE', 'SECRET_SHORT_NAME_RE', 'TENANT_SCOPE_RE']);
const boundsLength = (pattern: string): boolean =>
  !OPEN_PATTERNS.has(pattern) && !(pattern.startsWith('/') && /[+*]|\{\d+,\}/.test(pattern.replace(/\\./g, '').replace(/\[[^\]]*\]/g, 'x')));

/** Index just past the ')' matching the '(' at `i`, skipping quoted text and regex literals. */
function closing(s: string, i: number): number {
  for (let depth = 0; i < s.length; i++) {
    const c = s[i];
    if (c === "'" || c === '"' || c === '`') {
      for (i++; i < s.length && s[i] !== c; i++) if (s[i] === '\\') i++;
    } else if (c === '/' && /[(,=:]\s*$/.test(s.slice(Math.max(0, i - 8), i))) {
      for (let cls = false, j = ++i; j < s.length && (cls || s[j] !== '/'); j++, i = j) {
        if (s[j] === '\\') j++;
        else if (s[j] === '[') cls = true;
        else if (s[j] === ']') cls = false;
      }
    } else if (c === '(') depth++;
    else if (c === ')' && --depth === 0) return i + 1;
  }
  return i;
}

export function unboundedSchemas(source: string): number[] {
  const lines: number[] = [];
  for (const match of source.matchAll(/\bz\s*\.\s*(string|array)\s*\(/g)) {
    let end = closing(source, match.index + match[0].length - 1);
    const methods = new Set<string>();
    let pattern = '';
    for (let next; (next = /^\s*(?:\/\/[^\n]*\n\s*)*\.\s*(\w+)\s*\(/.exec(source.slice(end, end + 300))); ) {
      const open = end + next[0].length - 1;
      end = closing(source, open);
      methods.add(next[1]!);
      if (next[1] === 'regex') pattern = source.slice(open + 1, end - 1).split(/,\s*[{'"]/)[0]!.trim();
    }
    if (methods.has('max') || methods.has('length')) continue;
    if (match[1] === 'string' && methods.has('regex') && boundsLength(pattern)) continue;
    lines.push(source.slice(0, match.index).split('\n').length);
  }
  return lines;
}

describe('schema size limits', () => {
  it('CTR-SCH-001:SCH-6 the lint sees unbounded strings, arrays and open patterns', () => {
    expect(unboundedSchemas("z.string();\nz.array(z.string().max(1));\nz.string().regex(/^a+$/);")).toEqual([1, 2, 3]);
    expect(unboundedSchemas("z.string().max(3);\nz.array(z.string().regex(/^[a+]{2}$/)).max(2);\nz.string().min(1).refine((v) => v !== ')').max(9);")).toEqual([]);
  });

  it('CTR-SCH-001:SCH-6 domain schemas declare string and array maximums', () => {
    const offenders: string[] = [];
    for (const name of PACKAGES) {
      const root = new URL(`../../packages/${name}/src/`, import.meta.url);
      for (const file of readdirSync(root, { recursive: true, encoding: 'utf8' })) {
        if (!file.endsWith('.ts') || /\.test\.ts$|\.d\.ts$|contract-suite|testkit|(^|\/)testing\//.test(file)) continue;
        const source = readFileSync(new URL(file, root), 'utf8');
        const rows = source.split('\n');
        const path = `${name}/src/${file}`;
        for (const line of unboundedSchemas(source)) {
          if (!PENDING.some(([prefix, start]) => path.startsWith(prefix) && rows[line - 1]!.startsWith(start))) offenders.push(`${path}:${line}`);
        }
      }
    }
    expect(offenders).toEqual([]);
  });
});
