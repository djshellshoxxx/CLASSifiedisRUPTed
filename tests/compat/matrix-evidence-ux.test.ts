// Compliance-matrix evidence for CTR-PRV-001:PRV-6 (UI half: the pre-publish "fetched copies cannot be
// recalled" warning) and CTR-UX-001:UX-1..UX-5 (static and DOM checks of apps/pwa and packages/i18n).
// Every test title names the exact requirement ID it verifies. Titles that end in `gap` pin an honest,
// currently-unmet part of the requirement; they must be updated when the gap is closed.
import { readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { NodeStub } from '../support/node-stub.ts';
import { publishRecallWarning, PUBLISH_RECALL_KEYS } from '../../apps/pwa/src/publish-warning.ts';
import { validateCatalog, type Catalog } from '../../packages/i18n/src/internationalization/languages/index.ts';

const ROOT = resolve(fileURLToPath(new URL('../..', import.meta.url)));
const read = (path: string) => readFileSync(join(ROOT, path), 'utf8');
const catalog = (locale: string) => JSON.parse(read(`packages/i18n/messages/${locale}.json`)) as Catalog;

class Recorder extends NodeStub {
  className = ''; tabIndex = 0;
  readonly attributes = new Map<string, string>();
  override setAttribute(name?: string, value?: string) { if (name !== undefined) this.attributes.set(name, String(value)); }
  getAttribute(name: string) { return this.attributes.get(name) ?? null; }
}
const fakeDocument = () => ({ createElement: (tag: string) => new Recorder(tag) }) as unknown as Document;

describe('CTR-PRV-001:PRV-6 pre-publish recall warning (UI half)', () => {
  afterEach(() => vi.unstubAllGlobals());

  it('PRV-6 warning text comes from the i18n catalog and says fetched copies cannot be recalled', () => {
    const en = catalog('en');
    for (const action of ['publish', 'republish'] as const) {
      const key = PUBLISH_RECALL_KEYS[action];
      expect(typeof en[key], key).toBe('string');
      const { note } = publishRecallWarning(fakeDocument(), action, 'listing-1');
      expect(note.textContent).toBe(en[key]);
      expect(note.textContent).toMatch(/cannot be recalled/i);
      expect(note.textContent).toMatch(/fetch/i);
    }
  });

  it('PRV-6 warning is a visible polite status region linked to the publish control by aria-describedby', () => {
    const doc = fakeDocument();
    const warning = publishRecallWarning(doc, 'publish', 'listing-1');
    const note = warning.note as unknown as Recorder;
    expect(note.tag).toBe('p');
    expect(note.getAttribute('role')).toBe('status');
    expect(note.getAttribute('aria-live')).toBe('polite');
    expect(note.hidden).toBe(false);
    expect(note.id).toBe('publish-recall-listing-1');
    const control = warning.describe(doc.createElement('button') as unknown as HTMLButtonElement) as unknown as Recorder;
    expect(control.getAttribute('aria-describedby')).toBe(note.id);
  });

  it('PRV-6 warning keeps every listing note id unique and adds no control that could block publishing', () => {
    const doc = fakeDocument();
    const a = publishRecallWarning(doc, 'publish', 'a').note;
    const b = publishRecallWarning(doc, 'republish', 'b').note;
    expect(a.id).not.toBe(b.id);
    expect((a as unknown as Recorder).children).toEqual([]);
    expect((b as unknown as Recorder).children).toEqual([]);
  });

  it('PRV-6 every shipped locale carries the warning keys with matching placeholders (V01 to V04)', () => {
    const en = catalog('en');
    for (const locale of ['de', 'fr', 'es']) {
      expect(validateCatalog(locale, catalog(locale), en), locale).toEqual([]);
      for (const key of Object.values(PUBLISH_RECALL_KEYS)) expect(catalog(locale)[key], `${locale} ${key}`).toBeTruthy();
    }
  });

  it('PRV-6 the PWA shows the warning for both publish controls and leaves the local BlindMatch preview off', () => {
    const main = read('apps/pwa/src/main.ts');
    expect(main).toMatch(/import \{[^}]*publishRecallWarning[^}]*\} from '\.\/publish-warning\.ts'/);
    for (const label of ['Publish signed file', 'Publish changes']) {
      expect(main, label).toMatch(new RegExp(`recall\\.describe\\(button\\('${label}'`));
    }
    expect(main).toMatch(/const ENABLE_LOCAL_BLINDMATCH_PREVIEW = false;/);
  });
});
