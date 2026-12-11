import { appError, canonicalJson, codePointLength, err, ok, type AppError, type Result } from '@classrup/kernel';
import {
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
import { payloadTooLargeErr, portableErr, unsupportedSchemaVersionErr } from './errors.ts';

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
  'classrup.federation.tombstone',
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

const ISO_DATETIME_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:\d{2})$/;
const VERSIONED_TYPE_RE = /^(.+)\/v(\d+)$/;

function utf8ByteLength(str: string): number {
  return new TextEncoder().encode(str).byteLength;
}

function isPlainRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

function classifyTypeSupport(type: string): 'ok_portable' | 'ok_tombstone' | 'unsupported_version' | 'unknown' {
  if (type === 'classrup.federation.tombstone/v1') return 'ok_tombstone';
  if (allowlistFor(type)) return 'ok_portable';
  const match = VERSIONED_TYPE_RE.exec(type);
  if (match && KNOWN_PORTABLE_FAMILIES.has(match[1] ?? '')) {
    return 'unsupported_version';
  }
  return 'unknown';
}

function scanObjectForForbiddenLeaks(
  value: unknown,
  options: { readonly allowDeclaredTimestamps: boolean; readonly checkExtraFineTimestamps: boolean },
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
    const lower = key.toLowerCase();
    if (FORBIDDEN_COORDINATE_KEYS.has(lower)) {
      return portableErr('FEDERATION_EXPORT_FORBIDDEN_FIELD', { field: key, reason: 'coordinate_forbidden' });
    }
    if (FORBIDDEN_PII_KEYS.has(lower)) {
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
        return portableErr('FEDERATION_EXPORT_FORBIDDEN_FIELD', { field: key, reason: 'fine_grained_timestamp' });
      }
    }
    if (val !== null && typeof val === 'object' && !(val instanceof Uint8Array)) {
      const sub = scanObjectForForbiddenLeaks(val, options, depth + 1, seen);
      if (!sub.ok) return sub;
    }
  }
  return ok(undefined);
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

