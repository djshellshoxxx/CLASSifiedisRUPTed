// Compliance-matrix evidence for CTR-PRV-001:PRV-6 (UI half: the pre-publish "fetched copies cannot be
// recalled" warning) and CTR-UX-001:UX-1..UX-5 (static and DOM checks of apps/pwa and packages/i18n).
// Every test title names the exact requirement ID it verifies. Titles that end in `gap` pin an honest,
// currently-unmet part of the requirement; they must be updated when the gap is closed.
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { NodeStub } from '../support/node-stub.ts';
import { publishRecallWarning, PUBLISH_RECALL_KEYS } from '../../apps/pwa/src/publish-warning.ts';
import {
  checkLogicalCss, createI18n, dirOf, enCatalog, formatDate, formatNumber, shippedCatalogs, validateCatalog, validateCatalogSize,
} from '../../packages/i18n/src/internationalization/languages/index.ts';
import {
  blindMatchEnglish, formatApprox, formatMoney, loadShellCatalog, shellEnglish,
} from '../../packages/i18n/src/index.ts';
import { describeError, LIBRARY_ERRORS, UiError } from '../../apps/pwa/src/ui-error.ts';
import { parseImportJson } from '../../apps/pwa/src/import-json.ts';
import { setShellLocale } from '../../apps/pwa/src/ui-text.ts';
import { lintCssSource, lintTemplateSource } from '../../apps/pwa/src/a11y/keyboard/lint.ts';

const ROOT = resolve(fileURLToPath(new URL('../..', import.meta.url)));
const read = (path: string) => readFileSync(join(ROOT, path), 'utf8');
const catalog = (locale: string) => shippedCatalogs[locale]!;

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
      expect(note.textContent).toBe(blindMatchEnglish[key]);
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
    for (const locale of ['de', 'fr', 'es', 'en-XA', 'ar-XB']) {
      expect(validateCatalog(locale, catalog(locale), en), locale).toEqual([]);
      for (const key of Object.values(PUBLISH_RECALL_KEYS)) expect(catalog(locale)[key], `${locale} ${key}`).toBeTruthy();
    }
  });

  it('PRV-6 the PWA shows the warning for both publish controls and leaves the local BlindMatch preview off', () => {
    const main = read('apps/pwa/src/main.ts');
    expect(main).toMatch(/import \{[^}]*publishRecallWarning[^}]*\} from '\.\/publish-warning\.ts'/);
    for (const label of ['Publish signed file', 'Publish changes']) {
      const key = label === 'Publish changes' ? 'listings.publish_changes' : 'listings.publish';
      expect(shellEnglish[key], key).toBe(label);
      expect(main, label).toContain(`recall.describe(button(t('${key}')`);
    }
    expect(main).toMatch(/const ENABLE_LOCAL_BLINDMATCH_PREVIEW = false;/);
  });
});

// ---------------------------------------------------------------------------------------------
// CTR-UX-001 UX-1 .. UX-5. Static and DOM-free checks of shipped sources, plus executed i18n library calls.
// ---------------------------------------------------------------------------------------------
const html = read('apps/pwa/index.html');
const css = read('apps/pwa/public/styles.css');
const main = read('apps/pwa/src/main.ts');
const pwaSources = (dir = 'apps/pwa/src'): string[] => readdirSync(join(ROOT, dir), { withFileTypes: true })
  .flatMap(entry => entry.isDirectory() ? pwaSources(`${dir}/${entry.name}`) : /\.ts$/.test(entry.name) ? [`${dir}/${entry.name}`] : []);
const shellSources = pwaSources().filter(path => !path.startsWith('apps/pwa/src/a11y/'));
/** Fails with only the offending snippet, not the whole source text. */
const absent = (text: string, pattern: RegExp) => expect(pattern.exec(text)?.[0]).toBeUndefined();
const tagsOf = (name: string) => [...html.matchAll(new RegExp(`<${name}\\b[^>]*>`, 'gi'))].map(match => match[0]);
const attr = (tag: string, name: string) => new RegExp(`\\s${name}\\s*=\\s*"([^"]*)"`, 'i').exec(tag)?.[1];

