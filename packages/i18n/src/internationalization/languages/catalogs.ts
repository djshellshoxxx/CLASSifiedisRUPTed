// Seed catalogs shipped inside the module. The JSON files packages/i18n/messages/<locale>.json named by the spec
// are outside this module's code directory; these objects carry the keys the two i18n modules themselves need,
// plus the pre-publish recall warning the PWA shows (CTR-PRV-001 PRV-6).
import { generatePseudolocale, type Catalog } from './validate.ts';

export const en: Catalog = {
  'language.automatic': 'Automatic',
  'language.changed': 'Language changed to {language}',
  'listing.saved_local': 'Saved on this device',
  'listing.publish_recall_warning': "Before you publish: this creates a signed public file. Copies that other vaults fetch cannot be recalled. A signed withdrawal asks peers to stop showing this listing, but it cannot delete copies they already hold.",
  'listing.republish_recall_warning': "Before you publish changes: this signs a new public file. Copies of the earlier file that other vaults already fetched cannot be recalled. A signed withdrawal asks peers to stop showing this listing, but it cannot delete copies they already hold.",
  'offers.count': { one: '{count} offer', other: '{count} offers' },
  'money.approx': '≈ {amount}, quote from {source} at {time}',
  'money.approx_old': '≈ {amount}, quote from {source} at {time} (old quote)',
  'money.approx_unavailable': '≈ {amount}, quote details unavailable',
};
export const de: Catalog = {
  'language.automatic': 'Automatisch',
  'language.changed': 'Sprache geändert auf {language}',
  'listing.saved_local': 'Auf diesem Gerät gespeichert',
  'listing.publish_recall_warning': "Vor dem Veröffentlichen: Dabei entsteht eine signierte öffentliche Datei. Kopien, die andere Tresore abrufen, können nicht zurückgerufen werden. Ein signierter Widerruf bittet Peers, diese Anzeige nicht mehr zu zeigen, kann aber Kopien, die sie bereits besitzen, nicht löschen.",
  'listing.republish_recall_warning': "Vor dem Veröffentlichen der Änderungen: Dabei wird eine neue öffentliche Datei signiert. Kopien der früheren Datei, die andere Tresore bereits abgerufen haben, können nicht zurückgerufen werden. Ein signierter Widerruf bittet Peers, diese Anzeige nicht mehr zu zeigen, kann aber Kopien, die sie bereits besitzen, nicht löschen.",
  'offers.count': { one: '{count} Angebot', other: '{count} Angebote' },
  'money.approx': '≈ {amount}, Kurs von {source} um {time}',
  'money.approx_old': '≈ {amount}, Kurs von {source} um {time} (alter Kurs)',
  'money.approx_unavailable': '≈ {amount}, Kursdetails nicht verfügbar',
};
export const fr: Catalog = {
  'language.automatic': 'Automatique',
  'language.changed': 'Langue changée en {language}',
  'listing.saved_local': 'Enregistré sur cet appareil',
  'listing.publish_recall_warning': "Avant de publier : cela crée un fichier public signé. Les copies récupérées par d’autres coffres ne peuvent pas être rappelées. Un retrait signé demande aux pairs de ne plus afficher cette annonce, mais ne peut pas supprimer les copies qu’ils détiennent déjà.",
  'listing.republish_recall_warning': "Avant de publier les modifications : cela signe un nouveau fichier public. Les copies de l’ancien fichier déjà récupérées par d’autres coffres ne peuvent pas être rappelées. Un retrait signé demande aux pairs de ne plus afficher cette annonce, mais ne peut pas supprimer les copies qu’ils détiennent déjà.",
  'offers.count': { one: '{count} offre', many: '{count} d’offres', other: '{count} offres' },
  'money.approx': '≈ {amount}, cours de {source} à {time}',
  'money.approx_old': '≈ {amount}, cours de {source} à {time} (ancien cours)',
  'money.approx_unavailable': '≈ {amount}, détails du cours indisponibles',
};
export const es: Catalog = {
  'language.automatic': 'Automático',
  'language.changed': 'Idioma cambiado a {language}',
  'listing.saved_local': 'Guardado en este dispositivo',
  'listing.publish_recall_warning': "Antes de publicar: esto crea un archivo público firmado. Las copias que otras bóvedas obtengan no se pueden retirar. Una retirada firmada pide a los pares que dejen de mostrar este anuncio, pero no puede borrar las copias que ya tienen.",
  'listing.republish_recall_warning': "Antes de publicar los cambios: esto firma un archivo público nuevo. Las copias del archivo anterior que otras bóvedas ya hayan obtenido no se pueden retirar. Una retirada firmada pide a los pares que dejen de mostrar este anuncio, pero no puede borrar las copias que ya tienen.",
  'offers.count': { one: '{count} oferta', many: '{count} de ofertas', other: '{count} ofertas' },
  'money.approx': '≈ {amount}, cotización de {source} a las {time}',
  'money.approx_old': '≈ {amount}, cotización de {source} a las {time} (cotización antigua)',
  'money.approx_unavailable': '≈ {amount}, detalles de la cotización no disponibles',
};
export const SHIPPED_LOCALES = ['en', 'de', 'fr', 'es'] as const;
export const PSEUDO_LOCALES = ['en-XA', 'ar-XB'] as const;
export const shippedCatalogs: Readonly<Record<string, Catalog>> = {
  en, de, fr, es,
  'en-XA': generatePseudolocale('en-XA', en),
  'ar-XB': generatePseudolocale('ar-XB', en),
};
/** Language names in their own language, for the language settings screen. */
export const LANGUAGE_NAMES: Readonly<Record<string, string>> = { en: 'English', de: 'Deutsch', fr: 'Français', es: 'Español' };
