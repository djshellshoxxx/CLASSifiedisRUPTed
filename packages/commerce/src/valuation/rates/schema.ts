import { appError, err, ok, timestamp, uuidv7, z, type AppError, type Result } from '@classrup/kernel';
import { canonicalizeBytes, encodeBase64url } from '@classrup/security';
import { classification } from '@classrup/privacy';
import type { Rational } from '../precision/index.ts';

export const RATES_MODULE = 'F09.S03.M02';
export const FX_QUOTE_SCHEMA = 'classrup.commerce.fx_quote/v1';
export const FX_QUOTE_REVOCATION_SCHEMA = 'classrup.commerce.fx_quote_revocation/v1';

export const CURRENCY_CODE_RE = /^[A-Z][A-Z0-9]{1,9}$/;
export const POSITIVE_INT_40_RE = /^[1-9][0-9]{0,39}$/;
const DECIMAL_RATE_RE = /^(?:0|[1-9][0-9]{0,39})(?:\.([0-9]{1,18}))?$/;

export const fxPurposeSchema = z.enum(['general', 'barter_normalization']);
export type FxPurpose = z.output<typeof fxPurposeSchema>;

export const fxSourceKindSchema = z.enum(['provider', 'manual', 'derived']);
export type FxSourceKind = z.output<typeof fxSourceKindSchema>;

export const fxStatusSchema = z.enum(['issued', 'expired', 'revoked']);
export type FxStatus = z.output<typeof fxStatusSchema>;

export const fxVerificationLabelSchema = z.enum([
  'relay_signed',
  'issuer_signed',
  'fetched_here',
  'asserted_unverified',
]);
export type FxVerificationLabel = z.output<typeof fxVerificationLabelSchema>;

export const rationalSchema = z.strictObject({
  num: z.string().regex(POSITIVE_INT_40_RE),
  den: z.string().regex(POSITIVE_INT_40_RE),
});

export const assetDescriptorSchema = z.strictObject({
  code: z.string().regex(/^[A-Z0-9]{2,10}$/),
  kind: z.enum(['fiat', 'crypto']),
  decimals: z.int().min(0).max(36),
  chainId: z.enum(['bitcoin-mainnet', 'ethereum-mainnet']).optional(),
  contract: z.string().max(42).optional(),
  digest: z.string().max(128).optional(),
});
export type FxAssetDescriptor = z.output<typeof assetDescriptorSchema>;

export const reDerivedSchema = z.strictObject({
  referenceRate: rationalSchema,
  referenceSource: z.literal('ecb-daily'),
  deviationBps: z.int().min(0),
  checkedAt: timestamp(),
});
export type FxReDerived = z.output<typeof reDerivedSchema>;

export const fxQuoteRecordSchema = z.strictObject({
  id: uuidv7(),
  vaultId: uuidv7(),
  base: z.string().regex(CURRENCY_CODE_RE),
  quote: z.string().regex(CURRENCY_CODE_RE),
  rateNum: z.string().regex(POSITIVE_INT_40_RE),
  rateDen: z.string().regex(POSITIVE_INT_40_RE),
  source: z.string().min(1).max(160),
  sourceKind: fxSourceKindSchema,
  purpose: fxPurposeSchema,
  label: z.string().min(1).max(260).optional(),
  reason: z.string().min(1).max(200).optional(),
  asOf: timestamp(),
  expiresAt: timestamp(),
  status: fxStatusSchema,
  derivedFrom: z.array(uuidv7()).max(4).optional(),
  issuerRef: z.string().min(1).max(160),
  sig: z.string().min(1).max(256).optional(),
  sourceSigned: z.boolean(),
  issuerSigned: z.boolean(),
  signatureUnverifiableAfterPseudonymization: z.boolean().optional(),
  verificationLabel: fxVerificationLabelSchema,
  receivedFrom: z.string().min(1).max(160).optional(),
  receivedAt: timestamp().optional(),
  reDerived: reDerivedSchema.optional(),
  assetDescriptors: z.array(assetDescriptorSchema).max(2).optional(),
  relayDisplayName: z.string().min(1).max(80).optional(),
  issuerPseudonym: z.string().min(1).max(80).optional(),
  revision: z.int().min(1),
  createdAt: timestamp(),
});
export type FxQuote = z.output<typeof fxQuoteRecordSchema>;

