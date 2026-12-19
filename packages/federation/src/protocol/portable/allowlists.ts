import {
  appError,
  canonicalJson,
  codePointLength,
  err,
  money,
  ok,
  type AppError,
  type Counter,
  type Logger,
  type MetricsRegistry,
  type Result,
} from '@classrup/kernel';
import {
  MAX_INBOUND_STRING_CODE_POINTS,
  MAX_PARTICIPANTS_PAYLOAD_BYTES,
  MAX_PORTABLE_ENVELOPE_BYTES,
  assertCoarseTime,
  assertImageCleanForExport,
  assertPublicCell,
  ceilToPublicHour,
  floorToPublicHour,
  snapToPublicCell,
  type CoarseTimePort,
  type ImageCleanPort,
  type MediaCheckInput,
  type PublicCellPort,
} from './ports.ts';
import { payloadTooLargeErr, portableErr, portableError, unsupportedSchemaVersionErr } from './errors.ts';
import { entryFor } from './registry.ts';

export type PortableProjectionType =
  | 'classrup.bazaar.listing/v1'
  | 'classrup.identity.profile/v1'
  | 'classrup.services.offering/v1'
  | 'classrup.rentals.offering/v1'
  | 'classrup.rentals.busy_blocks/v1';

export type MirrorInputType = PortableProjectionType | 'classrup.federation.tombstone/v1';

export interface AllowlistSpec {
  readonly type: PortableProjectionType;
  readonly schemaVersion: string;
  readonly owner: string;
  readonly privacyClass: 'P0';
  readonly allowedFields: readonly string[];
  readonly fieldClasses: Readonly<Record<string, 'P0'>>;
}

function makeFieldClasses(fields: readonly string[]): Readonly<Record<string, 'P0'>> {
  const map: Record<string, 'P0'> = {};
  for (const f of fields) map[f] = 'P0';
  return Object.freeze(map);
}

const BAZAAR_LISTING_FIELDS = [
  'listingId',
  'kind',
  'title',
  'description',
  'categoryId',
  'condition',
  'media',
  'tags',
  'locale',
  'regionCell',
  'subtypeRef',
  'tenantId',
  'listingRevision',
  'publishedAt',
  'expiresAt',
  'inStock',
  'barterAcceptable',
  'mailboxHints',
  'federationOptIn',
  'variants',
  'sell',
  'want',
  'giveaway',
] as const;

const PROFILE_FIELDS = [
  'did',
  'displayPseudonym',
  'bio',
  'avatar',
  'languages',
  'regionCell',
  'region',
  'mailboxes',
  'mailboxHints',
  'publishedAt',
] as const;

const SERVICES_OFFERING_FIELDS = [
  'offeringId',
  'providerId',
  'listingId',
  'skillCodes',
  'rateType',
  'rate',
  'minBillableMinutes',
  'serviceAreaCell',
  'providerTimeZone',
  'remoteCapable',
  'credentials',
  'seq',
  'prev',
  'publishedAt',
] as const;

const RENTALS_OFFERING_FIELDS = [
  'offeringId',
  'ownerId',
  'listingId',
  'rates',
  'quantity',
  'durations',
  'buffers',
  'leadTimeMinutes',
  'horizonDays',
  'timeZone',
  'blackoutDates',
  'lateFee',
  'cancellationPolicy',
  'declaredValue',
  'checklistTemplate',
  'pickupAreaCell',
  'revision',
] as const;

const RENTALS_BUSY_BLOCKS_FIELDS = ['offeringId', 'fromUtc', 'toUtc', 'intervals'] as const;

export const ALLOWLISTS: Readonly<Record<PortableProjectionType, AllowlistSpec>> = Object.freeze({
  'classrup.bazaar.listing/v1': Object.freeze({
    type: 'classrup.bazaar.listing/v1',
    schemaVersion: '1.0.0',
    owner: 'F01.S01.M03',
    privacyClass: 'P0',
    allowedFields: BAZAAR_LISTING_FIELDS,
    fieldClasses: makeFieldClasses(BAZAAR_LISTING_FIELDS),
  }),
  'classrup.identity.profile/v1': Object.freeze({
    type: 'classrup.identity.profile/v1',
    schemaVersion: '1.0.0',
    owner: 'F07.S02.M02',
    privacyClass: 'P0',
    allowedFields: PROFILE_FIELDS,
    fieldClasses: makeFieldClasses(PROFILE_FIELDS),
  }),
  'classrup.services.offering/v1': Object.freeze({
    type: 'classrup.services.offering/v1',
    schemaVersion: '1.0.0',
    owner: 'F03.S01.M01',
    privacyClass: 'P0',
    allowedFields: SERVICES_OFFERING_FIELDS,
    fieldClasses: makeFieldClasses(SERVICES_OFFERING_FIELDS),
  }),
  'classrup.rentals.offering/v1': Object.freeze({
    type: 'classrup.rentals.offering/v1',
    schemaVersion: '1.0.0',
    owner: 'F05.S01.M01',
    privacyClass: 'P0',
    allowedFields: RENTALS_OFFERING_FIELDS,
    fieldClasses: makeFieldClasses(RENTALS_OFFERING_FIELDS),
  }),
  'classrup.rentals.busy_blocks/v1': Object.freeze({
    type: 'classrup.rentals.busy_blocks/v1',
    schemaVersion: '1.0.0',
    owner: 'F05.S01.M01',
    privacyClass: 'P0',
    allowedFields: RENTALS_BUSY_BLOCKS_FIELDS,
    fieldClasses: makeFieldClasses(RENTALS_BUSY_BLOCKS_FIELDS),
  }),
});

export function allowlistFor(type: string): AllowlistSpec | undefined {
  return (ALLOWLISTS as Readonly<Record<string, AllowlistSpec | undefined>>)[type];
}

const KNOWN_PORTABLE_FAMILIES = new Set([
  'classrup.bazaar.listing',
  'classrup.identity.profile',
  'classrup.services.offering',
  'classrup.rentals.offering',
  'classrup.rentals.busy_blocks',
]);

const FORBIDDEN_COORDINATE_KEYS = new Set(['lat', 'lon', 'lng', 'latitude', 'longitude']);
const FORBIDDEN_PII_KEYS = new Set([
  'homeaddress',
  'streetaddress',
  'email',
  'emailaddress',
  'phone',
  'phonenumber',
  'mobile',
  'iban',
  'ssn',
  'taxid',
  'passportnumber',
  'ipaddress',
]);

const DECLARED_TIMESTAMP_PATHS = new Set([
  'createdAt',
  'publishedAt',
  'expiresAt',
  'closesAt',
  'neededBy',
  'fromUtc',
  'toUtc',
  'start',
  'end',
]);

const PROFILE_VISIBILITY_MANAGED_KEYS = new Set([
  'bio',
  'avatar',
  'languages',
  'region',
  'regionCell',
  'mailboxes',
  'mailboxHints',
]);

const ISO_DATETIME_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:\d{2})$/;
const VERSIONED_TYPE_RE = /^(.+)\/v(\d+)$/;

const encoder = new TextEncoder();

function safeCanonicalJson(value: unknown): Result<string, AppError> {
  try {
    return ok(canonicalJson(value));
  } catch {
    return portableErr('FEDERATION_PAYLOAD_INVALID', { reason: 'non_json_serializable' });
  }
}

function utf8ByteLength(str: string): number {
  return encoder.encode(str).byteLength;
}

function isPlainRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

function checkUnknownKeys(
  obj: Record<string, unknown>,
  allowed: ReadonlySet<string>,
  prefix: string,
): Result<void, AppError> {
  for (const key of Object.keys(obj)) {
    if (!allowed.has(key)) {
      return portableErr('FEDERATION_PAYLOAD_INVALID', { field: `${prefix}.${key}`, reason: 'field_not_allowlisted' });
    }
  }
  return ok(undefined);
}

function checkStringBoundsRecursive(value: unknown, depth = 0, seen = new WeakSet<object>()): Result<void, AppError> {
  if (typeof value === 'string') {
    if (codePointLength(value) > MAX_INBOUND_STRING_CODE_POINTS) {
      return portableErr('FEDERATION_PAYLOAD_INVALID', { reason: 'string_too_long' });
    }
    return ok(undefined);
  }
  if (value === null || typeof value !== 'object') return ok(undefined);
  if (depth > 16) return portableErr('FEDERATION_PAYLOAD_INVALID', { reason: 'nesting_too_deep' });
  if (seen.has(value)) return portableErr('FEDERATION_PAYLOAD_INVALID', { reason: 'cyclic_structure' });
  seen.add(value);
  if (Array.isArray(value)) {
    for (const item of value) {
      const r = checkStringBoundsRecursive(item, depth + 1, seen);
      if (!r.ok) return r;
    }
    return ok(undefined);
  }
  for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
    if (codePointLength(k) > MAX_INBOUND_STRING_CODE_POINTS) {
      return portableErr('FEDERATION_PAYLOAD_INVALID', { reason: 'key_too_long' });
    }
    const r = checkStringBoundsRecursive(v, depth + 1, seen);
    if (!r.ok) return r;
  }
  return ok(undefined);
}

function scanObjectForForbiddenLeaks(
  value: unknown,
  options: {
    readonly allowDeclaredTimestamps: boolean;
    readonly checkExtraFineTimestamps: boolean;
    readonly errorCode: 'FEDERATION_EXPORT_FORBIDDEN_FIELD' | 'FEDERATION_PAYLOAD_INVALID';
    readonly skipKey?: string;
  },
  depth = 0,
  seen = new WeakSet<object>(),
): Result<void, AppError> {
  if (value === null || typeof value !== 'object') return ok(undefined);
  if (depth > 16) {
    return portableErr('FEDERATION_PAYLOAD_INVALID', { reason: 'nesting_too_deep' });
  }
  if (seen.has(value)) {
    return portableErr('FEDERATION_PAYLOAD_INVALID', { reason: 'cyclic_structure' });
  }
  seen.add(value);

  if (Array.isArray(value)) {
    for (const item of value) {
      const sub = scanObjectForForbiddenLeaks(item, options, depth + 1, seen);
      if (!sub.ok) return sub;
    }
    return ok(undefined);
  }

  for (const [key, val] of Object.entries(value as Record<string, unknown>)) {
    if (options.skipKey && key === options.skipKey) continue;
    const lower = key.toLowerCase();
    if (FORBIDDEN_COORDINATE_KEYS.has(lower)) {
      return portableErr(options.errorCode, { field: key, reason: 'coordinate_forbidden' });
    }
    if (options.errorCode === 'FEDERATION_EXPORT_FORBIDDEN_FIELD' && FORBIDDEN_PII_KEYS.has(lower)) {
      return portableErr('FEDERATION_EXPORT_FORBIDDEN_FIELD', { field: key, reason: 'pii_forbidden' });
    }
    if (
      options.checkExtraFineTimestamps &&
      typeof val === 'string' &&
      ISO_DATETIME_RE.test(val) &&
      !(options.allowDeclaredTimestamps && DECLARED_TIMESTAMP_PATHS.has(key))
    ) {
      const coarse = assertCoarseTime(val);
      if (!coarse.ok) {
        return portableErr(options.errorCode, { field: key, reason: 'fine_grained_timestamp' });
      }
    }
    if (val !== null && typeof val === 'object' && !(val instanceof Uint8Array)) {
      const sub = scanObjectForForbiddenLeaks(val, options, depth + 1, seen);
      if (!sub.ok) return sub;
    }
  }
  return ok(undefined);
}

interface PortableMetrics {
  readonly draftTotal: Counter;
  readonly inboundTotal: Counter;
}

