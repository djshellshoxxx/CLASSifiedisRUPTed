import { describe, expect, it } from 'vitest';
import * as i18n from './index.ts';
import { PSEUDO_LOCALES, SHIPPED_LOCALES, LANGUAGE_NAMES } from './internationalization/languages/catalogs.ts';
import { blindMatchEnglish, loadBlindMatchCatalog } from './internationalization/languages/blindmatch/index.ts';
import { en } from './internationalization/languages/blindmatch/en.ts';

// BV-03/BV-04: the PWA must reach BlindMatch language support through the package entry point.
describe('i18n package entry point', () => {
  it('re-exports the language and BlindMatch catalog surface used by apps', () => {
    expect(i18n.SHIPPED_LOCALES).toBe(SHIPPED_LOCALES);
    expect(i18n.PSEUDO_LOCALES).toBe(PSEUDO_LOCALES);
    expect(i18n.LANGUAGE_NAMES).toBe(LANGUAGE_NAMES);
    expect(i18n.blindMatchEnglish).toBe(blindMatchEnglish);
    expect(i18n.loadBlindMatchCatalog).toBe(loadBlindMatchCatalog);
    expect(i18n.blindMatchMessages).toBe(en);
  });
});