function collectMediaChecked(
  rawMedia: unknown,
  imageCheck: ImageCleanPort,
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
    const imgRes = imageCheck(item as MediaCheckInput);
    if (!imgRes.ok) return imgRes;

    const alt = typeof item['alt'] === 'string' && item['alt'].trim().length > 0 ? item['alt'] : undefined;
    const decorative = item['decorative'] === true ? true : undefined;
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

function validateAndPickSellSubset(raw: unknown): Result<Record<string, unknown>, AppError> {
  if (!isPlainRecord(raw)) {
    return portableErr('FEDERATION_PAYLOAD_INVALID', { field: 'sell', reason: 'sell_terms_required' });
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
  return ok(out);
}

function validateAndPickWantSubset(raw: unknown, inboundMode: boolean): Result<Record<string, unknown>, AppError> {
  if (!isPlainRecord(raw)) {
    return portableErr('FEDERATION_PAYLOAD_INVALID', { field: 'want', reason: 'want_spec_required' });
  }
  if (inboundMode && 'budgetVisible' in raw) {
    return portableErr('FEDERATION_PAYLOAD_INVALID', { field: 'want', reason: 'budget_visible_forbidden_on_wire' });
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
    if (!needed.ok) return needed;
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
  if (typeof raw['selectionMode'] !== 'string' || typeof raw['queueLimit'] !== 'number') {
    return portableErr('FEDERATION_PAYLOAD_INVALID', { field: 'giveaway', reason: 'giveaway_fields_missing' });
  }
  const out: Record<string, unknown> = {
    selectionMode: raw['selectionMode'],
    queueLimit: raw['queueLimit'],
  };
  if (typeof raw['closesAt'] === 'string') {
    const c = inboundMode ? assertCoarseTime(raw['closesAt']) : floorToPublicHour(raw['closesAt'], 'giveaway.closesAt');
    if (!c.ok) return c;
    out['closesAt'] = c.value;
  }
  return ok(out);
}

export function buildDraft(input: BuildDraftInput, options: BuildDraftOptions = {}): Result<BuiltDraft, AppError> {
  const support = classifyTypeSupport(input.type);
  if (support === 'unsupported_version') {
    return unsupportedSchemaVersionErr(input.type);
  }
  if (support !== 'ok_portable') {
    return portableErr('FEDERATION_PAYLOAD_INVALID', { reason: 'unknown_portable_type' });
  }
  const type = input.type as PortableProjectionType;
  const spec = ALLOWLISTS[type];

  if (typeof input.author !== 'string' || input.author.length === 0) {
    return err(appError('VALIDATION_FAILED', { fields: [{ path: 'author', code: 'required' }] }));
  }
  if (!isPlainRecord(input.record)) {
    return portableErr('FEDERATION_PAYLOAD_INVALID', { reason: 'record_object_required' });
  }

  const record = input.record;

  // V02: Explicit per-record opt-in required before export
  if (record['federationOptIn'] === false || options.optedIn === false) {
    return portableErr('FEDERATION_NOT_OPTED_IN', { type });
  }
  const hasOptIn = record['federationOptIn'] === true || record['exportOptIn'] === true || options.optedIn === true;
  if (!hasOptIn) {
    return portableErr('FEDERATION_NOT_OPTED_IN', { type });
  }
  if (
    type === 'classrup.identity.profile/v1' &&
    (record['visibility'] === 'private' ||
      record['visibility'] === 'contacts' ||
      record['profileVisibility'] === 'private' ||
      record['profileVisibility'] === 'contacts')
  ) {
    return portableErr('FEDERATION_NOT_OPTED_IN', { type, reason: 'visibility_not_public' });
  }

  // Check caller-supplied field classification overrides (> P0 forbidden on public portable projections)
  if (options.fieldClasses) {
    for (const [k, cls] of Object.entries(options.fieldClasses)) {
      if (cls !== 'P0' && k in record) {
        return portableErr('FEDERATION_EXPORT_FORBIDDEN_FIELD', { field: k, reason: 'classification_above_p0' });
      }
    }
  }

  // Scan record & ext for coordinates, explicit PII, and undeclared fine timestamps
  const leakCheck = scanObjectForForbiddenLeaks(record, {
    allowDeclaredTimestamps: true,
    checkExtraFineTimestamps: true,
  });
  if (!leakCheck.ok) return leakCheck;
  if (input.ext) {
    const extCheck = scanObjectForForbiddenLeaks(input.ext, {
      allowDeclaredTimestamps: false,
      checkExtraFineTimestamps: true,
    });
    if (!extCheck.ok) return extCheck;
  }

  const flooredCreatedAt = floorToPublicHour(input.createdAt, 'createdAt');
  if (!flooredCreatedAt.ok) return flooredCreatedAt;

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
      return portableErr('FEDERATION_PAYLOAD_INVALID', { type, reason: 'missing_required_listing_fields' });
    }
    const kind = record['kind'];
    if (kind !== 'sell' && kind !== 'want' && kind !== 'wanted' && kind !== 'giveaway') {
      return portableErr('FEDERATION_PAYLOAD_INVALID', { field: 'kind', reason: 'invalid_listing_kind' });
    }

    const rawCell = typeof record['regionCell'] === 'string' ? record['regionCell'] : '';
    const snapped = snapToPublicCell(rawCell);
    const cellCheck = cellPort(snapped);
    if (!cellCheck.ok) return cellCheck;
    if (cellCheck.value.length !== 4 && cellCheck.value.length !== 5) {
      return portableErr('FEDERATION_PAYLOAD_INVALID', { field: 'regionCell', reason: 'region_cell_required' });
    }
    locationLevel = 'L2';

    const mediaRes = collectMediaChecked(record['media'], imagePort);
    if (!mediaRes.ok) return mediaRes;

    const pubAt = floorToPublicHour(String(record['publishedAt'] ?? input.createdAt), 'publishedAt');
    if (!pubAt.ok) return pubAt;
    const expAt = floorToPublicHour(String(record['expiresAt'] ?? input.createdAt), 'expiresAt');
    if (!expAt.ok) return expAt;

    if (!Array.isArray(record['mailboxHints']) || record['mailboxHints'].length === 0 || record['mailboxHints'].length > 3) {
      return portableErr('FEDERATION_PAYLOAD_INVALID', { field: 'mailboxHints', reason: 'mailbox_hints_1_to_3' });
    }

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
    payload['mailboxHints'] = (record['mailboxHints'] as Array<Record<string, unknown>>).map((h) => ({
      relayId: String(h['relayId'] ?? ''),
      mailboxId: String(h['mailboxId'] ?? ''),
    }));
    payload['federationOptIn'] = true;

    if (Array.isArray(record['variants'])) {
      payload['variants'] = (record['variants'] as Array<Record<string, unknown>>).map((v) => {
        const entry: Record<string, unknown> = {
          variantId: v['variantId'],
          label: v['label'],
          attributes: v['attributes'] ?? {},
          inStock: Boolean(v['inStock'] ?? true),
        };
        if (v['price'] !== undefined) entry['price'] = v['price'];
        return entry;
      });
    }

    if (kind === 'sell') {
      const sellRes = validateAndPickSellSubset(record['sell']);
      if (!sellRes.ok) return sellRes;
      payload['sell'] = sellRes.value;
    } else if (kind === 'want' || kind === 'wanted') {
      const wantRes = validateAndPickWantSubset(record['want'], false);
      if (!wantRes.ok) return wantRes;
      payload['want'] = wantRes.value;
    } else {
      const giveRes = validateAndPickGiveawaySubset(record['giveaway'], false);
      if (!giveRes.ok) return giveRes;
      payload['giveaway'] = giveRes.value;
    }
  } else if (type === 'classrup.identity.profile/v1') {
    if (typeof record['did'] !== 'string' || typeof record['displayPseudonym'] !== 'string') {
      return portableErr('FEDERATION_PAYLOAD_INVALID', { type, reason: 'missing_required_profile_fields' });
    }
    payload['did'] = record['did'];
    payload['displayPseudonym'] = record['displayPseudonym'];
    if (typeof record['bio'] === 'string') payload['bio'] = record['bio'];
    if (isPlainRecord(record['avatar'])) {
      const imgRes = imagePort(record['avatar'] as MediaCheckInput);
      if (!imgRes.ok) return imgRes;
      payload['avatar'] = {
        ref: record['avatar']['ref'],
        mime: record['avatar']['mime'],
        widthPx: record['avatar']['widthPx'],
        heightPx: record['avatar']['heightPx'],
        bytes: record['avatar']['bytes'],
        sha256: record['avatar']['sha256'],
      };
    }
    if (Array.isArray(record['languages'])) {
      payload['languages'] = [...(record['languages'] as unknown[])];
    }
    const rawGeo =
      typeof record['regionCell'] === 'string'
        ? record['regionCell']
        : isPlainRecord(record['region']) && typeof record['region']['geohash'] === 'string'
          ? record['region']['geohash']
          : undefined;
    if (rawGeo !== undefined) {
      const snapped = snapToPublicCell(rawGeo);
      const cellCheck = cellPort(snapped);
      if (!cellCheck.ok) return cellCheck;
      payload['regionCell'] = cellCheck.value;
      if (cellCheck.value.length > 0) locationLevel = 'L2';
    }
    if (Array.isArray(record['mailboxHints'])) {
      payload['mailboxHints'] = (record['mailboxHints'] as Array<Record<string, unknown>>).map((h) => ({
        relayId: String(h['relayId'] ?? ''),
        mailboxId: String(h['mailboxId'] ?? ''),
      }));
    }
    if (typeof record['publishedAt'] === 'string') {
      const pubAt = floorToPublicHour(record['publishedAt'], 'publishedAt');
      if (!pubAt.ok) return pubAt;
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
      return portableErr('FEDERATION_PAYLOAD_INVALID', { type, reason: 'missing_required_service_fields' });
    }
    const snapped = snapToPublicCell(record['serviceAreaCell']);
    const cellCheck = cellPort(snapped);
    if (!cellCheck.ok) return cellCheck;
    if (cellCheck.value.length !== 5) {
      return portableErr('FEDERATION_PAYLOAD_INVALID', { field: 'serviceAreaCell', reason: 'service_area_cell_must_be_5' });
    }
    locationLevel = 'L2';

    const pubAt = floorToPublicHour(String(record['publishedAt'] ?? input.createdAt), 'publishedAt');
    if (!pubAt.ok) return pubAt;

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
      return portableErr('FEDERATION_PAYLOAD_INVALID', { type, reason: 'missing_required_rental_fields' });
    }
    const snapped = snapToPublicCell(record['pickupAreaCell']);
    const cellCheck = cellPort(snapped);
    if (!cellCheck.ok) return cellCheck;
    if (cellCheck.value.length !== 4 && cellCheck.value.length !== 5) {
      return portableErr('FEDERATION_PAYLOAD_INVALID', { field: 'pickupAreaCell', reason: 'pickup_area_cell_4_or_5' });
    }
    locationLevel = 'L2';

    const rawChecklist = Array.isArray(record['checklistTemplate']) ? record['checklistTemplate'] : [];
    const labelsOnly = rawChecklist.map((item) => {
      if (typeof item === 'string') return item;
      if (isPlainRecord(item) && typeof item['label'] === 'string') return item['label'];
      return '';
    });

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
    payload['cancellationPolicy'] = record['cancellationPolicy'];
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
      return portableErr('FEDERATION_PAYLOAD_INVALID', { type, reason: 'missing_required_busy_block_fields' });
    }
    const fromFloor = floorToPublicHour(record['fromUtc'], 'fromUtc');
    if (!fromFloor.ok) return fromFloor;
    const toFloor = floorToPublicHour(record['toUtc'], 'toUtc');
    if (!toFloor.ok) return toFloor;
    const spanMs = Date.parse(toFloor.value) - Date.parse(fromFloor.value);
    if (spanMs < 0 || spanMs > 365 * 86_400_000) {
      return portableErr('FEDERATION_PAYLOAD_INVALID', { field: 'toUtc', reason: 'window_exceeds_365_days' });
    }
    if (record['intervals'].length > 500) {
      return portableErr('FEDERATION_PAYLOAD_INVALID', { field: 'intervals', reason: 'too_many_intervals' });
    }
    const cleanIntervals: Array<{ start: string; end: string; unitsBusy: number }> = [];
    for (const iv of record['intervals']) {
      if (!isPlainRecord(iv) || typeof iv['start'] !== 'string' || typeof iv['end'] !== 'string') {
        return portableErr('FEDERATION_PAYLOAD_INVALID', { field: 'intervals', reason: 'invalid_interval' });
      }
      const s = floorToPublicHour(iv['start'], 'intervals.start');
      if (!s.ok) return s;
      const e = ceilToPublicHour(iv['end'], 'intervals.end');
      if (!e.ok) return e;
      const units = typeof iv['unitsBusy'] === 'number' && Number.isInteger(iv['unitsBusy']) && iv['unitsBusy'] >= 1
        ? iv['unitsBusy']
        : 1;
      cleanIntervals.push({ start: s.value, end: e.value, unitsBusy: units });
    }
    payload['offeringId'] = record['offeringId'];
    payload['fromUtc'] = fromFloor.value;
    payload['toUtc'] = toFloor.value;
    payload['intervals'] = cleanIntervals;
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

  const bytes = utf8ByteLength(canonicalJson(draft));
  if (bytes > MAX_PORTABLE_ENVELOPE_BYTES) {
    return payloadTooLargeErr(MAX_PORTABLE_ENVELOPE_BYTES);
  }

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
  readonly payload: unknown;
  readonly ext?: Readonly<Record<string, unknown>>;
}