const PORTABLE_METRICS_CACHE = new WeakMap<MetricsRegistry, PortableMetrics>();

function getPortableMetrics(registry: MetricsRegistry): PortableMetrics {
  const cached = PORTABLE_METRICS_CACHE.get(registry);
  if (cached) return cached;
  const handles: PortableMetrics = {
    draftTotal: registry.counter({
      name: 'classrup_federation_draft_total',
      help: 'Outbound portable draft builds by outcome',
      labels: ['outcome'],
    }),
    inboundTotal: registry.counter({
      name: 'classrup_federation_inbound_payload_total',
      help: 'Inbound payload validation outcomes',
      labels: ['outcome'],
    }),
  };
  PORTABLE_METRICS_CACHE.set(registry, handles);
  return handles;
}

function recordDraftOutcome(
  metrics: MetricsRegistry | undefined,
  logger: Logger | undefined,
  type: string,
  outcome: 'ok' | 'not_opted_in' | 'forbidden_field' | 'invalid',
  code?: string,
): void {
  if (metrics) {
    getPortableMetrics(metrics).draftTotal.inc({ outcome });
  }
  if (logger && outcome !== 'ok' && code) {
    logger.info('federation.draft.refused', { type, code });
  }
}

function recordInboundOutcome(
  metrics: MetricsRegistry | undefined,
  outcome: 'ok' | 'invalid' | 'too_large' | 'precision',
): void {
  if (metrics) {
    getPortableMetrics(metrics).inboundTotal.inc({ outcome });
  }
}

export interface PortableDraft<TPayload = Record<string, unknown>> {
  readonly v: 1;
  readonly type: PortableProjectionType;
  readonly author: string;
  readonly createdAt: string;
  readonly payload: TPayload;
  readonly ext: {
    readonly stream: 'pub';
    readonly audience: 'public';
    readonly locationLevel?: 'L2';
  };
}

export interface BuildDraftInput {
  readonly type: string;
  readonly author: string;
  readonly createdAt: string;
  readonly record: Readonly<Record<string, unknown>>;
  readonly ext?: Readonly<Record<string, unknown>>;
}

export interface BuildDraftOptions {
  readonly optedIn?: boolean;
  readonly fieldClasses?: Readonly<Record<string, 'P0' | 'P1' | 'P2' | 'P3' | 'P4'>>;
  readonly assertPublicCell?: PublicCellPort;
  readonly verifyImageClean?: ImageCleanPort;
  readonly metrics?: MetricsRegistry;
  readonly logger?: Logger;
}

export interface BuiltDraft<TPayload = Record<string, unknown>> {
  readonly draft: PortableDraft<TPayload>;
  readonly locationLevel?: 'L2';
  readonly fieldClasses: Readonly<Record<string, 'P0'>>;
  readonly droppedFields: readonly string[];
  readonly bytes: number;
}

export interface DraftPreview {
  readonly type: PortableProjectionType;
  readonly author: string;
  readonly createdAt: string;
  readonly locationLevel?: 'L2';
  readonly payload: Readonly<Record<string, unknown>>;
  readonly fieldClasses: Readonly<Record<string, 'P0'>>;
  readonly droppedFields: readonly string[];
  readonly bytes: number;
}

const ALLOWED_MEDIA_KEYS = new Set(['ref', 'alt', 'decorative']);
const ALLOWED_VARIANT_KEYS = new Set(['variantId', 'label', 'attributes', 'price', 'inStock']);
const ALLOWED_MAILBOX_HINT_KEYS = new Set(['relayId', 'mailboxId']);
const ALLOWED_SELL_KEYS = new Set([
  'askingPrice',
  'acceptedCurrencies',
  'paymentMethods',
  'cryptoAssets',
  'negotiable',
  'pickup',
  'delivery',
  'deliveryNote',
]);
const ALLOWED_WANT_KEYS = new Set([
  'categoryId',
  'keywords',
  'minCondition',
  'quantityWanted',
  'barterAcceptable',
  'barterNote',
  'maxDistanceBucket',
  'neededBy',
  'maxBudget',
]);
const ALLOWED_GIVEAWAY_KEYS = new Set(['selectionMode', 'queueLimit', 'closesAt']);
const ALLOWED_AVATAR_KEYS = new Set(['ref', 'mime', 'widthPx', 'heightPx', 'bytes', 'sha256']);
const ALLOWED_CREDENTIAL_KEYS = new Set(['label', 'issuer', 'year', 'attestation']);
const ALLOWED_CANCELLATION_POLICY_KEYS = new Set(['freeUntilHours', 'fee']);
const NON_NEGATIVE_MONEY_SCHEMA = money({ sign: 'nonNegative' });

function validateAndPickCancellationPolicy(raw: unknown): Result<unknown, AppError> {
  if (typeof raw === 'string') {
    if (raw.trim().length === 0 || codePointLength(raw) > 200) {
      return portableErr('FEDERATION_PAYLOAD_INVALID', {
        field: 'cancellationPolicy',
        reason: 'invalid_cancellation_policy_string',
      });
    }
    return ok(raw);
  }
  if (!isPlainRecord(raw)) {
    return portableErr('FEDERATION_PAYLOAD_INVALID', {
      field: 'cancellationPolicy',
      reason: 'invalid_cancellation_policy',
    });
  }
  const kCheck = checkUnknownKeys(raw, ALLOWED_CANCELLATION_POLICY_KEYS, 'cancellationPolicy');
  if (!kCheck.ok) return kCheck;
  const freeUntil = raw['freeUntilHours'];
  if (typeof freeUntil !== 'number' || !Number.isInteger(freeUntil) || freeUntil < 0 || freeUntil > 720) {
    return portableErr('FEDERATION_PAYLOAD_INVALID', {
      field: 'cancellationPolicy.freeUntilHours',
      reason: 'must_be_integer_0_720',
    });
  }
  const feeCheck = NON_NEGATIVE_MONEY_SCHEMA.safeParse(raw['fee']);
  if (!feeCheck.success) {
    return portableErr('FEDERATION_PAYLOAD_INVALID', {
      field: 'cancellationPolicy.fee',
      reason: 'invalid_non_negative_money',
    });
  }
  return ok({
    freeUntilHours: freeUntil,
    fee: { amount: feeCheck.data.amount, currency: feeCheck.data.currency },
  });
}

function collectMediaChecked(
  rawMedia: unknown,
  imageCheck: ImageCleanPort,
  inboundMode: boolean,
): Result<readonly { ref: string; alt?: string; decorative?: boolean }[], AppError> {
  if (!Array.isArray(rawMedia)) {
    return portableErr('FEDERATION_PAYLOAD_INVALID', { field: 'media', reason: 'media_required' });
  }
  const out: { ref: string; alt?: string; decorative?: boolean }[] = [];
  for (let i = 0; i < rawMedia.length; i += 1) {
    const item = rawMedia[i];
    if (!isPlainRecord(item) || typeof item['ref'] !== 'string' || item['ref'].length === 0) {
      return portableErr('FEDERATION_PAYLOAD_INVALID', { field: 'media', index: i, reason: 'invalid_media_ref' });
    }
    if (inboundMode) {
      const kCheck = checkUnknownKeys(item, ALLOWED_MEDIA_KEYS, `media[${i}]`);
      if (!kCheck.ok) return kCheck;
    } else {
      const imgRes = imageCheck(item as MediaCheckInput);
      if (!imgRes.ok) return imgRes;
    }

    const alt = typeof item['alt'] === 'string' && item['alt'].trim().length > 0 ? item['alt'] : undefined;
    const decorative = item['decorative'] === true ? true : undefined;
    if (item['decorative'] !== undefined && typeof item['decorative'] !== 'boolean') {
      return portableErr('FEDERATION_PAYLOAD_INVALID', { field: 'media', index: i, reason: 'invalid_decorative' });
    }
    if (alt === undefined && decorative !== true) {
      return portableErr('FEDERATION_PAYLOAD_INVALID', { field: 'media', index: i, reason: 'alt_or_decorative_required' });
    }
    if (alt !== undefined && codePointLength(alt) > 140) {
      return portableErr('FEDERATION_PAYLOAD_INVALID', { field: 'media', index: i, reason: 'alt_too_long' });
    }
    const cleanEntry: { ref: string; alt?: string; decorative?: boolean } = { ref: item['ref'] };
    if (alt !== undefined) cleanEntry.alt = alt;
    if (decorative === true) cleanEntry.decorative = true;
    out.push(cleanEntry);
  }
  return ok(out);
}

function validateAndPickMailboxHints(
  raw: unknown,
  field: string,
  minCount: number,
  maxCount: number,
  inboundMode: boolean,
): Result<readonly { relayId: string; mailboxId: string }[], AppError> {
  if (!Array.isArray(raw) || raw.length < minCount || raw.length > maxCount) {
    return portableErr('FEDERATION_PAYLOAD_INVALID', { field, reason: 'invalid_mailbox_hints_count' });
  }
  const out: { relayId: string; mailboxId: string }[] = [];
  for (let i = 0; i < raw.length; i += 1) {
    const h = raw[i];
    if (!isPlainRecord(h) || typeof h['relayId'] !== 'string' || typeof h['mailboxId'] !== 'string' || !h['relayId'] || !h['mailboxId']) {
      return portableErr('FEDERATION_PAYLOAD_INVALID', { field, index: i, reason: 'invalid_mailbox_hint' });
    }
    if (inboundMode) {
      const kCheck = checkUnknownKeys(h, ALLOWED_MAILBOX_HINT_KEYS, `${field}[${i}]`);
      if (!kCheck.ok) return kCheck;
    }
    out.push({ relayId: h['relayId'], mailboxId: h['mailboxId'] });
  }
  return ok(out);
}

function validateAndPickVariants(raw: unknown, inboundMode: boolean): Result<readonly Record<string, unknown>[], AppError> {
  if (!Array.isArray(raw)) {
    return portableErr('FEDERATION_PAYLOAD_INVALID', { field: 'variants', reason: 'must_be_array' });
  }
  const out: Record<string, unknown>[] = [];
  for (let i = 0; i < raw.length; i += 1) {
    const v = raw[i];
    if (!isPlainRecord(v) || typeof v['variantId'] !== 'string' || typeof v['label'] !== 'string') {
      return portableErr('FEDERATION_PAYLOAD_INVALID', { field: 'variants', index: i, reason: 'invalid_variant' });
    }
    if (inboundMode) {
      const kCheck = checkUnknownKeys(v, ALLOWED_VARIANT_KEYS, `variants[${i}]`);
      if (!kCheck.ok) return kCheck;
      if (v['attributes'] !== undefined && !isPlainRecord(v['attributes'])) {
        return portableErr('FEDERATION_PAYLOAD_INVALID', { field: 'variants', index: i, reason: 'invalid_attributes' });
      }
      if (typeof v['inStock'] !== 'boolean') {
        return portableErr('FEDERATION_PAYLOAD_INVALID', { field: 'variants', index: i, reason: 'inStock_must_be_boolean' });
      }
    }
    const entry: Record<string, unknown> = {
      variantId: v['variantId'],
      label: v['label'],
      attributes: isPlainRecord(v['attributes']) ? { ...v['attributes'] } : {},
      inStock: Boolean(v['inStock'] ?? true),
    };
    if (v['price'] !== undefined) entry['price'] = v['price'];
    out.push(entry);
  }
  return ok(out);
}

