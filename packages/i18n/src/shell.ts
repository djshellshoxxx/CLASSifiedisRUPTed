// The part of this package the app needs before a vault is opened. The package index also reaches currency
// validation, which code splitting would then place in the initial JavaScript (CTR-OBS-001 OBS-5).
export { createI18n, PSEUDO_LOCALES, SHIPPED_LOCALES, type Params } from './internationalization/languages/index.ts';
export { shellEnglish, loadShellCatalog, type ShellKey } from './internationalization/languages/shell/index.ts';
