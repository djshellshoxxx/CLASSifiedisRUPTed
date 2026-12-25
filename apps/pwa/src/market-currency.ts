// Currency definitions for offers and payments: every circulating ISO 4217 code plus BTC, ETH and USDC (MNY-2).
// The trust root is this release itself: the snapshot was signed once with a key that was then discarded, so changing
// any asset in releaseCurrencySnapshotPayload means shipping a newly signed snapshot.
import { releaseCurrencySnapshotPayload, type DealAssetDescriptor, type PaymentMethod } from '../../../packages/commerce/src/index.ts';
import type { CurrencySpec } from '../../../packages/i18n/src/index.ts';

const payload = releaseCurrencySnapshotPayload('2026-12-24');

export const CURRENCY_SNAPSHOT = {
  payload,
  signerDid: 'did:key:z6MknZbBUJ8bCbs8bwyehWwj2gcfoUtmYtcxe3673KHFPpWo',
  signature: 'rtErO8iuQ50rHrisbYSq7rfx1SKBkG09ox_DWMJvVy8k4vI9fEZQPaVuPxjQ8Aoxq8hfWKplHpKWkS3FgMs5DA',
};

/** Offered first, in the order earlier releases listed them; the listing form's currency leads. */
const COMMON = ['CAD', 'CHF', 'EUR', 'GBP', 'USD', 'BTC', 'ETH', 'USDC'];
const byCode = new Map(payload.assets.map(asset => [asset.code, asset]));

export const CURRENCY_CODES: readonly string[] = [...COMMON, ...payload.assets.map(asset => asset.code).filter(code => !COMMON.includes(code))];
export const PAYMENT_METHODS: readonly PaymentMethod[] = ['cash', 'external', 'crypto'];
export const CRYPTO_ASSETS: Readonly<Record<string, DealAssetDescriptor>> = Object.fromEntries(payload.assets.flatMap(asset =>
  asset.kind === 'crypto' && asset.chainId ? [[asset.code, { code: asset.code, kind: asset.kind, decimals: asset.decimals, chainId: asset.chainId,
    ...(asset.contract ? { contract: asset.contract } : {}) }]] : []));
export const decimalsOf = (code: string): number | undefined => byCode.get(code)?.decimals;
/** How to format an ISO currency; crypto and unknown codes keep their exact minor units on screen. */
export const isoSpecOf = (code: string): CurrencySpec | undefined => {
  const asset = byCode.get(code);
  return asset?.kind === 'fiat' ? { code, exponent: asset.decimals, kind: 'iso' } : undefined;
};