function validateAndPickSellSubset(raw: unknown, inboundMode: boolean): Result<Record<string, unknown>, AppError> {
  if (!isPlainRecord(raw)) {
    return portableErr('FEDERATION_PAYLOAD_INVALID', { field: 'sell', reason: 'sell_terms_required' });
  }
  if (inboundMode) {
    const kCheck = checkUnknownKeys(raw, ALLOWED_SELL_KEYS, 'sell');
    if (!kCheck.ok) return kCheck;
    if (typeof raw['negotiable'] !== 'boolean' || typeof raw['pickup'] !== 'boolean' || typeof raw['delivery'] !== 'boolean') {
      return portableErr('FEDERATION_PAYLOAD_INVALID', { field: 'sell', reason: 'sell_booleans_required' });
    }
  }
  const out: Record<string, unknown> = {};
  if (raw['askingPrice'] === undefined || !Array.isArray(raw['acceptedCurrencies']) || !Array.isArray(raw['paymentMethods'])) {
    return portableErr('FEDERATION_PAYLOAD_INVALID', { field: 'sell', reason: 'sell_fields_missing' });
  }
  out['askingPrice'] = raw['askingPrice'];
  out['acceptedCurrencies'] = [...(raw['acceptedCurrencies'] as unknown[])];
  out['paymentMethods'] = [...(raw['paymentMethods'] as unknown[])];
  if (raw['cryptoAssets'] !== undefined) out['cryptoAssets'] = raw['cryptoAssets'];
  out['negotiable'] = Boolean(raw['negotiable']);
  out['pickup'] = Boolean(raw['pickup']);
  out['delivery'] = Boolean(raw['delivery']);
  if (typeof raw['deliveryNote'] === 'string') out['deliveryNote'] = raw['deliveryNote'];
  else if (raw['deliveryNote'] !== undefined) {
    return portableErr('FEDERATION_PAYLOAD_INVALID', { field: 'sell.deliveryNote', reason: 'must_be_string' });
  }
  return ok(out);
}

function validateAndPickWantSubset(raw: unknown, inboundMode: boolean): Result<Record<string, unknown>, AppError> {
  if (!isPlainRecord(raw)) {
    return portableErr('FEDERATION_PAYLOAD_INVALID', { field: 'want', reason: 'want_spec_required' });
  }
  if (inboundMode) {
    if ('budgetVisible' in raw) {
      return portableErr('FEDERATION_PAYLOAD_INVALID', { field: 'want.budgetVisible', reason: 'budget_visible_forbidden_on_wire' });
    }
    const kCheck = checkUnknownKeys(raw, ALLOWED_WANT_KEYS, 'want');
    if (!kCheck.ok) return kCheck;
    if (typeof raw['quantityWanted'] !== 'number' || typeof raw['barterAcceptable'] !== 'boolean') {
      return portableErr('FEDERATION_PAYLOAD_INVALID', { field: 'want', reason: 'invalid_want_types' });
    }
  }
  const out: Record<string, unknown> = {};
  if (typeof raw['categoryId'] !== 'string' || !Array.isArray(raw['keywords']) || typeof raw['minCondition'] !== 'string') {
    return portableErr('FEDERATION_PAYLOAD_INVALID', { field: 'want', reason: 'want_fields_missing' });
  }
  out['categoryId'] = raw['categoryId'];
  out['keywords'] = [...(raw['keywords'] as unknown[])];
  out['minCondition'] = raw['minCondition'];
  out['quantityWanted'] = typeof raw['quantityWanted'] === 'number' ? raw['quantityWanted'] : 1;
  out['barterAcceptable'] = Boolean(raw['barterAcceptable']);
  if (typeof raw['barterNote'] === 'string') out['barterNote'] = raw['barterNote'];
  if (raw['maxDistanceBucket'] !== undefined) out['maxDistanceBucket'] = raw['maxDistanceBucket'];
  if (typeof raw['neededBy'] === 'string') {
    const needed = inboundMode ? assertCoarseTime(raw['neededBy']) : floorToPublicHour(raw['neededBy'], 'want.neededBy');
    if (!needed.ok) return inboundMode ? portableErr('FEDERATION_PAYLOAD_INVALID', { field: 'want.neededBy', reason: 'fine_grained_timestamp' }) : needed;
    out['neededBy'] = needed.value;
  }
  if (inboundMode) {
    if (raw['maxBudget'] !== undefined) out['maxBudget'] = raw['maxBudget'];
  } else if (raw['budgetVisible'] === true && raw['maxBudget'] !== undefined) {
    out['maxBudget'] = raw['maxBudget'];
  }
  return ok(out);
}

function validateAndPickGiveawaySubset(raw: unknown, inboundMode: boolean): Result<Record<string, unknown>, AppError> {
  if (!isPlainRecord(raw)) {
    return portableErr('FEDERATION_PAYLOAD_INVALID', { field: 'giveaway', reason: 'giveaway_terms_required' });
  }
  if (inboundMode) {
    const kCheck = checkUnknownKeys(raw, ALLOWED_GIVEAWAY_KEYS, 'giveaway');
    if (!kCheck.ok) return kCheck;
  }
  if (typeof raw['selectionMode'] !== 'string' || typeof raw['queueLimit'] !== 'number') {
    return portableErr('FEDERATION_PAYLOAD_INVALID', { field: 'giveaway', reason: 'giveaway_fields_missing' });
  }
  const out: Record<string, unknown> = {
    selectionMode: raw['selectionMode'],
    queueLimit: raw['queueLimit'],
  };
  if (typeof raw['closesAt'] === 'string') {
    const c = inboundMode ? assertCoarseTime(raw['closesAt']) : floorToPublicHour(raw['closesAt'], 'giveaway.closesAt');
    if (!c.ok) return inboundMode ? portableErr('FEDERATION_PAYLOAD_INVALID', { field: 'giveaway.closesAt', reason: 'fine_grained_timestamp' }) : c;
    out['closesAt'] = c.value;
  }
  return ok(out);
}

function isProfileFieldVisible(
  record: Record<string, unknown>,
  visField: string,
  payloadField: string,
): boolean {
  if (isPlainRecord(record['visibility'])) {
    const vis = record['visibility'][visField] ?? record['visibility'][payloadField];
    if (vis !== undefined) return vis === 'public';
    // F07.S02.M02: default private for region and public for others when visibility object is supplied
    if (visField === 'region') return false;
  }
  if (isPlainRecord(record['fieldClasses'])) {
    const cls = record['fieldClasses'][payloadField] ?? record['fieldClasses'][visField];
    if (cls !== undefined && cls !== 'P0') return false;
  }
  return true;
}

