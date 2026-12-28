import {
  createI18n, shellEnglish, loadShellCatalog, SHIPPED_LOCALES, PSEUDO_LOCALES, type Params, type ShellKey,
} from '@classrup/i18n/shell';

export type { ShellKey };
const create = () => createI18n({ en: shellEnglish, supported: [...SHIPPED_LOCALES, ...PSEUDO_LOCALES], loadCatalog: loadShellCatalog });
/** The interface language. It stays English until setShellLocale is called with the user's browser languages. */
const active = create();
const english = create();

export const t = (key: ShellKey, params?: Params): string => active.t(key, params);
export const tp = (key: ShellKey, count: number, params?: Params): string => active.tp(key, count, params);
/** English rendering for Error.message, which is for diagnostics and is never shown to the user. */
export const englishText = (key: ShellKey, params?: Params): string => english.t(key, params);
export const hasShellKey = (key: string): key is ShellKey => Object.hasOwn(shellEnglish, key);
/** CTR-UX-001 UX-3: dates and times through Intl in the interface language. Unreadable input is shown as stored. */
export const formatWhen = (value: string | number): string => {
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return String(value);
  return new Intl.DateTimeFormat(active.locale, { dateStyle: 'medium', timeStyle: 'short' }).format(date);
};
/** "today", "3 days ago". */
export const formatDaysAgo = (days: number): string => new Intl.RelativeTimeFormat(active.locale, { numeric: 'auto' }).format(-days, 'day');
/** A record value such as a status: translated when known, otherwise shown as stored. */
export const label = (
  prefix: 'status' | 'field' | 'barter.status' | 'shell.condition' | 'market.method' | 'market.state' | 'market.claim' | 'market.deal' | 'market.request',
  value: string,
): string => {
  const key = prefix === 'status' || prefix === 'field' ? `${prefix}.${value}` : `${prefix}_${value}`;
  return hasShellKey(key) ? t(key) : value;
};

export async function setShellLocale(requested: readonly string[] | string): Promise<void> {
  await active.setLocale(requested);
}

/** Translate the static template. The English text in index.html is only the pre-script fallback. */
export function applyShellStrings(doc: Document): void {
  for (const element of doc.querySelectorAll<HTMLElement>('[data-i18n]')) {
    const key = element.dataset.i18n!;
    if (!hasShellKey(key)) continue;
    const count = element.dataset.i18nCount;
    element.textContent = count === undefined ? t(key) : tp(key, Number(count));
  }
  for (const [data, attribute] of [['i18nLabel', 'aria-label'], ['i18nPlaceholder', 'placeholder']] as const) {
    for (const element of doc.querySelectorAll<HTMLElement>(`[data-${data === 'i18nLabel' ? 'i18n-label' : 'i18n-placeholder'}]`)) {
      const key = element.dataset[data]!;
      if (hasShellKey(key)) element.setAttribute(attribute, t(key));
    }
  }
  doc.documentElement.lang = active.locale;
  doc.documentElement.dir = active.dir;
}