describe('CTR-UX-001:UX-1 WCAG 2.2 AA targets, focus and pointer alternatives', () => {
  it('UX-1 the stylesheet defines the 44 CSS px target token and passes the repo target-size and focus lint', () => {
    expect(css).toMatch(/--target-min:\s*44px/);
    expect(lintCssSource(css, 'apps/pwa/public/styles.css')).toEqual([]);
    expect(lintTemplateSource(html, 'apps/pwa/index.html')).toEqual([]);
    // The lint has teeth: an undersized interactive rule and a missing token both fail.
    expect(lintCssSource(':root{--target-min:44px}button{min-height:30px}').length).toBeGreaterThan(0);
    expect(lintCssSource('button{min-block-size:44px;min-inline-size:44px}').length).toBeGreaterThan(0);
  });

  it('UX-1 interactive primitives are sized by the target token and focus is never obscured by tokens or scroll padding', () => {
    const body = (selector: string) => new RegExp(`${selector.replace(/[.[\]$^|?*+()]/g, '\\$&')}\\{([^}]*)\\}`).exec(css)?.[1] ?? '';
    for (const selector of ['button,.a11y-btn,.a11y-target', 'summary', '.skip']) {
      expect(body(selector), selector).toMatch(/min-inline-size:var\(--target-min\)/);
      expect(body(selector), selector).toMatch(/min-block-size:var\(--target-min\)/);
    }
    expect(css).toMatch(/--focus-outline-width:\s*2px/);
    expect(css).toMatch(/:focus-visible\{outline:var\(--focus-outline-width/);
    expect(css).toMatch(/html\{scroll-padding-top:var\(--scroll-pad-top[^}]*scroll-padding-bottom:var\(--scroll-pad-bottom/);
    expect(css).toMatch(/@media \(forced-colors: active\)[^}]*Highlight/);
  });

  it('UX-1 the shipped UI has no drag-only gesture and no cognitive-function login test', () => {
    const shell = [html, ...shellSources.map(read)].join('\n');
    absent(shell, /draggable|dragstart|dragover|ondrop|touchmove|pointermove|mousemove/i);
    absent(shell, /captcha|turnstile|puzzle|security question/i);
  });

  it('UX-1 automated WCAG 2.2 AA audit tooling gap: axe-core is not a dependency, so full AA conformance is not machine-checked', () => {
    const manifest = `${read('package.json')}\n${read('pnpm-lock.yaml')}`;
    absent(manifest, /axe-core|@axe-core|axe-playwright/);
  });
});

describe('CTR-UX-001:UX-2 async view states and live announcements', () => {
  it('UX-2 every status region in the shell template is a polite live region and errors use an alert', () => {
    const statusTags = tagsOf('p').filter(tag => attr(tag, 'role') === 'status');
    expect(statusTags.map(tag => attr(tag, 'id')).sort()).toEqual(
      ['access-progress', 'backup-coverage', 'listing-maintenance-status', 'notification-delivery-status', 'peer-search-status', 'shell-loading', 'status']);
    for (const tag of statusTags) expect(attr(tag, 'aria-live'), tag).toBe('polite');
    const error = tagsOf('p').find(tag => attr(tag, 'id') === 'error')!;
    expect(attr(error, 'role')).toBe('alert');
    expect(error).toMatch(/\shidden\b/);
    expect(main).toMatch(/function message\(text: string\): void \{ element\('status'\)\.textContent = text; \}/);
  });

  it('CTR-UX-001:UX-2 the shell has loading, empty, success, error and offline states from catalog keys', () => {
    for (const key of ['shell.loading', 'shell.loading_records', 'shell.opening_vault', 'listings.empty', 'peers.empty', 'inbox.empty',
      'listings.published', 'error.operation_failed', 'shell.network_local', 'shell.network_offline'] as const) {
      expect(shellEnglish[key], key).toBeTruthy();
    }
    expect(main).toContain("element('shell-loading').remove();");
    expect(read('apps/pwa/src/loading.ts')).toContain("setAttribute('aria-busy', 'true')");
    expect(main).toContain("t(navigator.onLine ? 'shell.network_local' : 'shell.network_offline')");
    for (const key of ['loading', 'emptyIntents', 'emptyResults', 'invalid', 'unknown', 'conflict', 'saved', 'complete'] as const) {
      expect(blindMatchEnglish[`blindmatch.${key}`], key).toBeTruthy();
    }
  });

  it('CTR-UX-001:UX-2 errors are shown from a messageKey in the user locale, never as raw exception text', async () => {
    expect(describeError(new Error('secret internal detail'))).toEqual({ text: shellEnglish['error.operation_failed'], retryable: true });
    expect(describeError(new Error('Incorrect passphrase or damaged encrypted data'))).toEqual({ text: shellEnglish['error.passphrase'], retryable: false });
    expect(describeError(new UiError('error.choose_file')).text).toBe(shellEnglish['error.choose_file']);
    await setShellLocale(['de-DE']);
    try {
      const german = await loadShellCatalog('de');
      for (const [, key] of LIBRARY_ERRORS) expect(german[key], key).toBeTruthy();
      expect(describeError(new UiError('error.choose_file')).text).toBe(german['error.choose_file']);
      expect(german['error.choose_file']).not.toBe(shellEnglish['error.choose_file']);
    } finally { await setShellLocale(['en']); }
    expect(tagsOf('button').find(tag => attr(tag, 'id') === 'retry')).toMatch(/\shidden\b/);
  });

  it('CTR-UX-001:UX-2 destructive actions use the accessible in-page dialog, never window.confirm', () => {
    absent(shellSources.map(read).join('\n'), /(?<![\w.])confirm\(\s*['"`]|\b(?:window|ownerWindow\??)\.confirm\b/);
    expect(read('apps/pwa/src/confirm-dialog.ts')).toMatch(/openDialog\(\{[^}]*destructive: true/);
    for (const path of ['apps/pwa/src/blindmatch.ts', 'apps/pwa/src/main.ts', 'apps/pwa/src/notifications.ts']) {
      expect(read(path), path).toContain('confirmDestructive');
    }
  });

  it('CTR-UX-001:UX-2 DIV-12 imported files with a repeated field name are rejected before verification', () => {
    expect(parseImportJson('{"a":1}', 1024)).toEqual({ a: 1 });
    expect(() => parseImportJson('{"a":1,"a":2}', 1024)).toThrow(shellEnglish['error.file_invalid_json']);
    absent(shellSources.filter(path => /main\.ts$|barter\.ts$/.test(path)).map(read).join('\n'), /JSON\.parse\(await/);
  });
});

describe('CTR-UX-001:UX-3 message catalogs, plurals, Intl formatting and logical CSS', () => {
  it('UX-3 shipped catalogs use {name} placeholders that match English in every locale, and a broken placeholder is detected', () => {
    const en = catalog('en');
    expect(Object.keys(en).length).toBeGreaterThan(0);
    for (const locale of ['de', 'fr', 'es', 'en-XA', 'ar-XB']) expect(validateCatalog(locale, catalog(locale), en), locale).toEqual([]);
    expect(en['money.approx']).toContain('{amount}');
    const broken = { ...catalog('de'), 'listing.publish_recall_warning': 'Hallo {name}' };
    expect(validateCatalog('de', broken, en).map(violation => violation.code)).toEqual(['I18N_CATALOG_PARAM_MISMATCH']);
  });

  it('UX-3 plural forms use Intl.PluralRules and numbers and dates use Intl formatters for the active locale', async () => {
    const i18n = createI18n({ en: enCatalog, supported: ['en', 'fr'], loadCatalog: async locale => shippedCatalogs[locale] });
    expect(i18n.tp('offers.count', 1)).toBe('1 offer');
    expect(i18n.tp('offers.count', 3)).toBe('3 offers');
    await i18n.setLocale('fr');
    expect(i18n.tp('offers.count', 1)).toBe('1 offre');
    expect(i18n.tp('offers.count', 1_000_000)).toBe(`${formatNumber('fr', 1_000_000)} d’offres`);
    expect(formatNumber('de', 1234.5)).toBe(new Intl.NumberFormat('de').format(1234.5));
    expect(formatNumber('de', 1234.5)).toBe('1.234,5');
    expect(formatDate('en', Date.UTC(2026, 10, 4), { timeZone: 'UTC' })).toBe(new Intl.DateTimeFormat('en', { timeZone: 'UTC' }).format(Date.UTC(2026, 10, 4)));
    expect(dirOf('ar')).toBe('rtl');
    expect(dirOf('en')).toBe('ltr');
    expect(html).toMatch(/<html lang="en">/);
  });

  it('UX-3 the PWA stylesheet uses CSS logical properties only (no physical left/right properties)', () => {
    expect(checkLogicalCss(css, 'apps/pwa/public/styles.css')).toEqual([]);
    expect(checkLogicalCss('a{margin-left:4px}', 'fixture').length).toBe(1);
  });

  it('CTR-UX-001:UX-3 the shell reads catalogs that are complete, placeholder-safe and within budget in every locale', async () => {
    for (const locale of ['de', 'fr', 'es', 'en-XA', 'ar-XB']) {
      const translated = await loadShellCatalog(locale);
      expect(Object.keys(translated).sort(), locale).toEqual(Object.keys(shellEnglish).sort());
      expect(validateCatalog(locale, translated, shellEnglish), locale).toEqual([]);
      expect(await validateCatalogSize(locale, translated), locale).toEqual([]);
    }
    const keys = [...html.matchAll(/data-i18n(?:-label|-placeholder)?="([^"]+)"/g)].map(match => match[1]!);
    expect(keys.length).toBeGreaterThan(40);
    expect(keys.filter(key => !Object.hasOwn(shellEnglish, key))).toEqual([]);
    expect([...main.matchAll(/\bmessage\((['`"])/g)]).toEqual([]);
  });

  it('UX-3 the PWA shell strings live in packages/i18n/messages/<locale>.json; seed catalogs are still TypeScript', () => {
    for (const locale of ['en', 'de', 'fr', 'es']) expect(existsSync(join(ROOT, `packages/i18n/messages/${locale}.json`)), locale).toBe(true);
    expect(read('packages/i18n/src/internationalization/languages/NOTES.md')).toMatch(/seed catalogs are TypeScript objects/);
    expect(read('packages/i18n/src/internationalization/languages/catalogs.ts')).toMatch(/export const en: Catalog = \{/);
  });
});

describe('CTR-UX-001:UX-4 money shows a currency code or symbol plus its precision source', () => {
  const cad = { code: 'CAD', exponent: 2, kind: 'iso' } as const;
  const eur = { code: 'EUR', exponent: 2, kind: 'iso' } as const;

  it('UX-4 exact money is formatted with the currency code and the declared minor-unit precision', () => {
    const shown = (locale: string, display: 'code' | 'symbol') => {
      const result = formatMoney({ amount: '12500', currency: 'CAD' }, cad, locale, { display });
      // Intl separates the code from the digits with a no-break space; compare with plain spaces.
      return result.ok ? result.value.replace(/\s/g, ' ') : result.error.code;
    };
    expect(shown('en-CA', 'code')).toBe('CAD 125.00');
    expect(shown('fr-CA', 'code')).toBe('125,00 CAD');
    expect(shown('en-CA', 'symbol')).toBe('$125.00');
    // The PWA card renders the exact declared value with the code via the shared formatter, falling back to raw minor units.
    const currencyHelper = read('apps/pwa/src/market-currency.ts');
    expect(currencyHelper).toContain("formatMoney(value, spec, locale, { display: 'code' })");
    expect(currencyHelper).toContain("t('money.minor_units', { amount: value.amount, currency: value.currency })");
    expect(main).toContain('formatExactMoney(value)');
  });

  it('UX-4 approximate money is rendered as the contract example: amount, code, quote source and time', () => {
    const i18n = createI18n({ en: enCatalog, supported: ['en'], loadCatalog: async locale => shippedCatalogs[locale] });
    const text = formatApprox({ amount: '4210', currency: 'EUR' }, eur, { source: 'ECB', asOf: '2026-11-04T10:15:00Z' }, 'en', {
      timeZone: 'UTC', now: Date.parse('2026-11-04T11:00:00Z'), translate: (key, params) => i18n.t(key, params),
    });
    expect(text.ok && text.value).toBe('≈ 42.10 EUR, quote from ECB at 10:15');
    const noSource = formatApprox({ amount: '4210', currency: 'EUR' }, eur, {}, 'en', {
      timeZone: 'UTC', now: Date.parse('2026-11-04T11:00:00Z'), translate: (key, params) => i18n.t(key, params),
    });
    expect(noSource.ok && noSource.value).toBe('≈ 42.10 EUR, quote details unavailable');
  });

  it('CTR-UX-001:UX-4 declared values show the currency code and their precision source; no surface shows approximate money', () => {
    expect(shellSources.filter(path => /formatApprox|money\.approx/.test(read(path)))).toEqual([]);
    expect(main).toContain("t('money.declared_exact', { amount })");
    expect(shellEnglish['money.declared_exact']).toMatch(/exact, declared by the listing owner/);
    expect(html).toContain('Declared value (CAD minor units)');
  });
});

describe('CTR-UX-001:UX-5 no accounts or logins; unlock relies on the 3.3.8 assistance exception', () => {
  const inputs = tagsOf('input');
  const named = (name: string) => inputs.find(tag => attr(tag, 'name') === name || attr(tag, 'id') === name)!;

  it('UX-5 vault unlock, restore and backup passphrases use password autocomplete tokens and there are no account fields', () => {
    expect(attr(named('passphrase'), 'type')).toBe('password');
    expect(attr(named('passphrase'), 'autocomplete')).toBe('current-password');
    expect(attr(named('restore-password'), 'autocomplete')).toBe('current-password');
    expect(attr(named('backup-password'), 'autocomplete')).toBe('new-password');
    expect(inputs.filter(tag => /^(email|tel|url)$/.test(attr(tag, 'type') ?? ''))).toEqual([]);
    expect(inputs.filter(tag => /user(name)?|e-?mail|login|account/i.test(`${attr(tag, 'name')} ${attr(tag, 'id')}`))).toEqual([]);
    expect(tagsOf('form').every(tag => attr(tag, 'action') === undefined)).toBe(true);
    expect(html).toContain("form-action 'none'");
    expect(html).toContain('No account service or relay is required.');
  });

  it('UX-5 pasting into passphrase fields is never blocked by markup or script', () => {
    const shell = [html, ...shellSources.map(read)].join('\n');
    absent(shell, /\bonpaste\b|['"]paste['"]|\boncopy\b|\boncut\b|clipboardData/i);
    for (const name of ['passphrase', 'restore-password', 'backup-password', 'rotate-current-passphrase', 'rotate-next-passphrase', 'rotate-confirm-passphrase']) {
      const input = named(name);
      expect(attr(input, 'autocomplete'), name).not.toBe('off');
      expect(attr(input, 'maxlength'), name).toBeUndefined();
      expect(attr(input, 'minlength'), name).toBeUndefined();
    }
    expect(named('restore-file')).toMatch(/type="file"/);
    expect(attr(named('restore-file'), 'accept')).toBe('application/json,.json');
  });

  it('CTR-UX-001:UX-5 every passphrase field has a show/hide toggle that keeps autocomplete', () => {
    const toggles = tagsOf('button').filter(tag => attr(tag, 'data-reveal'));
    expect(toggles.map(tag => attr(tag, 'data-reveal')).sort()).toEqual([
      'backup-password', 'restore-passphrase', 'rotate-confirm-passphrase', 'rotate-current-passphrase', 'rotate-next-passphrase', 'unlock-passphrase',
    ]);
    for (const tag of toggles) {
      expect(attr(tag, 'type'), tag).toBe('button');
      expect(attr(tag, 'aria-controls'), tag).toBe(attr(tag, 'data-reveal'));
      expect(attr(named(attr(tag, 'data-reveal')!), 'type'), tag).toBe('password');
    }
    expect(read('apps/pwa/src/passphrase-reveal.ts')).toContain("input.type = visible ? 'text' : 'password';");
  });

  it('UX-5 QR import gap: backup restore has no QR or camera import', () => {
    absent([html, ...shellSources.map(read)].join('\n'), /\bqr\b|getUserMedia|BarcodeDetector|capture=/i);
  });
});