export function buildDraft(input: BuildDraftInput, options: BuildDraftOptions = {}): Result<BuiltDraft, AppError> {
  const finishErr = (error: AppError): Result<BuiltDraft, AppError> => {
    const outcome =
      error.code === 'FEDERATION_NOT_OPTED_IN'
        ? 'not_opted_in'
        : error.code === 'FEDERATION_EXPORT_FORBIDDEN_FIELD'
          ? 'forbidden_field'
          : 'invalid';
    recordDraftOutcome(options.metrics, options.logger, input.type, outcome, error.code);
    return err(error);
  };

  const match = VERSIONED_TYPE_RE.exec(input.type);
  if (!allowlistFor(input.type)) {
    if (match && KNOWN_PORTABLE_FAMILIES.has(match[1] ?? '')) {
      const r = unsupportedSchemaVersionErr<BuiltDraft>(input.type);
      return r.ok ? r : finishErr(r.error);
    }
    return finishErr(portableError('FEDERATION_PAYLOAD_INVALID', { reason: 'unknown_portable_type' }));
  }
  const type = input.type as PortableProjectionType;
  const spec = ALLOWLISTS[type];

  if (typeof input.author !== 'string' || input.author.length === 0) {
    return finishErr(appError('VALIDATION_FAILED', { fields: [{ path: 'author', code: 'required' }] }));
  }
  if (!isPlainRecord(input.record)) {
    return finishErr(appError('VALIDATION_FAILED', { fields: [{ path: 'record', code: 'must_be_object' }] }));
  }

  const record = input.record;

  // V02: Explicit per-record opt-in required before export
  if (record['federationOptIn'] === false || options.optedIn === false) {
    return finishErr(portableError('FEDERATION_NOT_OPTED_IN', { type }));
  }
  const hasOptIn =
    record['federationOptIn'] === true ||
    record['federate'] === true ||
    record['exportOptIn'] === true ||
    options.optedIn === true;
  if (!hasOptIn) {
    return finishErr(portableError('FEDERATION_NOT_OPTED_IN', { type }));
  }
  if (
    type === 'classrup.identity.profile/v1' &&
    (record['visibility'] === 'private' ||
      record['visibility'] === 'contacts' ||
      record['profileVisibility'] === 'private' ||
      record['profileVisibility'] === 'contacts')
  ) {
    return finishErr(portableError('FEDERATION_NOT_OPTED_IN', { type, reason: 'visibility_not_public' }));
  }

  // V03: Check caller-supplied fieldClasses and record.fieldClasses overrides (> P0 on exported fields forbidden)
  if (options.fieldClasses) {
    for (const [k, cls] of Object.entries(options.fieldClasses)) {
      if (cls !== 'P0' && k in record) {
        return finishErr(portableError('FEDERATION_EXPORT_FORBIDDEN_FIELD', { field: k, reason: 'classification_above_p0' }));
      }
    }
  }
  const allowSet = new Set(spec.allowedFields);
  if (isPlainRecord(record['fieldClasses'])) {
    for (const [k, cls] of Object.entries(record['fieldClasses'])) {
      if (cls !== 'P0' && k in record && allowSet.has(k) && !PROFILE_VISIBILITY_MANAGED_KEYS.has(k)) {
        return finishErr(portableError('FEDERATION_EXPORT_FORBIDDEN_FIELD', { field: k, reason: 'classification_above_p0' }));
      }
    }
  }

  // Scan record (skipping visibility/fieldClasses meta maps) & ext for coordinates, explicit PII, and undeclared fine timestamps
  const leakCheck = scanObjectForForbiddenLeaks(record, {
    allowDeclaredTimestamps: true,
    checkExtraFineTimestamps: true,
    errorCode: 'FEDERATION_EXPORT_FORBIDDEN_FIELD',
    skipKey: 'fieldClasses',
  });
  if (!leakCheck.ok) return finishErr(leakCheck.error);
  if (input.ext) {
    const extCheck = scanObjectForForbiddenLeaks(input.ext, {
      allowDeclaredTimestamps: false,
      checkExtraFineTimestamps: true,
      errorCode: 'FEDERATION_EXPORT_FORBIDDEN_FIELD',
    });
    if (!extCheck.ok) return finishErr(extCheck.error);
  }

  const flooredCreatedAt = floorToPublicHour(input.createdAt, 'createdAt');
  if (!flooredCreatedAt.ok) return finishErr(flooredCreatedAt.error);

  const cellPort = options.assertPublicCell ?? assertPublicCell;
  const imagePort = options.verifyImageClean ?? assertImageCleanForExport;

  const payload: Record<string, unknown> = {};
  let locationLevel: 'L2' | undefined;

  if (type === 'classrup.bazaar.listing/v1') {
    if (
      typeof record['listingId'] !== 'string' ||
      typeof record['title'] !== 'string' ||
      typeof record['description'] !== 'string' ||
      typeof record['categoryId'] !== 'string' ||
      typeof record['tenantId'] !== 'string' ||
      typeof record['locale'] !== 'string'
    ) {
      return finishErr(
        portableError('FEDERATION_PAYLOAD_INVALID', { type, reason: 'missing_required_listing_fields' }),
      );
    }
    const kind = record['kind'];
    if (kind !== 'sell' && kind !== 'want' && kind !== 'wanted' && kind !== 'giveaway') {
      return finishErr(
        portableError('FEDERATION_PAYLOAD_INVALID', { field: 'kind', reason: 'invalid_listing_kind' }),
      );
    }

    const rawCell =
      typeof record['regionCell'] === 'string'
        ? record['regionCell']
        : typeof record['geohash'] === 'string'
          ? record['geohash']
          : '';
    const snapped = snapToPublicCell(rawCell);
    const cellCheck = cellPort(snapped);
    if (!cellCheck.ok) return finishErr(cellCheck.error);
    if (cellCheck.value.length !== 4 && cellCheck.value.length !== 5) {
      return finishErr(
        portableError('FEDERATION_PAYLOAD_INVALID', { field: 'regionCell', reason: 'region_cell_required' }),
      );
    }
    locationLevel = 'L2';

    const mediaRes = collectMediaChecked(record['media'], imagePort, false);
    if (!mediaRes.ok) return finishErr(mediaRes.error);

    const pubAt = floorToPublicHour(String(record['publishedAt'] ?? input.createdAt), 'publishedAt');
    if (!pubAt.ok) return finishErr(pubAt.error);
    const expAt = floorToPublicHour(String(record['expiresAt'] ?? input.createdAt), 'expiresAt');
    if (!expAt.ok) return finishErr(expAt.error);

    const mbRes = validateAndPickMailboxHints(record['mailboxHints'], 'mailboxHints', 1, 3, false);
    if (!mbRes.ok) return finishErr(mbRes.error);

    payload['listingId'] = record['listingId'];
    payload['kind'] = kind;
    payload['title'] = record['title'];
    payload['description'] = record['description'];
    payload['categoryId'] = record['categoryId'];
    if (typeof record['condition'] === 'string') payload['condition'] = record['condition'];
    payload['media'] = mediaRes.value;
    payload['tags'] = Array.isArray(record['tags']) ? [...(record['tags'] as unknown[])] : [];
    payload['locale'] = record['locale'];
    payload['regionCell'] = cellCheck.value;
    if (typeof record['subtypeRef'] === 'string') payload['subtypeRef'] = record['subtypeRef'];
    payload['tenantId'] = record['tenantId'];
    payload['listingRevision'] = typeof record['listingRevision'] === 'number' ? record['listingRevision'] : 1;
    payload['publishedAt'] = pubAt.value;
    payload['expiresAt'] = expAt.value;
    payload['inStock'] = Boolean(record['inStock'] ?? true);
    payload['barterAcceptable'] = Boolean(record['barterAcceptable'] ?? false);
    payload['mailboxHints'] = mbRes.value;
    payload['federationOptIn'] = true;

    if (record['variants'] !== undefined) {
      const vRes = validateAndPickVariants(record['variants'], false);
      if (!vRes.ok) return finishErr(vRes.error);
      payload['variants'] = vRes.value;
    }

    if (kind === 'sell') {
      const sellRes = validateAndPickSellSubset(record['sell'], false);
      if (!sellRes.ok) return finishErr(sellRes.error);
      payload['sell'] = sellRes.value;
    } else if (kind === 'want' || kind === 'wanted') {
      const wantRes = validateAndPickWantSubset(record['want'], false);
      if (!wantRes.ok) return finishErr(wantRes.error);
      payload['want'] = wantRes.value;
    } else {
      const giveRes = validateAndPickGiveawaySubset(record['giveaway'], false);
      if (!giveRes.ok) return finishErr(giveRes.error);
      payload['giveaway'] = giveRes.value;
    }
  } else if (type === 'classrup.identity.profile/v1') {
    if (typeof record['did'] !== 'string' || typeof record['displayPseudonym'] !== 'string') {
      return finishErr(
        portableError('FEDERATION_PAYLOAD_INVALID', { type, reason: 'missing_required_profile_fields' }),
      );
    }
    payload['did'] = record['did'];
    payload['displayPseudonym'] = record['displayPseudonym'];

    if (typeof record['bio'] === 'string' && isProfileFieldVisible(record, 'bio', 'bio')) {
      payload['bio'] = record['bio'];
    }
    if (isPlainRecord(record['avatar']) && isProfileFieldVisible(record, 'avatar', 'avatar')) {
      const imgRes = imagePort(record['avatar'] as MediaCheckInput);
      if (!imgRes.ok) return finishErr(imgRes.error);
      payload['avatar'] = {
        ref: record['avatar']['ref'],
        mime: record['avatar']['mime'],
        widthPx: record['avatar']['widthPx'],
        heightPx: record['avatar']['heightPx'],
        bytes: record['avatar']['bytes'],
        sha256: record['avatar']['sha256'],
      };
    }
    if (Array.isArray(record['languages']) && isProfileFieldVisible(record, 'languages', 'languages')) {
      payload['languages'] = [...(record['languages'] as unknown[])];
    }
    const rawGeo =
      typeof record['regionCell'] === 'string'
        ? record['regionCell']
        : isPlainRecord(record['region']) && typeof record['region']['geohash'] === 'string'
          ? record['region']['geohash']
          : typeof record['geohash'] === 'string'
            ? record['geohash']
            : undefined;
    if (rawGeo !== undefined && isProfileFieldVisible(record, 'region', 'regionCell')) {
      const snapped = snapToPublicCell(rawGeo);
      const cellCheck = cellPort(snapped);
      if (!cellCheck.ok) return finishErr(cellCheck.error);
      payload['regionCell'] = cellCheck.value;
      if (cellCheck.value.length > 0) locationLevel = 'L2';
    }
    if (Array.isArray(record['mailboxes']) && isProfileFieldVisible(record, 'mailboxes', 'mailboxes')) {
      const mbRes = validateAndPickMailboxHints(record['mailboxes'], 'mailboxes', 0, 5, false);
      if (!mbRes.ok) return finishErr(mbRes.error);
      payload['mailboxes'] = mbRes.value;
    } else if (Array.isArray(record['mailboxHints']) && isProfileFieldVisible(record, 'mailboxes', 'mailboxHints')) {
      const mbRes = validateAndPickMailboxHints(record['mailboxHints'], 'mailboxHints', 0, 5, false);
      if (!mbRes.ok) return finishErr(mbRes.error);
      payload['mailboxHints'] = mbRes.value;
    }
    if (typeof record['publishedAt'] === 'string') {
      const pubAt = floorToPublicHour(record['publishedAt'], 'publishedAt');
      if (!pubAt.ok) return finishErr(pubAt.error);
      payload['publishedAt'] = pubAt.value;
    }
  } else if (type === 'classrup.services.offering/v1') {
    if (
      typeof record['offeringId'] !== 'string' ||
      typeof record['providerId'] !== 'string' ||
      typeof record['listingId'] !== 'string' ||
      typeof record['serviceAreaCell'] !== 'string' ||
      typeof record['providerTimeZone'] !== 'string'
    ) {
      return finishErr(
        portableError('FEDERATION_PAYLOAD_INVALID', { type, reason: 'missing_required_service_fields' }),
      );
    }
    const snapped = snapToPublicCell(record['serviceAreaCell']);
    const cellCheck = cellPort(snapped);
    if (!cellCheck.ok) return finishErr(cellCheck.error);
    if (cellCheck.value.length !== 5) {
      return finishErr(
        portableError('FEDERATION_PAYLOAD_INVALID', { field: 'serviceAreaCell', reason: 'service_area_cell_must_be_5' }),
      );
    }
    locationLevel = 'L2';

    const pubAt = floorToPublicHour(String(record['publishedAt'] ?? input.createdAt), 'publishedAt');
    if (!pubAt.ok) return finishErr(pubAt.error);

    const rawCreds = Array.isArray(record['credentials']) ? record['credentials'] : [];
    const cleanCreds = rawCreds.map((c) => {
      if (!isPlainRecord(c)) return {};
      const item: Record<string, unknown> = {
        label: c['label'],
        issuer: c['issuer'],
        attestation: c['attestation'],
      };
      if (c['year'] !== undefined) item['year'] = c['year'];
      return item;
    });

    payload['offeringId'] = record['offeringId'];
    payload['providerId'] = record['providerId'];
    payload['listingId'] = record['listingId'];
    payload['skillCodes'] = Array.isArray(record['skillCodes']) ? [...(record['skillCodes'] as unknown[])] : [];
    payload['rateType'] = record['rateType'];
    payload['rate'] = record['rate'];
    payload['minBillableMinutes'] = record['minBillableMinutes'];
    payload['serviceAreaCell'] = cellCheck.value;
    payload['providerTimeZone'] = record['providerTimeZone'];
    payload['remoteCapable'] = Boolean(record['remoteCapable']);
    payload['credentials'] = cleanCreds;
    payload['seq'] = typeof record['seq'] === 'number' ? record['seq'] : 1;
    payload['prev'] = record['prev'] ?? null;
    payload['publishedAt'] = pubAt.value;
  } else if (type === 'classrup.rentals.offering/v1') {
    if (
      typeof record['offeringId'] !== 'string' ||
      typeof record['ownerId'] !== 'string' ||
      typeof record['listingId'] !== 'string' ||
      typeof record['pickupAreaCell'] !== 'string'
    ) {
      return finishErr(
        portableError('FEDERATION_PAYLOAD_INVALID', { type, reason: 'missing_required_rental_fields' }),
      );
    }
    const snapped = snapToPublicCell(record['pickupAreaCell']);
    const cellCheck = cellPort(snapped);
    if (!cellCheck.ok) return finishErr(cellCheck.error);
    if (cellCheck.value.length !== 4 && cellCheck.value.length !== 5) {
      return finishErr(
        portableError('FEDERATION_PAYLOAD_INVALID', { field: 'pickupAreaCell', reason: 'pickup_area_cell_4_or_5' }),
      );
    }
    locationLevel = 'L2';

    const rawChecklist = Array.isArray(record['checklistTemplate']) ? record['checklistTemplate'] : [];
    const labelsOnly = rawChecklist.map((item) => {
      if (typeof item === 'string') return item;
      if (isPlainRecord(item) && typeof item['label'] === 'string') return item['label'];
      return '';
    });

    const cancelRes = validateAndPickCancellationPolicy(record['cancellationPolicy']);
    if (!cancelRes.ok) return finishErr(cancelRes.error);

    payload['offeringId'] = record['offeringId'];
    payload['ownerId'] = record['ownerId'];
    payload['listingId'] = record['listingId'];
    payload['rates'] = record['rates'];
    payload['quantity'] = record['quantity'];
    payload['durations'] = record['durations'];
    payload['buffers'] = record['buffers'];
    payload['leadTimeMinutes'] = record['leadTimeMinutes'];
    payload['horizonDays'] = record['horizonDays'];
    payload['timeZone'] = record['timeZone'];
    payload['blackoutDates'] = record['blackoutDates'] ?? [];
    payload['lateFee'] = record['lateFee'];
    payload['cancellationPolicy'] = cancelRes.value;
    payload['declaredValue'] = record['declaredValue'];
    payload['checklistTemplate'] = labelsOnly;
    payload['pickupAreaCell'] = cellCheck.value;
    payload['revision'] = typeof record['revision'] === 'number' ? record['revision'] : 1;
  } else if (type === 'classrup.rentals.busy_blocks/v1') {
    if (
      typeof record['offeringId'] !== 'string' ||
      typeof record['fromUtc'] !== 'string' ||
      typeof record['toUtc'] !== 'string' ||
      !Array.isArray(record['intervals'])
    ) {
      return finishErr(
        portableError('FEDERATION_PAYLOAD_INVALID', { type, reason: 'missing_required_busy_block_fields' }),
      );
    }
    const fromFloor = floorToPublicHour(record['fromUtc'], 'fromUtc');
    if (!fromFloor.ok) return finishErr(fromFloor.error);
    const toFloor = floorToPublicHour(record['toUtc'], 'toUtc');
    if (!toFloor.ok) return finishErr(toFloor.error);
    const spanMs = Date.parse(toFloor.value) - Date.parse(fromFloor.value);
    if (spanMs < 0 || spanMs > 365 * 86_400_000) {
      return finishErr(
        portableError('FEDERATION_PAYLOAD_INVALID', { field: 'toUtc', reason: 'window_exceeds_365_days' }),
      );
    }
    if (record['intervals'].length > 500) {
      return finishErr(
        portableError('FEDERATION_PAYLOAD_INVALID', { field: 'intervals', reason: 'too_many_intervals' }),
      );
    }
    const cleanIntervals: Array<{ start: string; end: string; unitsBusy: number }> = [];
    for (const iv of record['intervals']) {
      if (!isPlainRecord(iv) || typeof iv['start'] !== 'string' || typeof iv['end'] !== 'string') {
        return finishErr(
          portableError('FEDERATION_PAYLOAD_INVALID', { field: 'intervals', reason: 'invalid_interval' }),
        );
      }
      const s = floorToPublicHour(iv['start'], 'intervals.start');
      if (!s.ok) return finishErr(s.error);
      const e = ceilToPublicHour(iv['end'], 'intervals.end');
      if (!e.ok) return finishErr(e.error);
      const units =
        typeof iv['unitsBusy'] === 'number' && Number.isInteger(iv['unitsBusy']) && iv['unitsBusy'] >= 1
          ? iv['unitsBusy']
          : 1;
      cleanIntervals.push({ start: s.value, end: e.value, unitsBusy: units });
    }
    payload['offeringId'] = record['offeringId'];
    payload['fromUtc'] = fromFloor.value;
    payload['toUtc'] = toFloor.value;
    payload['intervals'] = cleanIntervals;
  }

  // V12: Explicitly assertCoarseTime over createdAt & declared portable timestamps
  const coarseChecks: string[] = [flooredCreatedAt.value];
  if (typeof payload['publishedAt'] === 'string') coarseChecks.push(payload['publishedAt']);
  if (typeof payload['expiresAt'] === 'string') coarseChecks.push(payload['expiresAt']);
  if (typeof payload['fromUtc'] === 'string') coarseChecks.push(payload['fromUtc']);
  if (typeof payload['toUtc'] === 'string') coarseChecks.push(payload['toUtc']);
  for (const ts of coarseChecks) {
    const c = assertCoarseTime(ts);
    if (!c.ok) return finishErr(c.error);
  }

  const emittedKeys = new Set(Object.keys(payload));
  const droppedFields = Object.keys(record).filter((k) => !emittedKeys.has(k));

  const fieldClasses: Record<string, 'P0'> = {};
  for (const k of emittedKeys) {
    fieldClasses[k] = spec.fieldClasses[k] ?? 'P0';
  }

  const draft: PortableDraft = {
    v: 1,
    type,
    author: input.author,
    createdAt: flooredCreatedAt.value,
    payload,
    ext: {
      stream: 'pub',
      audience: 'public',
      ...(locationLevel !== undefined ? { locationLevel } : {}),
    },
  };

  const jsonRes = safeCanonicalJson(draft);
  if (!jsonRes.ok) return finishErr(jsonRes.error);
  const bytes = utf8ByteLength(jsonRes.value);
  if (bytes > MAX_PORTABLE_ENVELOPE_BYTES) {
    const pErr = payloadTooLargeErr<BuiltDraft>(MAX_PORTABLE_ENVELOPE_BYTES);
    return pErr.ok ? pErr : finishErr(pErr.error);
  }

  recordDraftOutcome(options.metrics, options.logger, type, 'ok');
  return ok({
    draft,
    ...(locationLevel !== undefined ? { locationLevel } : {}),
    fieldClasses: Object.freeze(fieldClasses),
    droppedFields: Object.freeze(droppedFields),
    bytes,
  });
}

