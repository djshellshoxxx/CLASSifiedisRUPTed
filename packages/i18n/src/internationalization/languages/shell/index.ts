import { shippedCatalogs } from '../catalogs.ts';
import { generatePseudolocale, type Catalog } from '../validate.ts';
// CTR-UX-001 UX-3 catalog path. en is the source; the other locales are machine-written and need review by a fluent speaker.
import en from '../../../../messages/en.json' with { type: 'json' };

/** Keys the PWA may ask for: its own strings plus the publish warnings from the shared seed catalog. */
export type ShellKey = keyof typeof en | 'listing.publish_recall_warning' | 'listing.republish_recall_warning';
/** Shared seed keys (listing warnings, money labels) plus the PWA shell strings. */
export const shellEnglish: Catalog = { ...shippedCatalogs['en'], ...en };
// Separate chunks: only the reader's language is initial JavaScript (CTR-OBS-001 OBS-5).
const translated: Readonly<Record<string, () => Promise<Catalog>>> = {
  de: async () => (await import('../../../../messages/de.json', { with: { type: 'json' } })).default,
  es: async () => (await import('../../../../messages/es.json', { with: { type: 'json' } })).default,
  fr: async () => (await import('../../../../messages/fr.json', { with: { type: 'json' } })).default,
};

/** All dictionaries ship with the app and are precached for offline use. */
export async function loadShellCatalog(locale: string): Promise<Catalog> {
  if (locale === 'en') return shellEnglish;
  if (locale === 'en-XA' || locale === 'ar-XB') return generatePseudolocale(locale, shellEnglish);
  const load = translated[locale];
  if (!load) throw new Error('Unsupported shell language');
  return { ...shippedCatalogs[locale], ...await load() };
}