export interface ValidatedInboundRecord {
  readonly v: 1;
  readonly type: MirrorInputType;
  readonly author: string;
  readonly createdAt: string;
  readonly seq: number;
  readonly prev: string | null;
  readonly cid: string;
  readonly sig: string;
  readonly payload: Readonly<Record<string, unknown>>;
  readonly ext: Readonly<Record<string, unknown>>;
}

export interface ValidateInboundOptions {
  readonly assertPublicCell?: PublicCellPort;
  readonly assertCoarseTime?: CoarseTimePort;
}

export function validateInbound(
  envelope: InboundEnvelopeInput,
  options: ValidateInboundOptions = {},
): Result<ValidatedInboundRecord, AppError> {
  if (!isPlainRecord(envelope)) {
    return portableErr('FEDERATION_PAYLOAD_INVALID', { reason: 'envelope_not_object' });
  }
  const size = utf8ByteLength(canonicalJson(envelope));
  if (size > MAX_PORTABLE_ENVELOPE_BYTES) {
    return payloadTooLargeErr(MAX_PORTABLE_ENVELOPE_BYTES);
  }

  if (envelope.v !== 1) {
    return unsupportedSchemaVersionErr(`v${String(envelope.v)}`);
  }

  const support = classifyTypeSupport(envelope.type);
  if (support === 'unsupported_version') {
    return unsupportedSchemaVersionErr(envelope.type);
  }
  if (support === 'unknown') {
    return portableErr('FEDERATION_PAYLOAD_INVALID', { reason: 'unknown_type' });
  }

  if (typeof envelope.author !== 'string' || envelope.author.length === 0) {
    return portableErr('FEDERATION_PAYLOAD_INVALID', { field: 'author', reason: 'required' });
  }

  if (!isPlainRecord(envelope.payload)) {
    return portableErr('FEDERATION_PAYLOAD_INVALID', { field: 'payload', reason: 'must_be_object' });
  }

  // V04: Any coordinate or PII member anywhere in payload or ext refuses immediately
  const leakPayload = scanObjectForForbiddenLeaks(envelope.payload, {
    allowDeclaredTimestamps: true,
    checkExtraFineTimestamps: false,
  });
  if (!leakPayload.ok) return leakPayload;
  if (envelope.ext) {
    const leakExt = scanObjectForForbiddenLeaks(envelope.ext, {
      allowDeclaredTimestamps: false,
      checkExtraFineTimestamps: true,
    });
    if (!leakExt.ok) return leakExt;
  }

  const timePort = options.assertCoarseTime ?? assertCoarseTime;
  const cellPort = options.assertPublicCell ?? assertPublicCell;

  // V12: createdAt on public portable/tombstone envelopes must be UTC-hour coarse
  const createdCheck = timePort(envelope.createdAt);
  if (!createdCheck.ok) return createdCheck;

  const p = envelope.payload;

  if (support === 'ok_tombstone') {
    const allowed = new Set(['targetCid', 'reason']);
    for (const k of Object.keys(p)) {
      if (!allowed.has(k)) {
        return portableErr('FEDERATION_PAYLOAD_INVALID', { field: k, reason: 'unexpected_tombstone_field' });
      }
    }
    if (typeof p['targetCid'] !== 'string' || p['targetCid'].length === 0 || typeof p['reason'] !== 'string') {
      return portableErr('FEDERATION_PAYLOAD_INVALID', { reason: 'invalid_tombstone_payload' });
    }
    return ok(
      Object.freeze({
        v: 1,
        type: 'classrup.federation.tombstone/v1',
        author: envelope.author,
        createdAt: envelope.createdAt,
        seq: envelope.seq,
        prev: envelope.prev,
        cid: envelope.cid ?? '',
        sig: envelope.sig ?? '',
        payload: Object.freeze({ ...p }),
        ext: Object.freeze({ ...(envelope.ext ?? {}) }),
      }),
    );
  }

  const type = envelope.type as PortableProjectionType;
  const spec = ALLOWLISTS[type];
  const allowedSet = new Set(spec.allowedFields);
  for (const k of Object.keys(p)) {
    if (!allowedSet.has(k)) {
      return portableErr('FEDERATION_PAYLOAD_INVALID', { field: k, reason: 'field_not_allowlisted' });
    }
  }

  if (type === 'classrup.bazaar.listing/v1') {
    if (
      typeof p['listingId'] !== 'string' ||
      typeof p['title'] !== 'string' ||
      p['title'].length === 0 ||
      typeof p['description'] !== 'string' ||
      typeof p['regionCell'] !== 'string'
    ) {
      return portableErr('FEDERATION_PAYLOAD_INVALID', { type, reason: 'missing_required_fields' });
    }
    const cellRes = cellPort(p['regionCell']);
    if (!cellRes.ok) return cellRes;
    if (cellRes.value.length !== 4 && cellRes.value.length !== 5) {
      return portableErr('FEDERATION_PAYLOAD_INVALID', { field: 'regionCell', reason: 'invalid_region_cell' });
    }

    const mediaRes = collectMediaChecked(p['media'], assertImageCleanForExport);
    if (!mediaRes.ok) return mediaRes;

    for (const tf of ['publishedAt', 'expiresAt'] as const) {
      if (typeof p[tf] !== 'string') {
        return portableErr('FEDERATION_PAYLOAD_INVALID', { field: tf, reason: 'required' });
      }
      const tc = timePort(p[tf]);
      if (!tc.ok) return tc;
    }

    if (p['kind'] === 'want' || p['kind'] === 'wanted') {
      const wRes = validateAndPickWantSubset(p['want'], true);
      if (!wRes.ok) return wRes;
    } else if (p['kind'] === 'giveaway') {
      const gRes = validateAndPickGiveawaySubset(p['giveaway'], true);
      if (!gRes.ok) return gRes;
    } else if (p['kind'] === 'sell') {
      const sRes = validateAndPickSellSubset(p['sell']);
      if (!sRes.ok) return sRes;
    } else {
      return portableErr('FEDERATION_PAYLOAD_INVALID', { field: 'kind', reason: 'invalid_kind' });
    }
  } else if (type === 'classrup.identity.profile/v1') {
    if (typeof p['did'] !== 'string' || typeof p['displayPseudonym'] !== 'string') {
      return portableErr('FEDERATION_PAYLOAD_INVALID', { type, reason: 'missing_required_fields' });
    }
    if (typeof p['regionCell'] === 'string') {
      const cellRes = cellPort(p['regionCell']);
      if (!cellRes.ok) return cellRes;
    }
    if (isPlainRecord(p['region'])) {
      for (const rk of Object.keys(p['region'])) {
        if (rk !== 'geohash') {
          return portableErr('FEDERATION_PAYLOAD_INVALID', { field: `region.${rk}`, reason: 'unexpected_region_field' });
        }
      }
      if (typeof p['region']['geohash'] !== 'string') {
        return portableErr('FEDERATION_PAYLOAD_INVALID', { field: 'region.geohash', reason: 'must_be_string' });
      }
      const cellRes = cellPort(p['region']['geohash']);
      if (!cellRes.ok) return cellRes;
    }
    if (typeof p['publishedAt'] === 'string') {
      const tc = timePort(p['publishedAt']);
      if (!tc.ok) return tc;
    }
  } else if (type === 'classrup.services.offering/v1') {
    if (typeof p['offeringId'] !== 'string' || typeof p['serviceAreaCell'] !== 'string') {
      return portableErr('FEDERATION_PAYLOAD_INVALID', { type, reason: 'missing_required_fields' });
    }
    const cellRes = cellPort(p['serviceAreaCell']);
    if (!cellRes.ok) return cellRes;
    if (cellRes.value.length !== 5) {
      return portableErr('FEDERATION_PAYLOAD_INVALID', { field: 'serviceAreaCell', reason: 'must_be_length_5' });
    }
    if (typeof p['publishedAt'] === 'string') {
      const tc = timePort(p['publishedAt']);
      if (!tc.ok) return tc;
    }
    if (Array.isArray(p['credentials'])) {
      for (const c of p['credentials']) {
        if (isPlainRecord(c) && 'evidenceAttachmentId' in c) {
          return portableErr('FEDERATION_EXPORT_FORBIDDEN_FIELD', { field: 'credentials.evidenceAttachmentId' });
        }
      }
    }
  } else if (type === 'classrup.rentals.offering/v1') {
    if (typeof p['offeringId'] !== 'string' || typeof p['pickupAreaCell'] !== 'string') {
      return portableErr('FEDERATION_PAYLOAD_INVALID', { type, reason: 'missing_required_fields' });
    }
    const cellRes = cellPort(p['pickupAreaCell']);
    if (!cellRes.ok) return cellRes;
    if (cellRes.value.length !== 4 && cellRes.value.length !== 5) {
      return portableErr('FEDERATION_PAYLOAD_INVALID', { field: 'pickupAreaCell', reason: 'must_be_4_or_5' });
    }
  } else if (type === 'classrup.rentals.busy_blocks/v1') {
    if (typeof p['offeringId'] !== 'string' || typeof p['fromUtc'] !== 'string' || typeof p['toUtc'] !== 'string') {
      return portableErr('FEDERATION_PAYLOAD_INVALID', { type, reason: 'missing_required_fields' });
    }
    const fRes = timePort(p['fromUtc']);
    if (!fRes.ok) return fRes;
    const tRes = timePort(p['toUtc']);
    if (!tRes.ok) return tRes;
    const spanMs = Date.parse(tRes.value) - Date.parse(fRes.value);
    if (spanMs < 0 || spanMs > 365 * 86_400_000) {
      return portableErr('FEDERATION_PAYLOAD_INVALID', { field: 'toUtc', reason: 'window_exceeds_365_days' });
    }
    if (!Array.isArray(p['intervals']) || p['intervals'].length > 500) {
      return portableErr('FEDERATION_PAYLOAD_INVALID', { field: 'intervals', reason: 'invalid_intervals' });
    }
    for (const iv of p['intervals']) {
      if (!isPlainRecord(iv) || typeof iv['start'] !== 'string' || typeof iv['end'] !== 'string') {
        return portableErr('FEDERATION_PAYLOAD_INVALID', { field: 'intervals', reason: 'invalid_interval_entry' });
      }
      for (const k of Object.keys(iv)) {
        if (k !== 'start' && k !== 'end' && k !== 'unitsBusy') {
          return portableErr('FEDERATION_PAYLOAD_INVALID', { field: `intervals.${k}`, reason: 'unexpected_interval_field' });
        }
      }
      const sCheck = timePort(iv['start']);
      if (!sCheck.ok) return sCheck;
      const eCheck = timePort(iv['end']);
      if (!eCheck.ok) return eCheck;
    }
  }

  return ok(
    Object.freeze({
      v: 1,
      type,
      author: envelope.author,
      createdAt: envelope.createdAt,
      seq: envelope.seq,
      prev: envelope.prev,
      cid: envelope.cid ?? '',
      sig: envelope.sig ?? '',
      payload: Object.freeze({ ...p }),
      ext: Object.freeze({ ...(envelope.ext ?? {}) }),
    }),
  );
}