export function previewDraft(input: BuildDraftInput, options?: BuildDraftOptions): Result<DraftPreview, AppError> {
  const res = buildDraft(input, options);
  if (!res.ok) return res;
  const { draft, locationLevel, fieldClasses, droppedFields, bytes } = res.value;
  return ok({
    type: draft.type,
    author: draft.author,
    createdAt: draft.createdAt,
    ...(locationLevel !== undefined ? { locationLevel } : {}),
    payload: draft.payload,
    fieldClasses,
    droppedFields,
    bytes,
  });
}

export interface InboundEnvelopeInput {
  readonly v: number;
  readonly type: string;
  readonly author: string;
  readonly createdAt: string;
  readonly seq: number;
  readonly prev: string | null;
  readonly cid?: string;
  readonly sig?: string;
  readonly stored?: boolean;
  readonly payload: unknown;
  readonly ext?: Readonly<Record<string, unknown>>;
}

const VALIDATED_INBOUND_BRAND = Symbol('classrup.federation.validatedInboundRecord');
const VALIDATED_INBOUND_SET = new WeakSet<ValidatedInboundRecord>();

export interface ValidatedInboundRecord {
  readonly [VALIDATED_INBOUND_BRAND]: true;
  readonly v: 1;
  readonly type: string;
  readonly author: string;
  readonly createdAt: string;
  readonly seq: number;
  readonly prev: string | null;
  readonly cid: string;
  readonly sig: string;
  readonly stored: boolean;
  readonly payload: Readonly<Record<string, unknown>>;
  readonly ext: Readonly<Record<string, unknown>>;
}

function makeValidatedInbound(fields: {
  readonly type: string;
  readonly author: string;
  readonly createdAt: string;
  readonly seq: number;
  readonly prev: string | null;
  readonly cid: string;
  readonly sig: string;
  readonly stored: boolean;
  readonly payload: Record<string, unknown>;
  readonly ext?: Readonly<Record<string, unknown>>;
}): ValidatedInboundRecord {
  const record = {
    v: 1 as const,
    type: fields.type,
    author: fields.author,
    createdAt: fields.createdAt,
    seq: fields.seq,
    prev: fields.prev,
    cid: fields.cid,
    sig: fields.sig,
    stored: fields.stored,
    payload: Object.freeze({ ...fields.payload }),
    ext: Object.freeze({ ...(fields.ext ?? {}) }),
  };
  Object.defineProperty(record, VALIDATED_INBOUND_BRAND, {
    value: true,
    enumerable: false,
    configurable: false,
    writable: false,
  });
  const branded = Object.freeze(record) as unknown as ValidatedInboundRecord;
  VALIDATED_INBOUND_SET.add(branded);
  return branded;
}

export interface ValidateInboundOptions {
  readonly assertPublicCell?: PublicCellPort;
  readonly assertCoarseTime?: CoarseTimePort;
  readonly metrics?: MetricsRegistry;
}

const CONTROL_SCHEMAS = new Set([
  'classrup.federation.tombstone/v1',
  'classrup.federation.relay_removal/v1',
  'classrup.federation.ack/v1',
  'classrup.federation.peer_offer/v1',
  'classrup.federation.peer_accept/v1',
  'classrup.federation.key_rotation/v1',
  'classrup.federation.relay_identity/v1',
  'classrup.federation.blocklist/v1',
  'classrup.federation.move/v1',
  'classrup.federation.move_cancel/v1',
]);

function validateControlPayload(type: string, p: Record<string, unknown>): Result<void, AppError> {
  if (type === 'classrup.federation.tombstone/v1') {
    const kCheck = checkUnknownKeys(p, new Set(['target', 'targetCid', 'targetRecordKey', 'reason']), type);
    if (!kCheck.ok) return kCheck;
    const target = p['target'] ?? p['targetCid'] ?? p['targetRecordKey'];
    if (typeof target !== 'string' || target.length === 0 || typeof p['reason'] !== 'string' || p['reason'].length === 0) {
      return portableErr('FEDERATION_PAYLOAD_INVALID', { type, reason: 'invalid_tombstone_payload' });
    }
    return ok(undefined);
  }
  if (type === 'classrup.federation.relay_removal/v1') {
    const kCheck = checkUnknownKeys(p, new Set(['target', 'relayId', 'reasonCode', 'statementOfReasons']), type);
    if (!kCheck.ok) return kCheck;
    if (
      typeof p['target'] !== 'string' ||
      !p['target'] ||
      typeof p['relayId'] !== 'string' ||
      !p['relayId'] ||
      typeof p['reasonCode'] !== 'string' ||
      !p['reasonCode']
    ) {
      return portableErr('FEDERATION_PAYLOAD_INVALID', { type, reason: 'invalid_relay_removal_payload' });
    }
    if (p['statementOfReasons'] !== undefined) {
      if (typeof p['statementOfReasons'] !== 'string' || codePointLength(p['statementOfReasons']) > 2000) {
        return portableErr('FEDERATION_PAYLOAD_INVALID', { type, reason: 'invalid_statement_of_reasons' });
      }
    }
    return ok(undefined);
  }
  if (type === 'classrup.federation.ack/v1') {
    const kCheck = checkUnknownKeys(p, new Set(['ackedCid', 'ackedType']), type);
    if (!kCheck.ok) return kCheck;
    if (typeof p['ackedCid'] !== 'string' || !p['ackedCid'] || typeof p['ackedType'] !== 'string' || !p['ackedType']) {
      return portableErr('FEDERATION_PAYLOAD_INVALID', { type, reason: 'invalid_ack_payload' });
    }
    return ok(undefined);
  }
  if (type === 'classrup.federation.peer_offer/v1') {
    const kCheck = checkUnknownKeys(p, new Set(['relayId', 'baseUrl', 'relayKey', 'direction', 'targetRelayId']), type);
    if (!kCheck.ok) return kCheck;
    for (const k of ['relayId', 'baseUrl', 'relayKey', 'direction', 'targetRelayId']) {
      if (typeof p[k] !== 'string' || !p[k]) {
        return portableErr('FEDERATION_PAYLOAD_INVALID', { type, field: k, reason: 'invalid_peer_offer_payload' });
      }
    }
    return ok(undefined);
  }
  if (type === 'classrup.federation.peer_accept/v1') {
    const kCheck = checkUnknownKeys(p, new Set(['offerCid', 'relayId', 'relayKey']), type);
    if (!kCheck.ok) return kCheck;
    for (const k of ['offerCid', 'relayId', 'relayKey']) {
      if (typeof p[k] !== 'string' || !p[k]) {
        return portableErr('FEDERATION_PAYLOAD_INVALID', { type, field: k, reason: 'invalid_peer_accept_payload' });
      }
    }
    return ok(undefined);
  }
  if (type === 'classrup.federation.key_rotation/v1') {
    const kCheck = checkUnknownKeys(p, new Set(['relayId', 'newKey', 'effectiveAt']), type);
    if (!kCheck.ok) return kCheck;
    for (const k of ['relayId', 'newKey', 'effectiveAt']) {
      if (typeof p[k] !== 'string' || !p[k]) {
        return portableErr('FEDERATION_PAYLOAD_INVALID', { type, field: k, reason: 'invalid_key_rotation_payload' });
      }
    }
    return ok(undefined);
  }
  if (type === 'classrup.federation.relay_identity/v1') {
    const kCheck = checkUnknownKeys(p, new Set(['relayId', 'baseUrl', 'relayKey', 'hostingPolicy']), type);
    if (!kCheck.ok) return kCheck;
    for (const k of ['relayId', 'baseUrl', 'relayKey']) {
      if (typeof p[k] !== 'string' || !p[k]) {
        return portableErr('FEDERATION_PAYLOAD_INVALID', { type, field: k, reason: 'invalid_relay_identity_payload' });
      }
    }
    if (p['hostingPolicy'] === undefined) {
      return portableErr('FEDERATION_PAYLOAD_INVALID', { type, field: 'hostingPolicy', reason: 'required' });
    }
    return ok(undefined);
  }
  if (type === 'classrup.federation.blocklist/v1') {
    const kCheck = checkUnknownKeys(p, new Set(['title', 'entries']), type);
    if (!kCheck.ok) return kCheck;
    if (typeof p['title'] !== 'string' || !p['title'] || !Array.isArray(p['entries']) || p['entries'].length > 10_000) {
      return portableErr('FEDERATION_PAYLOAD_INVALID', { type, reason: 'invalid_blocklist_payload' });
    }
    return ok(undefined);
  }
  if (type === 'classrup.federation.move/v1') {
    const kCheck = checkUnknownKeys(p, new Set(['subject', 'subjectDid', 'kind', 'fromRelay', 'toRelay', 'announcedAt']), type);
    if (!kCheck.ok) return kCheck;
    const sub = p['subject'] ?? p['subjectDid'];
    if (
      typeof sub !== 'string' ||
      !sub ||
      typeof p['kind'] !== 'string' ||
      !p['kind'] ||
      typeof p['fromRelay'] !== 'string' ||
      !p['fromRelay'] ||
      typeof p['toRelay'] !== 'string' ||
      !p['toRelay'] ||
      typeof p['announcedAt'] !== 'string' ||
      !p['announcedAt']
    ) {
      return portableErr('FEDERATION_PAYLOAD_INVALID', { type, reason: 'invalid_move_payload' });
    }
    return ok(undefined);
  }
  if (type === 'classrup.federation.move_cancel/v1') {
    const kCheck = checkUnknownKeys(p, new Set(['moveCid', 'subject', 'subjectDid']), type);
    if (!kCheck.ok) return kCheck;
    const sub = p['subject'] ?? p['subjectDid'];
    if (typeof p['moveCid'] !== 'string' || !p['moveCid'] || typeof sub !== 'string' || !sub) {
      return portableErr('FEDERATION_PAYLOAD_INVALID', { type, reason: 'invalid_move_cancel_payload' });
    }
    return ok(undefined);
  }
  return ok(undefined);
}

