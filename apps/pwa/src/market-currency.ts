// Currency definitions for offers and payments. The trust root is this release itself: the snapshot was signed
// once with a key that was then discarded, so changing any asset means shipping a newly signed snapshot.
import type { DealAssetDescriptor, PaymentMethod } from '../../../packages/commerce/src/index.ts';

const fiat = (code: string, name: string) => ({ code, name, kind: 'fiat' as const, decimals: 2 });
const assets = [
  fiat('CAD', 'Canadian dollar'), fiat('CHF', 'Swiss franc'), fiat('EUR', 'Euro'), fiat('GBP', 'Pound sterling'), fiat('USD', 'US dollar'),
  { code: 'BTC', name: 'Bitcoin', kind: 'crypto' as const, decimals: 8, chainId: 'bitcoin-mainnet' as const },
  { code: 'ETH', name: 'Ether', kind: 'crypto' as const, decimals: 18, chainId: 'ethereum-mainnet' as const },
  { code: 'USDC', name: 'USD Coin', kind: 'crypto' as const, decimals: 6, chainId: 'ethereum-mainnet' as const, contract: '0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48' },
];

export const CURRENCY_SNAPSHOT = {
  payload: { schema: 'classrup.commerce.currency_snapshot/v1' as const, version: '2026-12-01',
    sourceUrl: 'https://www.iso.org/iso-4217-currency-codes.html', assets },
  signerDid: 'did:key:z6MkqoEzjDeGvM2ZrvVP6g9XfAbhCWcxwwN9xNgJWYsbXsnX',
  signature: 'NTV2oe0ck6T9rtli6vIQCXFl-up8Gw_u4dFkJPVaMx89jhmQ1k7Rqgu8hzFVWTyl8b1pTTiXsnp37uH8qWvyBg',
};

export const CURRENCY_CODES: readonly string[] = assets.map(asset => asset.code);
/** Offers list the listing's own currency first. */
export const PAYMENT_METHODS: readonly PaymentMethod[] = ['cash', 'external', 'crypto'];
export const CRYPTO_ASSETS: Readonly<Record<string, DealAssetDescriptor>> = Object.fromEntries(assets.flatMap(asset =>
  asset.kind === 'crypto' ? [[asset.code, { code: asset.code, kind: asset.kind, decimals: asset.decimals, chainId: asset.chainId,
    ...('contract' in asset ? { contract: asset.contract } : {}) }]] : []));
export const decimalsOf = (code: string): number | undefined => assets.find(asset => asset.code === code)?.decimals;