/** Embedded wire representation passed into verify_embedded / quote_label. */
export const embeddedFxQuoteInputSchema = z.strictObject({
  id: uuidv7(),
  vaultId: uuidv7().optional(),
  base: z.string().regex(CURRENCY_CODE_RE),
  quote: z.string().regex(CURRENCY_CODE_RE),
  rateNum: z.string().regex(POSITIVE_INT_40_RE),
  rateDen: z.string().regex(POSITIVE_INT_40_RE),
  source: z.string().min(1).max(160),
  sourceKind: fxSourceKindSchema,
  purpose: fxPurposeSchema,
  label: z.string().min(1).max(260).optional(),
  reason: z.string().min(1).max(200).optional(),
  asOf: timestamp(),
  expiresAt: timestamp(),
  status: fxStatusSchema.optional(),
  derivedFrom: z.array(uuidv7()).max(4).optional(),
  issuerRef: z.string().min(1).max(160),
  sig: z.string().min(1).max(256).optional(),
  sourceSigned: z.boolean().optional(),
  issuerSigned: z.boolean().optional(),
  verificationLabel: fxVerificationLabelSchema.optional(),
  receivedFrom: z.string().min(1).max(160).optional(),
  receivedAt: timestamp().optional(),
  reDerived: reDerivedSchema.optional(),
  assetDescriptors: z.array(assetDescriptorSchema).max(2).optional(),
  relayDisplayName: z.string().min(1).max(80).optional(),
  issuerPseudonym: z.string().min(1).max(80).optional(),
  revision: z.int().min(1).optional(),
  createdAt: timestamp(),
});
export type EmbeddedFxQuoteInput = z.output<typeof embeddedFxQuoteInputSchema>;

export const quoteLabelSchema = z.strictObject({
  source: z.string().min(1).max(80),
  sourceKind: fxSourceKindSchema,
  issuerDisplay: z.string().min(1).max(80).optional(),
  label: z.string().min(1).max(320).optional(),
  signatureVerified: z.boolean(),
  asOf: timestamp(),
  expiresAt: timestamp(),
  status: fxStatusSchema,
  pinned: z.strictObject({ consentCollected: z.boolean() }).optional(),
});
export type QuoteLabel = z.output<typeof quoteLabelSchema>;

/** F10.S02.M02 field classification map for classrup.commerce.fx_quote/v1. */
export const FX_QUOTE_CLASSIFICATION_MAP = (() => {
  const map: classification.ClassificationMap = {
    schema: FX_QUOTE_SCHEMA,
    fields: {
      id: { class: 'P0' },
      vaultId: { class: 'P1' },
      base: { class: 'P0' },
      quote: { class: 'P0' },
      rateNum: { class: 'P0' },
      rateDen: { class: 'P0' },
      source: { class: 'P1' },
      sourceKind: { class: 'P0' },
      purpose: { class: 'P0' },
      label: { class: 'P1' },
      reason: { class: 'P1' },
      asOf: { class: 'P0' },
      expiresAt: { class: 'P0' },
      status: { class: 'P0' },
      'derivedFrom[]': { class: 'P0' },
      issuerRef: { class: 'P1', redact: 'hash' },
      sig: { class: 'P1' },
      sourceSigned: { class: 'P0' },
      issuerSigned: { class: 'P0' },
      signatureUnverifiableAfterPseudonymization: { class: 'P0' },
      verificationLabel: { class: 'P0' },
      receivedFrom: { class: 'P1', redact: 'hash' },
      receivedAt: { class: 'P1' },
      'reDerived.referenceRate.num': { class: 'P0' },
      'reDerived.referenceRate.den': { class: 'P0' },
      'reDerived.referenceSource': { class: 'P0' },
      'reDerived.deviationBps': { class: 'P0' },
      'reDerived.checkedAt': { class: 'P0' },
      'assetDescriptors[].code': { class: 'P0' },
      'assetDescriptors[].kind': { class: 'P0' },
      'assetDescriptors[].decimals': { class: 'P0' },
      'assetDescriptors[].chainId': { class: 'P0' },
      'assetDescriptors[].contract': { class: 'P0' },
      'assetDescriptors[].digest': { class: 'P0' },
      relayDisplayName: { class: 'P0' },
      issuerPseudonym: { class: 'P1' },
      revision: { class: 'P0' },
      createdAt: { class: 'P0' },
    },
  };
  const paths = classification.fieldPathsOfZod(fxQuoteRecordSchema);
  const check = classification.validateCoverage(map, paths);
  if (!check.ok) throw new Error(`FxQuote classification coverage failed: ${check.error.code}`);
  return map;
})();

try {
  classification.registerClassification(FX_QUOTE_CLASSIFICATION_MAP);
} catch {
  // Ignore duplicate registration on module reload in test harnesses.
}