export function validateInbound(
  envelope: InboundEnvelopeInput,
  options: ValidateInboundOptions = {},
): Result<ValidatedInboundRecord, AppError> {
  const fail = (
    error: AppError,
    outcome: 'invalid' | 'too_large' | 'precision' = 'invalid',
  ): Result<ValidatedInboundRecord, AppError> => {
    recordInboundOutcome(options.metrics, outcome);
    return err(error);
  };

  if (!isPlainRecord(envelope)) {
    return fail(appError('VALIDATION_FAILED', { fields: [{ path: 'envelope', code: 'must_be_object' }] }));
  }

  // V07: Check inbound payload size (65536 bytes max) safely first without throwing on non-JSON
  const payloadJsonRes = safeCanonicalJson(envelope.payload);
  if (!payloadJsonRes.ok) return fail(payloadJsonRes.error);
  const payloadBytes = utf8ByteLength(payloadJsonRes.value);
  if (payloadBytes > MAX_PORTABLE_ENVELOPE_BYTES) {
    return fail(appError('PAYLOAD_TOO_LARGE', { params: { maxBytes: MAX_PORTABLE_ENVELOPE_BYTES } }), 'too_large');
  }
  const envJsonRes = safeCanonicalJson(envelope);
  if (!envJsonRes.ok) return fail(envJsonRes.error);

  if (envelope.v !== 1) {
    return fail(appError('UNSUPPORTED_SCHEMA_VERSION', { params: { target: `v${String(envelope.v)}` } }));
  }

  // V08: Check unsupported schema versions of known portable types
  const vMatch = VERSIONED_TYPE_RE.exec(envelope.type);
  if (!allowlistFor(envelope.type) && vMatch && KNOWN_PORTABLE_FAMILIES.has(vMatch[1] ?? '')) {
    return fail(appError('UNSUPPORTED_SCHEMA_VERSION', { params: { target: envelope.type } }));
  }

  // V01: Check registry separately from V08
  const regEntry = entryFor(envelope.type, { followAlias: true });
  if (!regEntry) {
    return fail(
      portableError('FEDERATION_SIGNER_ROLE_INVALID', { type: envelope.type, reason: 'unregistered_statement_type' }),
    );
  }

  if (typeof envelope.author !== 'string' || envelope.author.length === 0) {
    return fail(
      portableError('FEDERATION_PAYLOAD_INVALID', { field: 'author', reason: 'required' }),
    );
  }

  if (!isPlainRecord(envelope.payload)) {
    return fail(
      portableError('FEDERATION_PAYLOAD_INVALID', { field: 'payload', reason: 'must_be_object' }),
    );
  }

  const p = envelope.payload;

  // Dispatch path 1: Control schemas (V11)
  if (CONTROL_SCHEMAS.has(regEntry.type)) {
    const strCheck = checkStringBoundsRecursive(p);
    if (!strCheck.ok) return fail(strCheck.error);
    const ctrlRes = validateControlPayload(regEntry.type, p);
    if (!ctrlRes.ok) return fail(ctrlRes.error);

    const cid = typeof envelope.cid === 'string' ? envelope.cid : '';
    const sig = typeof envelope.sig === 'string' ? envelope.sig : '';
    const stored = envelope.stored !== false && cid.length > 0 && sig.length > 0;
    recordInboundOutcome(options.metrics, 'ok');
    return ok(
      makeValidatedInbound({
        type: envelope.type,
        author: envelope.author,
        createdAt: envelope.createdAt,
        seq: envelope.seq,
        prev: envelope.prev,
        cid,
        sig,
        stored,
        payload: p,
        ext: envelope.ext,
      }),
    );
  }

  // Dispatch path 2: Participant sealed statements (V11) — shape & 12288-byte ciphertext cap only
  if (regEntry.audience === 'participants') {
    if (payloadBytes > MAX_PARTICIPANTS_PAYLOAD_BYTES) {
      return fail(
        portableError('FEDERATION_PAYLOAD_INVALID', {
          field: 'payload',
          reason: 'participants_ciphertext_too_large',
          maxBytes: MAX_PARTICIPANTS_PAYLOAD_BYTES,
        }),
      );
    }
    const kCheck = checkUnknownKeys(p, new Set(['alg', 'ciphertext', 'recipientsKeyIds']), regEntry.type);
    if (!kCheck.ok) return fail(kCheck.error);
    if (
      typeof p['alg'] !== 'string' ||
      p['alg'].length === 0 ||
      typeof p['ciphertext'] !== 'string' ||
      p['ciphertext'].length === 0 ||
      !Array.isArray(p['recipientsKeyIds']) ||
      p['recipientsKeyIds'].length === 0 ||
      !p['recipientsKeyIds'].every((id) => typeof id === 'string' && id.length > 0)
    ) {
      return fail(
        portableError('FEDERATION_PAYLOAD_INVALID', {
          field: 'payload',
          reason: 'invalid_participants_ciphertext_shape',
        }),
      );
    }
    const cid = typeof envelope.cid === 'string' ? envelope.cid : '';
    const sig = typeof envelope.sig === 'string' ? envelope.sig : '';
    const stored = envelope.stored !== false && cid.length > 0 && sig.length > 0;
    recordInboundOutcome(options.metrics, 'ok');
    return ok(
      makeValidatedInbound({
        type: envelope.type,
        author: envelope.author,
        createdAt: envelope.createdAt,
        seq: envelope.seq,
        prev: envelope.prev,
        cid,
        sig,
        stored,
        payload: p,
        ext: envelope.ext,
      }),
    );
  }

  // Dispatch path 3: Public portable projections (5 allowlist types, V06–V09)
  const portableSpec = allowlistFor(regEntry.type);
  if (!portableSpec) {
    // Non-portable registered public/relay/community statement: check V06 string cap
    const strCheck = checkStringBoundsRecursive(p);
    if (!strCheck.ok) return fail(strCheck.error);
    const cid = typeof envelope.cid === 'string' ? envelope.cid : '';
    const sig = typeof envelope.sig === 'string' ? envelope.sig : '';
    const stored = envelope.stored !== false && cid.length > 0 && sig.length > 0;
    recordInboundOutcome(options.metrics, 'ok');
    return ok(
      makeValidatedInbound({
        type: envelope.type,
        author: envelope.author,
        createdAt: envelope.createdAt,
        seq: envelope.seq,
        prev: envelope.prev,
        cid,
        sig,
        stored,
        payload: p,
        ext: envelope.ext,
      }),
    );
  }

  // V06: All inbound strings <= 10,000 code points & closed top-level keys
  const strCheck = checkStringBoundsRecursive(p);
  if (!strCheck.ok) return fail(strCheck.error);

  const allowedSet = new Set(portableSpec.allowedFields);
  for (const k of Object.keys(p)) {
    if (!allowedSet.has(k)) {
      return fail(
        portableError('FEDERATION_PAYLOAD_INVALID', { field: k, reason: 'field_not_allowlisted' }),
      );
    }
  }

  // V09: Coordinates anywhere in payload or ext reject with FEDERATION_PAYLOAD_INVALID
  const leakPayload = scanObjectForForbiddenLeaks(p, {
    allowDeclaredTimestamps: true,
    checkExtraFineTimestamps: false,
    errorCode: 'FEDERATION_PAYLOAD_INVALID',
  });
  if (!leakPayload.ok) return fail(leakPayload.error, 'precision');
  if (envelope.ext) {
    const leakExt = scanObjectForForbiddenLeaks(envelope.ext, {
      allowDeclaredTimestamps: false,
      checkExtraFineTimestamps: true,
      errorCode: 'FEDERATION_PAYLOAD_INVALID',
    });
    if (!leakExt.ok) return fail(leakExt.error, 'precision');
  }

  const timePort = options.assertCoarseTime ?? assertCoarseTime;
  const cellPort = options.assertPublicCell ?? assertPublicCell;

  const createdCheck = timePort(envelope.createdAt);
  if (!createdCheck.ok) {
    return fail(
      portableError('FEDERATION_PAYLOAD_INVALID', { field: 'createdAt', reason: 'fine_grained_timestamp' }),
    );
  }

  const type = portableSpec.type;

  if (type === 'classrup.bazaar.listing/v1') {
    if (
      typeof p['listingId'] !== 'string' ||
      !p['listingId'] ||
      typeof p['title'] !== 'string' ||
      !p['title'] ||
      typeof p['description'] !== 'string' ||
      typeof p['categoryId'] !== 'string' ||
      !p['categoryId'] ||
      typeof p['tenantId'] !== 'string' ||
      !p['tenantId'] ||
      typeof p['locale'] !== 'string' ||
      !p['locale'] ||
      typeof p['regionCell'] !== 'string' ||
      typeof p['listingRevision'] !== 'number' ||
      !Number.isInteger(p['listingRevision']) ||
      p['listingRevision'] < 1 ||
      typeof p['inStock'] !== 'boolean' ||
      typeof p['barterAcceptable'] !== 'boolean' ||
      typeof p['federationOptIn'] !== 'boolean' ||
      !Array.isArray(p['tags']) ||
      !p['tags'].every((t) => typeof t === 'string')
    ) {
      return fail(
        portableError('FEDERATION_PAYLOAD_INVALID', { type, reason: 'missing_or_invalid_listing_fields' }),
      );
    }

    const cellRes = cellPort(p['regionCell']);
    if (!cellRes.ok || (cellRes.value.length !== 4 && cellRes.value.length !== 5)) {
      return fail(
        portableError('FEDERATION_PAYLOAD_INVALID', { field: 'regionCell', reason: 'invalid_region_cell' }),
        'precision',
      );
    }

    const mediaRes = collectMediaChecked(p['media'], assertImageCleanForExport, true);
    if (!mediaRes.ok) return fail(mediaRes.error);

    const mbRes = validateAndPickMailboxHints(p['mailboxHints'], 'mailboxHints', 1, 3, true);
    if (!mbRes.ok) return fail(mbRes.error);

    if (p['variants'] !== undefined) {
      const vRes = validateAndPickVariants(p['variants'], true);
      if (!vRes.ok) return fail(vRes.error);
    }

    for (const tf of ['publishedAt', 'expiresAt'] as const) {
      if (typeof p[tf] !== 'string') {
        return fail(
          portableError('FEDERATION_PAYLOAD_INVALID', { field: tf, reason: 'required' }),
        );
      }
      const tc = timePort(p[tf]);
      if (!tc.ok) {
        return fail(
          portableError('FEDERATION_PAYLOAD_INVALID', { field: tf, reason: 'fine_grained_timestamp' }),
        );
      }
    }

    if (p['kind'] === 'want' || p['kind'] === 'wanted') {
      const wRes = validateAndPickWantSubset(p['want'], true);
      if (!wRes.ok) return fail(wRes.error);
    } else if (p['kind'] === 'giveaway') {
      const gRes = validateAndPickGiveawaySubset(p['giveaway'], true);
      if (!gRes.ok) return fail(gRes.error);
    } else if (p['kind'] === 'sell') {
      const sRes = validateAndPickSellSubset(p['sell'], true);
      if (!sRes.ok) return fail(sRes.error);
    } else {
      return fail(
        portableError('FEDERATION_PAYLOAD_INVALID', { field: 'kind', reason: 'invalid_kind' }),
      );
    }
  } else if (type === 'classrup.identity.profile/v1') {
    if (typeof p['did'] !== 'string' || !p['did'] || typeof p['displayPseudonym'] !== 'string' || !p['displayPseudonym']) {
      return fail(
        portableError('FEDERATION_PAYLOAD_INVALID', { type, reason: 'missing_required_fields' }),
      );
    }
    if (p['bio'] !== undefined && typeof p['bio'] !== 'string') {
      return fail(
        portableError('FEDERATION_PAYLOAD_INVALID', { field: 'bio', reason: 'must_be_string' }),
      );
    }
    if (p['avatar'] !== undefined) {
      if (!isPlainRecord(p['avatar'])) {
        return fail(
          portableError('FEDERATION_PAYLOAD_INVALID', { field: 'avatar', reason: 'must_be_object' }),
        );
      }
      const kCheck = checkUnknownKeys(p['avatar'], ALLOWED_AVATAR_KEYS, 'avatar');
      if (!kCheck.ok) return fail(kCheck.error);
      if (typeof p['avatar']['ref'] !== 'string' || typeof p['avatar']['mime'] !== 'string') {
        return fail(
          portableError('FEDERATION_PAYLOAD_INVALID', { field: 'avatar', reason: 'invalid_avatar_fields' }),
        );
      }
    }
    if (p['languages'] !== undefined && (!Array.isArray(p['languages']) || !p['languages'].every((l) => typeof l === 'string'))) {
      return fail(
        portableError('FEDERATION_PAYLOAD_INVALID', { field: 'languages', reason: 'must_be_string_array' }),
      );
    }
    if (p['mailboxes'] !== undefined) {
      const mbRes = validateAndPickMailboxHints(p['mailboxes'], 'mailboxes', 0, 5, true);
      if (!mbRes.ok) return fail(mbRes.error);
    }
    if (p['mailboxHints'] !== undefined) {
      const mbRes = validateAndPickMailboxHints(p['mailboxHints'], 'mailboxHints', 0, 5, true);
      if (!mbRes.ok) return fail(mbRes.error);
    }
    if (typeof p['regionCell'] === 'string') {
      const cellRes = cellPort(p['regionCell']);
      if (!cellRes.ok) {
        return fail(
          portableError('FEDERATION_PAYLOAD_INVALID', { field: 'regionCell', reason: 'invalid_region_cell' }),
          'precision',
        );
      }
    }
    if (p['region'] !== undefined) {
      if (!isPlainRecord(p['region'])) {
        return fail(
          portableError('FEDERATION_PAYLOAD_INVALID', { field: 'region', reason: 'must_be_object' }),
        );
      }
      const kCheck = checkUnknownKeys(p['region'], new Set(['geohash']), 'region');
      if (!kCheck.ok) return fail(kCheck.error);
      if (typeof p['region']['geohash'] !== 'string') {
        return fail(
          portableError('FEDERATION_PAYLOAD_INVALID', { field: 'region.geohash', reason: 'must_be_string' }),
        );
      }
      const cellRes = cellPort(p['region']['geohash']);
      if (!cellRes.ok) {
        return fail(
          portableError('FEDERATION_PAYLOAD_INVALID', { field: 'region.geohash', reason: 'invalid_region_geohash' }),
          'precision',
        );
      }
    }
    if (typeof p['publishedAt'] === 'string') {
      const tc = timePort(p['publishedAt']);
      if (!tc.ok) {
        return fail(
          portableError('FEDERATION_PAYLOAD_INVALID', { field: 'publishedAt', reason: 'fine_grained_timestamp' }),
        );
      }
    }
  } else if (type === 'classrup.services.offering/v1') {
    if (
      typeof p['offeringId'] !== 'string' ||
      !p['offeringId'] ||
      typeof p['providerId'] !== 'string' ||
      !p['providerId'] ||
      typeof p['listingId'] !== 'string' ||
      !p['listingId'] ||
      !Array.isArray(p['skillCodes']) ||
      !p['skillCodes'].every((s) => typeof s === 'string') ||
      typeof p['rateType'] !== 'string' ||
      p['rate'] === undefined ||
      typeof p['minBillableMinutes'] !== 'number' ||
      typeof p['serviceAreaCell'] !== 'string' ||
      typeof p['providerTimeZone'] !== 'string' ||
      typeof p['remoteCapable'] !== 'boolean' ||
      !Array.isArray(p['credentials']) ||
      typeof p['seq'] !== 'number' ||
      !Number.isInteger(p['seq']) ||
      p['seq'] < 1 ||
      (p['prev'] !== null && typeof p['prev'] !== 'string') ||
      typeof p['publishedAt'] !== 'string'
    ) {
      return fail(
        portableError('FEDERATION_PAYLOAD_INVALID', { type, reason: 'missing_or_invalid_service_fields' }),
      );
    }
    const cellRes = cellPort(p['serviceAreaCell']);
    if (!cellRes.ok || cellRes.value.length !== 5) {
      return fail(
        portableError('FEDERATION_PAYLOAD_INVALID', { field: 'serviceAreaCell', reason: 'must_be_length_5' }),
        'precision',
      );
    }
    const tc = timePort(p['publishedAt']);
    if (!tc.ok) {
      return fail(
        portableError('FEDERATION_PAYLOAD_INVALID', { field: 'publishedAt', reason: 'fine_grained_timestamp' }),
      );
    }
    for (let i = 0; i < p['credentials'].length; i += 1) {
      const c = p['credentials'][i];
      if (!isPlainRecord(c) || typeof c['label'] !== 'string' || typeof c['issuer'] !== 'string' || typeof c['attestation'] !== 'string') {
        return fail(
          portableError('FEDERATION_PAYLOAD_INVALID', { field: 'credentials', index: i, reason: 'invalid_credential' }),
        );
      }
      const kCheck = checkUnknownKeys(c, ALLOWED_CREDENTIAL_KEYS, `credentials[${i}]`);
      if (!kCheck.ok) return fail(kCheck.error);
    }
  } else if (type === 'classrup.rentals.offering/v1') {
    if (
      typeof p['offeringId'] !== 'string' ||
      !p['offeringId'] ||
      typeof p['ownerId'] !== 'string' ||
      !p['ownerId'] ||
      typeof p['listingId'] !== 'string' ||
      !p['listingId'] ||
      p['rates'] === undefined ||
      typeof p['quantity'] !== 'number' ||
      !Array.isArray(p['durations']) ||
      p['buffers'] === undefined ||
      typeof p['leadTimeMinutes'] !== 'number' ||
      typeof p['horizonDays'] !== 'number' ||
      typeof p['timeZone'] !== 'string' ||
      !Array.isArray(p['blackoutDates']) ||
      p['lateFee'] === undefined ||
      p['cancellationPolicy'] === undefined ||
      p['declaredValue'] === undefined ||
      !Array.isArray(p['checklistTemplate']) ||
      !p['checklistTemplate'].every((x) => typeof x === 'string') ||
      typeof p['pickupAreaCell'] !== 'string' ||
      typeof p['revision'] !== 'number' ||
      !Number.isInteger(p['revision']) ||
      p['revision'] < 1
    ) {
      return fail(
        portableError('FEDERATION_PAYLOAD_INVALID', { type, reason: 'missing_or_invalid_rental_fields' }),
      );
    }
    const cellRes = cellPort(p['pickupAreaCell']);
    if (!cellRes.ok || (cellRes.value.length !== 4 && cellRes.value.length !== 5)) {
      return fail(
        portableError('FEDERATION_PAYLOAD_INVALID', { field: 'pickupAreaCell', reason: 'must_be_4_or_5' }),
        'precision',
      );
    }
    const cancelRes = validateAndPickCancellationPolicy(p['cancellationPolicy']);
    if (!cancelRes.ok) return fail(cancelRes.error);
  } else if (type === 'classrup.rentals.busy_blocks/v1') {
    if (typeof p['offeringId'] !== 'string' || !p['offeringId'] || typeof p['fromUtc'] !== 'string' || typeof p['toUtc'] !== 'string') {
      return fail(
        portableError('FEDERATION_PAYLOAD_INVALID', { type, reason: 'missing_required_fields' }),
      );
    }
    const fRes = timePort(p['fromUtc']);
    if (!fRes.ok) {
      return fail(
        portableError('FEDERATION_PAYLOAD_INVALID', { field: 'fromUtc', reason: 'fine_grained_timestamp' }),
      );
    }
    const tRes = timePort(p['toUtc']);
    if (!tRes.ok) {
      return fail(
        portableError('FEDERATION_PAYLOAD_INVALID', { field: 'toUtc', reason: 'fine_grained_timestamp' }),
      );
    }
    const spanMs = Date.parse(tRes.value) - Date.parse(fRes.value);
    if (spanMs < 0 || spanMs > 365 * 86_400_000) {
      return fail(
        portableError('FEDERATION_PAYLOAD_INVALID', { field: 'toUtc', reason: 'window_exceeds_365_days' }),
      );
    }
    if (!Array.isArray(p['intervals']) || p['intervals'].length > 500) {
      return fail(
        portableError('FEDERATION_PAYLOAD_INVALID', { field: 'intervals', reason: 'invalid_intervals' }),
      );
    }
    for (let i = 0; i < p['intervals'].length; i += 1) {
      const iv = p['intervals'][i];
      if (!isPlainRecord(iv) || typeof iv['start'] !== 'string' || typeof iv['end'] !== 'string' || typeof iv['unitsBusy'] !== 'number') {
        return fail(
          portableError('FEDERATION_PAYLOAD_INVALID', { field: 'intervals', index: i, reason: 'invalid_interval_entry' }),
        );
      }
      const kCheck = checkUnknownKeys(iv, new Set(['start', 'end', 'unitsBusy']), `intervals[${i}]`);
      if (!kCheck.ok) return fail(kCheck.error);
      if (!Number.isInteger(iv['unitsBusy']) || iv['unitsBusy'] < 1) {
        return fail(
          portableError('FEDERATION_PAYLOAD_INVALID', { field: 'intervals', index: i, reason: 'invalid_units_busy' }),
        );
      }
      const sCheck = timePort(iv['start']);
      if (!sCheck.ok) {
        return fail(
          portableError('FEDERATION_PAYLOAD_INVALID', { field: 'intervals.start', reason: 'fine_grained_timestamp' }),
        );
      }
      const eCheck = timePort(iv['end']);
      if (!eCheck.ok) {
        return fail(
          portableError('FEDERATION_PAYLOAD_INVALID', { field: 'intervals.end', reason: 'fine_grained_timestamp' }),
        );
      }
    }
  }

  const cid = typeof envelope.cid === 'string' ? envelope.cid : '';
  const sig = typeof envelope.sig === 'string' ? envelope.sig : '';
  const stored = envelope.stored !== false && cid.length > 0 && sig.length > 0;
  recordInboundOutcome(options.metrics, 'ok');
  return ok(
    makeValidatedInbound({
      type,
      author: envelope.author,
      createdAt: envelope.createdAt,
      seq: envelope.seq,
      prev: envelope.prev,
      cid,
      sig,
      stored,
      payload: p,
      ext: envelope.ext,
    }),
  );
}