export interface ListingMirrorView {
  readonly kind: 'listing';
  readonly author: string;
  readonly recordKey: string;
  readonly version: number;
  readonly cid: string;
  readonly seq: number;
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
  readonly payload: Readonly<Record<string, unknown>>;
}

export interface ProfileMirrorView {
  readonly kind: 'profile';
  readonly author: string;
  readonly recordKey: string;
  readonly version: number;
  readonly cid: string;
  readonly seq: number;
  readonly did: string;
  readonly displayPseudonym: string;
  readonly bio?: string;
  readonly regionCell?: string;
  readonly mailboxHints?: readonly { readonly relayId: string; readonly mailboxId: string }[];
  readonly payload: Readonly<Record<string, unknown>>;
}

export interface ServiceOfferingMirrorView {
  readonly kind: 'service_offering';
  readonly author: string;
  readonly recordKey: string;
  readonly version: number;
  readonly cid: string;
  readonly seq: number;
  readonly offeringId: string;
  readonly providerId: string;
  readonly serviceAreaCell: string;
  readonly publishedAt: string;
  readonly payload: Readonly<Record<string, unknown>>;
}

export interface RentalOfferingMirrorView {
  readonly kind: 'rental_offering';
  readonly author: string;
  readonly recordKey: string;
  readonly version: number;
  readonly cid: string;
  readonly seq: number;
  readonly offeringId: string;
  readonly ownerId: string;
  readonly pickupAreaCell: string;
  readonly payload: Readonly<Record<string, unknown>>;
}

