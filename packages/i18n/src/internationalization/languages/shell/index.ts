import { shippedCatalogs } from '../catalogs.ts';
import { generatePseudolocale, type Catalog } from '../validate.ts';
import { de } from './de.ts';
import { en } from './en.ts';
import { es } from './es.ts';
import { fr } from './fr.ts';

/** Keys the PWA may ask for: its own strings plus the publish warnings from the shared seed catalog. */
export type ShellKey = keyof typeof en | 'listing.publish_recall_warning' | 'listing.republish_recall_warning';
/** Shared seed keys (listing warnings, money labels) plus the PWA shell strings. */
export const shellEnglish: Catalog = { ...shippedCatalogs['en'], ...en };
const translated: Readonly<Record<string, Catalog>> = { de, es, fr };

/** All dictionaries are bundled offline, so loading never needs the network. */
export async function loadShellCatalog(locale: string): Promise<Catalog> {
  if (locale === 'en') return shellEnglish;
  if (locale === 'en-XA' || locale === 'ar-XB') return generatePseudolocale(locale, shellEnglish);
  const messages = translated[locale];
  if (!messages) throw new Error('Unsupported shell language');
  return { ...shippedCatalogs[locale], ...messages };
}