interface MirrorBase {
  readonly type: string;
  readonly remote: true;
  readonly readOnly: true;
  readonly author: string;
  readonly recordKey: string;
  readonly version: number;
  readonly cid: string;
  readonly seq: number;
  readonly fields: Readonly<Record<string, unknown>>;
  readonly payload: Readonly<Record<string, unknown>>;
}

export interface ListingMirrorView extends MirrorBase {
  readonly kind: 'listing';
  readonly listingId: string;
  readonly listingKind: string;
  readonly listingRevision: number;
  readonly publishedAt: string;
  readonly expiresAt: string;
  readonly inStock: boolean;
  readonly barterAcceptable: boolean;
  readonly regionCell: string;
  readonly variants: readonly Record<string, unknown>[];
  readonly acceptedCurrencies: readonly string[];
  readonly mailboxHints: readonly { readonly relayId: string; readonly mailboxId: string }[];
  readonly closesAt?: string;
}

export interface ProfileMirrorView extends MirrorBase {
  readonly kind: 'profile';
  readonly did: string;
  readonly displayPseudonym: string;
  readonly bio?: string;
  readonly regionCell?: string;
  readonly mailboxHints?: readonly { readonly relayId: string; readonly mailboxId: string }[];
}

export interface ServiceOfferingMirrorView extends MirrorBase {
  readonly kind: 'service_offering';
  readonly offeringId: string;
  readonly providerId: string;
  readonly serviceAreaCell: string;
  readonly publishedAt: string;
}