export interface RentalBusyBlocksMirrorView {
  readonly kind: 'rental_busy_blocks';
  readonly author: string;
  readonly recordKey: string;
  readonly version: number;
  readonly cid: string;
  readonly seq: number;
  readonly offeringId: string;
  readonly fromUtc: string;
  readonly toUtc: string;
  readonly intervals: readonly { readonly start: string; readonly end: string; readonly unitsBusy: number }[];
  readonly payload: Readonly<Record<string, unknown>>;
}

export interface TombstoneMirrorView {
  readonly kind: 'tombstone';
  readonly author: string;
  readonly recordKey: string;
  readonly version: number;
  readonly cid: string;
  readonly seq: number;
  readonly targetCid: string;
  readonly reason: string;
  readonly payload: Readonly<Record<string, unknown>>;
}

export type MirrorView =
  | ListingMirrorView
  | ProfileMirrorView
  | ServiceOfferingMirrorView
  | RentalOfferingMirrorView
  | RentalBusyBlocksMirrorView
  | TombstoneMirrorView;

export function toMirrorView(validated: ValidatedInboundRecord): MirrorView {
  const p = validated.payload;
  if (validated.type === 'classrup.federation.tombstone/v1') {
    const targetCid = String(p['targetCid'] ?? '');
    return Object.freeze({
      kind: 'tombstone',
      author: validated.author,
      recordKey: `${validated.type}:${targetCid}`,
      version: validated.seq,
      cid: validated.cid,
      seq: validated.seq,
      targetCid,
      reason: String(p['reason'] ?? ''),
      payload: p,
    });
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

    return Object.freeze({
      kind: 'listing',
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
      payload: p,
    });
  }

  if (validated.type === 'classrup.identity.profile/v1') {
    const did = String(p['did'] ?? validated.author);
    const regionCell =
      typeof p['regionCell'] === 'string'
        ? p['regionCell']
        : isPlainRecord(p['region']) && typeof p['region']['geohash'] === 'string'
          ? p['region']['geohash']
          : undefined;
    return Object.freeze({
      kind: 'profile',
      author: validated.author,
      recordKey: `${validated.type}:${did}`,
      version: validated.seq,
      cid: validated.cid,
      seq: validated.seq,
      did,
      displayPseudonym: String(p['displayPseudonym'] ?? ''),
      ...(typeof p['bio'] === 'string' ? { bio: p['bio'] } : {}),
      ...(regionCell !== undefined ? { regionCell } : {}),
      ...(Array.isArray(p['mailboxHints'])
        ? {
            mailboxHints: Object.freeze(
              p['mailboxHints'].map((h) =>
                Object.freeze({
                  relayId: String((h as Record<string, unknown>)['relayId'] ?? ''),
                  mailboxId: String((h as Record<string, unknown>)['mailboxId'] ?? ''),
                }),
              ),
            ),
          }
        : {}),
      payload: p,
    });
  }

  if (validated.type === 'classrup.services.offering/v1') {
    const offeringId = String(p['offeringId'] ?? '');
    const seqNum = typeof p['seq'] === 'number' ? p['seq'] : validated.seq;
    return Object.freeze({
      kind: 'service_offering',
      author: validated.author,
      recordKey: `${validated.type}:${offeringId}`,
      version: seqNum,
      cid: validated.cid,
      seq: validated.seq,
      offeringId,
      providerId: String(p['providerId'] ?? validated.author),
      serviceAreaCell: String(p['serviceAreaCell'] ?? ''),
      publishedAt: String(p['publishedAt'] ?? validated.createdAt),
      payload: p,
    });
  }

  if (validated.type === 'classrup.rentals.offering/v1') {
    const offeringId = String(p['offeringId'] ?? '');
    const rev = typeof p['revision'] === 'number' ? p['revision'] : validated.seq;
    return Object.freeze({
      kind: 'rental_offering',
      author: validated.author,
      recordKey: `${validated.type}:${offeringId}`,
      version: rev,
      cid: validated.cid,
      seq: validated.seq,
      offeringId,
      ownerId: String(p['ownerId'] ?? validated.author),
      pickupAreaCell: String(p['pickupAreaCell'] ?? ''),
      payload: p,
    });
  }

  const offeringId = String(p['offeringId'] ?? '');
  return Object.freeze({
    kind: 'rental_busy_blocks',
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
    payload: p,
  });
}