export function gcdBigInt(a: bigint, b: bigint): bigint {
  let x = a < 0n ? -a : a;
  let y = b < 0n ? -b : b;
  while (y !== 0n) {
    const t = x % y;
    x = y;
    y = t;
  }
  return x;
}

export function reduceRational(num: bigint, den: bigint): Result<Rational, AppError> {
  if (num <= 0n || den <= 0n) return err(appError('VALIDATION_FAILED', { fields: [{ path: 'rate', code: 'NON_POSITIVE' }] }));
  const g = gcdBigInt(num, den);
  const rNum = (num / g).toString();
  const rDen = (den / g).toString();
  if (rNum.length > 40 || rDen.length > 40) {
    return err(appError('VALIDATION_FAILED', { fields: [{ path: 'rate', code: 'MAX_DIGITS_EXCEEDED' }] }));
  }
  return ok({ num: rNum, den: rDen });
}

/** Exact decimal-string to reduced rational conversion with zero floating-point operations. */
export function parseDecimalRateToRational(token: string): Result<Rational, AppError> {
  if (typeof token !== 'string') return err(appError('VALIDATION_FAILED', { fields: [{ path: 'rate', code: 'INVALID_TYPE' }] }));
  const match = DECIMAL_RATE_RE.exec(token);
  if (!match) return err(appError('VALIDATION_FAILED', { fields: [{ path: 'rate', code: 'INVALID_DECIMAL_TOKEN' }] }));
  const dot = token.indexOf('.');
  const whole = dot === -1 ? token : token.slice(0, dot);
  const frac = dot === -1 ? '' : token.slice(dot + 1);
  if (frac.length > 18) return err(appError('VALIDATION_FAILED', { fields: [{ path: 'rate', code: 'MAX_FRACTION_DIGITS' }] }));
  const num = BigInt(whole + frac);
  if (num <= 0n) return err(appError('VALIDATION_FAILED', { fields: [{ path: 'rate', code: 'NON_POSITIVE' }] }));
  const den = 10n ** BigInt(frac.length);
  return reduceRational(num, den);
}

/** Computes |a - b| / b in integer basis points using BigInt only. */
export function rationalDeviationBps(a: Rational, b: Rational): number {
  const aNum = BigInt(a.num);
  const aDen = BigInt(a.den);
  const bNum = BigInt(b.num);
  const bDen = BigInt(b.den);
  const left = aNum * bDen;
  const right = bNum * aDen;
  const diff = left >= right ? left - right : right - left;
  const denom = bNum * aDen;
  const bps = (diff * 10_000n + denom / 2n) / denom;
  return bps > BigInt(Number.MAX_SAFE_INTEGER) ? Number.MAX_SAFE_INTEGER : Number(bps);
}

/** Checks |candidate - reference| / reference > 50% (V04) using exact BigInt multiplication. */
export function exceedsDeviationLimit(candidate: Rational, reference: Rational, maxPct = 50n): boolean {
  const cNum = BigInt(candidate.num);
  const cDen = BigInt(candidate.den);
  const rNum = BigInt(reference.num);
  const rDen = BigInt(reference.den);
  const left = cNum * rDen;
  const right = rNum * cDen;
  const diff = left >= right ? left - right : right - left;
  return diff * 100n > maxPct * (rNum * cDen);
}