export interface RentalOfferingMirrorView extends MirrorBase {
  readonly kind: 'rental_offering';
  readonly offeringId: string;
  readonly ownerId: string;
  readonly pickupAreaCell: string;
}

export interface RentalBusyBlocksMirrorView extends MirrorBase {
  readonly kind: 'rental_busy_blocks';
  readonly offeringId: string;
  readonly fromUtc: string;
  readonly toUtc: string;
  readonly intervals: readonly { readonly start: string; readonly end: string; readonly unitsBusy: number }[];
}

export interface TombstoneMirrorView extends MirrorBase {
  readonly kind: 'tombstone';
  readonly targetCid: string;
  readonly reason: string;
}

export type MirrorView =
  | ListingMirrorView
  | ProfileMirrorView
  | ServiceOfferingMirrorView
  | RentalOfferingMirrorView
  | RentalBusyBlocksMirrorView
  | TombstoneMirrorView;

export function toMirrorView(validated: ValidatedInboundRecord): Result<MirrorView, AppError> {
  if (
    !validated ||
    typeof validated !== 'object' ||
    !VALIDATED_INBOUND_SET.has(validated) ||
    !(VALIDATED_INBOUND_BRAND in validated) ||
    validated.stored !== true ||
    validated.cid.length === 0 ||
    validated.sig.length === 0
  ) {
    return portableErr('FEDERATION_PAYLOAD_INVALID', { reason: 'envelope_not_stored' });
  }

  const p = validated.payload;

  if (validated.type === 'classrup.federation.tombstone/v1') {
    const targetCid = String(p['target'] ?? p['targetCid'] ?? p['targetRecordKey'] ?? '');
    return ok(
      Object.freeze({
        kind: 'tombstone',
        type: validated.type,
        remote: true as const,
        readOnly: true as const,
        author: validated.author,
        recordKey: `${validated.type}:${targetCid}`,
        version: validated.seq,
        cid: validated.cid,
        seq: validated.seq,
        targetCid,
        reason: String(p['reason'] ?? ''),
        fields: p,
        payload: p,
      }),
    );
  }

  if (validated.type === 'classrup.bazaar.listing/v1') {
    const listingId = String(p['listingId'] ?? '');
    const listingRevision = typeof p['listingRevision'] === 'number' ? p['listingRevision'] : 1;
    const sell = isPlainRecord(p['sell']) ? p['sell'] : undefined;
    const giveaway = isPlainRecord(p['giveaway']) ? p['giveaway'] : undefined;
    const acceptedCurrencies = Array.isArray(sell?.['acceptedCurrencies'])
      ? Object.freeze(sell['acceptedCurrencies'].map(String))
      : Object.freeze([]);
    const variants = Array.isArray(p['variants'])
      ? Object.freeze(p['variants'].map((v) => Object.freeze({ ...(v as Record<string, unknown>) })))
      : Object.freeze([]);
    const mailboxHints = Array.isArray(p['mailboxHints'])
      ? Object.freeze(
          p['mailboxHints'].map((h) =>
            Object.freeze({
              relayId: String((h as Record<string, unknown>)['relayId'] ?? ''),
              mailboxId: String((h as Record<string, unknown>)['mailboxId'] ?? ''),
            }),
          ),
        )
      : Object.freeze([]);
    const closesAt = typeof giveaway?.['closesAt'] === 'string' ? giveaway['closesAt'] : undefined;

    return ok(
      Object.freeze({
        kind: 'listing',
        type: validated.type,
        remote: true as const,
        readOnly: true as const,
        author: validated.author,
        recordKey: `${validated.type}:${listingId}`,
        version: listingRevision,
        cid: validated.cid,
        seq: validated.seq,
        listingId,
        listingKind: String(p['kind'] ?? 'sell'),
        listingRevision,
        publishedAt: String(p['publishedAt'] ?? validated.createdAt),
        expiresAt: String(p['expiresAt'] ?? validated.createdAt),
        inStock: Boolean(p['inStock']),
        barterAcceptable: Boolean(p['barterAcceptable']),
        regionCell: String(p['regionCell'] ?? ''),
        variants,
        acceptedCurrencies,
        mailboxHints,
        ...(closesAt !== undefined ? { closesAt } : {}),
        fields: p,
        payload: p,
      }),
    );
  }

  if (validated.type === 'classrup.identity.profile/v1') {
    const did = String(p['did'] ?? validated.author);
    const regionCell =
      typeof p['regionCell'] === 'string'
        ? p['regionCell']
        : isPlainRecord(p['region']) && typeof p['region']['geohash'] === 'string'
          ? p['region']['geohash']
          : undefined;
    const rawHints = Array.isArray(p['mailboxes']) ? p['mailboxes'] : Array.isArray(p['mailboxHints']) ? p['mailboxHints'] : undefined;
    return ok(
      Object.freeze({
        kind: 'profile',
        type: validated.type,
        remote: true as const,
        readOnly: true as const,
        author: validated.author,
        recordKey: `${validated.type}:${did}`,
        version: validated.seq,
        cid: validated.cid,
        seq: validated.seq,
        did,
        displayPseudonym: String(p['displayPseudonym'] ?? ''),
        ...(typeof p['bio'] === 'string' ? { bio: p['bio'] } : {}),
        ...(regionCell !== undefined ? { regionCell } : {}),
        ...(rawHints
          ? {
              mailboxHints: Object.freeze(
                rawHints.map((h) =>
                  Object.freeze({
                    relayId: String((h as Record<string, unknown>)['relayId'] ?? ''),
                    mailboxId: String((h as Record<string, unknown>)['mailboxId'] ?? ''),
                  }),
                ),
              ),
            }
          : {}),
        fields: p,
        payload: p,
      }),
    );
  }

  if (validated.type === 'classrup.services.offering/v1') {
    const offeringId = String(p['offeringId'] ?? '');
    const seqNum = typeof p['seq'] === 'number' ? p['seq'] : validated.seq;
    return ok(
      Object.freeze({
        kind: 'service_offering',
        type: validated.type,
        remote: true as const,
        readOnly: true as const,
        author: validated.author,
        recordKey: `${validated.type}:${offeringId}`,
        version: seqNum,
        cid: validated.cid,
        seq: validated.seq,
        offeringId,
        providerId: String(p['providerId'] ?? validated.author),
        serviceAreaCell: String(p['serviceAreaCell'] ?? ''),
        publishedAt: String(p['publishedAt'] ?? validated.createdAt),
        fields: p,
        payload: p,
      }),
    );
  }

  if (validated.type === 'classrup.rentals.offering/v1') {
    const offeringId = String(p['offeringId'] ?? '');
    const rev = typeof p['revision'] === 'number' ? p['revision'] : validated.seq;
    return ok(
      Object.freeze({
        kind: 'rental_offering',
        type: validated.type,
        remote: true as const,
        readOnly: true as const,
        author: validated.author,
        recordKey: `${validated.type}:${offeringId}`,
        version: rev,
        cid: validated.cid,
        seq: validated.seq,
        offeringId,
        ownerId: String(p['ownerId'] ?? validated.author),
        pickupAreaCell: String(p['pickupAreaCell'] ?? ''),
        fields: p,
        payload: p,
      }),
    );
  }

  if (validated.type === 'classrup.rentals.busy_blocks/v1') {
    const offeringId = String(p['offeringId'] ?? '');
    return ok(
      Object.freeze({
        kind: 'rental_busy_blocks',
        type: validated.type,
        remote: true as const,
        readOnly: true as const,
        author: validated.author,
        recordKey: `${validated.type}:${offeringId}`,
        version: validated.seq,
        cid: validated.cid,
        seq: validated.seq,
        offeringId,
        fromUtc: String(p['fromUtc'] ?? ''),
        toUtc: String(p['toUtc'] ?? ''),
        intervals: Array.isArray(p['intervals'])
          ? Object.freeze(
              p['intervals'].map((iv) =>
                Object.freeze({
                  start: String((iv as Record<string, unknown>)['start'] ?? ''),
                  end: String((iv as Record<string, unknown>)['end'] ?? ''),
                  unitsBusy: Number((iv as Record<string, unknown>)['unitsBusy'] ?? 1),
                }),
              ),
            )
          : Object.freeze([]),
        fields: p,
        payload: p,
      }),
    );
  }

  return portableErr('FEDERATION_PAYLOAD_INVALID', { type: validated.type, reason: 'not_a_mirrorable_type' });
}
