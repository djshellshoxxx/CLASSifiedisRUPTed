// Runs the CTR-CAP-001:CAP-1 startup check over every command and query declared in the workspace sources.
import { readdirSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { loadCapabilitiesFromDefinitions } from '../../packages/security/src/authz/authorization/index.ts';

const root = fileURLToPath(new URL('../../', import.meta.url));

function sources(): Map<string, string> {
  const out = new Map<string, string>();
  for (const group of ['packages', 'apps']) {
    for (const name of readdirSync(`${root}${group}`)) {
      let files: string[];
      try {
        files = readdirSync(`${root}${group}/${name}/src`, { recursive: true, encoding: 'utf8' });
      } catch {
        continue;
      }
      for (const file of files) {
        // Test files and testing/ fixtures declare sample definitions that no runtime registers.
        if (!/\.tsx?$/.test(file) || /\.(test|spec)\.tsx?$/.test(file) || /(^|\/)testing\//.test(file)) continue;
        out.set(`${group}/${name}/src/${file}`, readFileSync(`${root}${group}/${name}/src/${file}`, 'utf8'));
      }
    }
  }
  return out;
}

/** The literal behind `'text'` or a constant name, preferring a constant declared in the same file. */
function literal(token: string | undefined, file: string, all: Map<string, string>): string | undefined {
  if (token === undefined) return undefined;
  const quoted = /^'([^']+)'$/.exec(token)?.[1];
  if (quoted !== undefined) return quoted;
  const declared = new RegExp(`\\bconst ${token}(?::[^=]+)? = '([^']+)'`);
  const local = declared.exec(all.get(file)!)?.[1];
  if (local !== undefined) return local;
  const elsewhere = new Set([...all.values()].flatMap((text) => declared.exec(text)?.[1] ?? []));
  return elsewhere.size === 1 ? [...elsewhere][0] : undefined;
}

describe('CTR-CAP-001 workspace startup check', () => {
  it('CTR-CAP-001:CAP-1 every command and query in the workspace declares a registered capability, and queries a read one', () => {
    const all = sources();
    const definitions: { name: string; capability?: string; kind: string }[] = [];
    for (const [file, text] of all) {
      for (const match of text.matchAll(/\bdefine(Command|Query)(?:<[^(]*>)?\(\{/g)) {
        let head = text.slice(match.index + match[0].length).split(/\bhandler\b/)[0]!;
        for (const spread of head.matchAll(/\.\.\.(\w+)\b/g)) {
          head += new RegExp(`\\bconst ${spread[1]} = \\{([^}]*)\\}`).exec(text)?.[1] ?? '';
        }
        const value = (key: string) => literal(new RegExp(`\\b${key}:\\s*('[^']+'|[A-Za-z_]\\w*)`).exec(head)?.[1], file, all);
        const name = value('name');
        expect(name, `${file}: unresolved definition name`).toBeDefined();
        const capability = value('capability');
        definitions.push({ name: name!, kind: match[1]!.toLowerCase(), ...(capability ? { capability } : {}) });
      }
    }
    expect(definitions.length).toBeGreaterThan(200);
    const checked = loadCapabilitiesFromDefinitions(definitions);
    expect(checked.ok ? [] : (checked.error.fields ?? checked.error.params)).toEqual([]);
  });
});