/** Parses ECB daily XML without floating point; supports direct, inverse, and EUR-triangulated pairs. */
export function parseEcbDailyXml(
  xml: string,
  base: string,
  quote: string,
): Result<{ readonly rateToken?: string; readonly rational: Rational; readonly asOf: string; readonly derived: boolean }, AppError> {
  if (typeof xml !== 'string' || xml.length === 0) {
    return err(appError('DEPENDENCY_UNAVAILABLE'));
  }
  const timeMatch = /\btime\s*=\s*['"](\d{4}-\d{2}-\d{2})['"]/.exec(xml);
  if (!timeMatch) return err(appError('VALIDATION_FAILED', { fields: [{ path: 'xml', code: 'MISSING_DATE' }] }));
  const asOf = `${timeMatch[1]}T09:00:00.000Z`;
  if (Number.isNaN(Date.parse(asOf))) return err(appError('VALIDATION_FAILED', { fields: [{ path: 'xml', code: 'INVALID_DATE' }] }));

  const rates = new Map<string, string>();
  const cubeRe = /<Cube\b[^>]*>/g;
  for (const m of xml.matchAll(cubeRe)) {
    const tag = m[0];
    const cMatch = /\bcurrency\s*=\s*['"]([A-Z]{3})['"]/.exec(tag);
    const rMatch = /\brate\s*=\s*['"]([^'"]+)['"]/.exec(tag);
    if (cMatch && rMatch) rates.set(cMatch[1]!, rMatch[1]!);
  }

  if (base === 'EUR') {
    const tok = rates.get(quote);
    if (!tok) return err(appError('VALIDATION_FAILED', { fields: [{ path: 'pair', code: 'PAIR_NOT_IN_FEED' }] }));
    const parsed = parseDecimalRateToRational(tok);
    return parsed.ok ? ok({ rateToken: tok, rational: parsed.value, asOf, derived: false }) : parsed;
  }
  if (quote === 'EUR') {
    const tok = rates.get(base);
    if (!tok) return err(appError('VALIDATION_FAILED', { fields: [{ path: 'pair', code: 'PAIR_NOT_IN_FEED' }] }));
    const parsed = parseDecimalRateToRational(tok);
    if (!parsed.ok) return parsed;
    const inv = reduceRational(BigInt(parsed.value.den), BigInt(parsed.value.num));
    return inv.ok ? ok({ rational: inv.value, asOf, derived: false }) : inv;
  }
  const baseTok = rates.get(base);
  const quoteTok = rates.get(quote);
  if (!baseTok || !quoteTok) return err(appError('VALIDATION_FAILED', { fields: [{ path: 'pair', code: 'PAIR_NOT_IN_FEED' }] }));
  const rBase = parseDecimalRateToRational(baseTok);
  if (!rBase.ok) return rBase;
  const rQuote = parseDecimalRateToRational(quoteTok);
  if (!rQuote.ok) return rQuote;
  const crossed = reduceRational(
    BigInt(rQuote.value.num) * BigInt(rBase.value.den),
    BigInt(rQuote.value.den) * BigInt(rBase.value.num),
  );
  return crossed.ok ? ok({ rational: crossed.value, asOf, derived: true }) : crossed;
}

export interface FxQuoteSigningBody {
  readonly schema: 'classrup.commerce.fx_quote/v1';
  readonly id: string;
  readonly base: string;
  readonly quote: string;
  readonly rateNum: string;
  readonly rateDen: string;
  readonly source: string;
  readonly sourceKind: FxSourceKind;
  readonly purpose: FxPurpose;
  readonly label?: string;
  readonly reason?: string;
  readonly asOf: string;
  readonly expiresAt: string;
  readonly issuerRef: string;
  readonly derivedFrom?: readonly string[];
  readonly assetDescriptors?: readonly FxAssetDescriptor[];
  readonly createdAt: string;
}

export function quoteSigningObject(q: {
  readonly id: string;
  readonly base: string;
  readonly quote: string;
  readonly rateNum: string;
  readonly rateDen: string;
  readonly source: string;
  readonly sourceKind: FxSourceKind;
  readonly purpose: FxPurpose;
  readonly label?: string;
  readonly reason?: string;
  readonly asOf: string;
  readonly expiresAt: string;
  readonly issuerRef: string;
  readonly derivedFrom?: readonly string[];
  readonly assetDescriptors?: readonly FxAssetDescriptor[];
  readonly createdAt: string;
}): FxQuoteSigningBody {
  return {
    schema: FX_QUOTE_SCHEMA,
    id: q.id,
    base: q.base,
    quote: q.quote,
    rateNum: q.rateNum,
    rateDen: q.rateDen,
    source: q.source,
    sourceKind: q.sourceKind,
    purpose: q.purpose,
    ...(q.label !== undefined ? { label: q.label } : {}),
    ...(q.reason !== undefined ? { reason: q.reason } : {}),
    asOf: q.asOf,
    expiresAt: q.expiresAt,
    issuerRef: q.issuerRef,
    ...(q.derivedFrom !== undefined ? { derivedFrom: q.derivedFrom } : {}),
    ...(q.assetDescriptors !== undefined ? { assetDescriptors: q.assetDescriptors } : {}),
    createdAt: q.createdAt,
  };
}

export function fxQuoteSigningBytes(q: Parameters<typeof quoteSigningObject>[0]): Uint8Array {
  return canonicalizeBytes(quoteSigningObject(q));
}

export function signFxQuoteBody(
  q: Parameters<typeof quoteSigningObject>[0],
  signer: (bytes: Uint8Array) => Uint8Array,
): string {
  return encodeBase64url(signer(fxQuoteSigningBytes(q)));
}
