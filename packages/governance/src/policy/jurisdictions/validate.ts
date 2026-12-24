// Pure validation, privacy-floor enforcement, governed-field extraction and category resolution (V01-V13).
import {
  appError,
  canonicalJson,
  err,
  isUuidV7,
  minorAmountPattern,
  ok,
  sha256Hex,
  type AppError,
  type ReadScope,
  type Result,
} from '@classrup/kernel';
import { categoryRepo, collectAll, nodeOf, resolveIn } from '../goods/index.ts';
import {
  BUNDLED_GENERIC_PROFILE,
  DEFAULT_AUDIT_DAYS,
  DEFAULT_BREACH_HOURS,
  DEFAULT_EVIDENCE_DAYS,
  DEFAULT_STANDARD_PURGE_DAYS,
  MAX_AGE,
  MAX_AGE_GATE_CATEGORIES,
  MAX_AUDIT_DAYS,
  MAX_BREACH_HOURS,
  MAX_COUNTRIES,
  MAX_EVIDENCE_DAYS,
  MAX_NOTICES,
  MAX_RESTRICTED_CATEGORIES,
  MAX_STANDARD_PURGE_DAYS,
  MIN_AGE,
  MIN_AUDIT_DAYS,
  MIN_BREACH_HOURS,
  MIN_EVIDENCE_DAYS,
  MIN_STANDARD_PURGE_DAYS,
  ageGateSchema,
  countryCodeSchema,
  didKeySchema,
  namesMapSchema,
  profileCodeSchema,
  profileError,
  requiredNoticeSchema,
  taxonomyRefSchema,
  type AgeGate,
  type CashLimit,
  type RequiredNotice,
  type RetentionOverrides,
  type TaxonomyRef,
} from './model.ts';

const FALLBACK_ISO_4217 = [
  'AED', 'AFN', 'ALL', 'AMD', 'ANG', 'AOA', 'ARS', 'AUD', 'AWG', 'AZN', 'BAM', 'BBD', 'BDT', 'BGN', 'BHD', 'BIF',
  'BMD', 'BND', 'BOB', 'BRL', 'BSD', 'BTN', 'BWP', 'BYN', 'BZD', 'CAD', 'CDF', 'CHF', 'CLP', 'CNY', 'COP', 'CRC',
  'CUP', 'CVE', 'CZK', 'DJF', 'DKK', 'DOP', 'DZD', 'EGP', 'ERN', 'ETB', 'EUR', 'FJD', 'FKP', 'GBP', 'GEL', 'GHS',
  'GIP', 'GMD', 'GNF', 'GTQ', 'GYD', 'HKD', 'HNL', 'HTG', 'HUF', 'IDR', 'ILS', 'INR', 'IQD', 'IRR', 'ISK', 'JMD',
  'JOD', 'JPY', 'KES', 'KGS', 'KHR', 'KMF', 'KPW', 'KRW', 'KWD', 'KYD', 'KZT', 'LAK', 'LBP', 'LKR', 'LRD', 'LSL',
  'LYD', 'MAD', 'MDL', 'MGA', 'MKD', 'MMK', 'MNT', 'MOP', 'MRU', 'MUR', 'MVR', 'MWK', 'MXN', 'MYR', 'MZN', 'NAD',
  'NGN', 'NIO', 'NOK', 'NPR', 'NZD', 'OMR', 'PAB', 'PEN', 'PGK', 'PHP', 'PKR', 'PLN', 'PYG', 'QAR', 'RON', 'RSD',
  'RUB', 'RWF', 'SAR', 'SBD', 'SCR', 'SDG', 'SEK', 'SGD', 'SHP', 'SLE', 'SOS', 'SRD', 'SSP', 'STN', 'SVC', 'SYP',
  'SZL', 'THB', 'TJS', 'TMT', 'TND', 'TOP', 'TRY', 'TTD', 'TWD', 'TZS', 'UAH', 'UGX', 'USD', 'UYU', 'UZS', 'VES',
  'VND', 'VUV', 'WST', 'XAF', 'XCD', 'XOF', 'XPF', 'YER', 'ZAR', 'ZMW', 'ZWL',
] as const;

const ISO_4217_SET: ReadonlySet<string> = (() => {
  const intl = (Intl as { supportedValuesOf?: (key: string) => string[] }).supportedValuesOf;
  if (typeof intl === 'function') {
    try {
      const list = intl('currency');
      if (Array.isArray(list) && list.length > 0) return new Set([...list, ...FALLBACK_ISO_4217]);
    } catch {
      // fall through to static list
    }
  }
  return new Set(FALLBACK_ISO_4217);
})();

export function isValidIso4217(currency: string): boolean {
  return /^[A-Z]{3}$/.test(currency) && ISO_4217_SET.has(currency);
}

const validationErr = (path: string, code: string): AppError => appError('VALIDATION_FAILED', { fields: [{ path, code }] });
const boundsErr = (path: string, code: string): AppError => profileError('GOVERNANCE_PROFILE_BOUNDS', { path, code });
const floorErr = (path: string, code: string): AppError => profileError('GOVERNANCE_PROFILE_PRIVACY_FLOOR', { path, code });

const LOCATION_KEYS = new Set([
  'locationPrecision',
  'publicLocationPrecision',
  'maxLocationPrecision',
  'maxPublicLocation',
  'locationLevel',
  'publicLocationLevel',
  'minLocationPrecision',
]);
const ADDRESS_KEYS = new Set([
  'exposeExactAddress',
  'exposeHomeAddress',
  'publicExactAddress',
  'publicHomeAddress',
  'homeAddressPublic',
  'exactAddressPublic',
  'publishHomeAddress',
]);
const FEDERATE_KEYS = new Set([
  'federateP2',
  'federateP3',
  'federatePrivateData',
  'allowP2Federation',
  'federateParticipants',
  'exposeP2',
  'exposeP3',
]);
const LEGAL_HOLD_KEYS = new Set(['overrideLegalHold', 'ignoreLegalHold', 'bypassLegalHold', 'bypassRetentionHold']);
const PRIVACY_CONTAINER_KEYS = new Set(['privacyOverrides', 'privacyFloor', 'locationPolicy']);

const ALLOWED_LOCATION_LEVELS = new Set<unknown>(['L0', 'L1', 'L2', 0, 1, 2]);

export const PRIVACY_FLOOR_KEYS: ReadonlySet<string> = new Set([
  ...LOCATION_KEYS,
  ...ADDRESS_KEYS,
  ...FEDERATE_KEYS,
  ...LEGAL_HOLD_KEYS,
  ...PRIVACY_CONTAINER_KEYS,
]);

function checkPrivacyObject(obj: Record<string, unknown>, prefix: string): Result<void, AppError> {
  for (const [key, val] of Object.entries(obj)) {
    if (val === undefined) continue;
    const path = prefix ? `${prefix}.${key}` : key;
    if (LOCATION_KEYS.has(key)) {
      if (!ALLOWED_LOCATION_LEVELS.has(val)) return err(floorErr(path, 'LOCATION_ABOVE_L2'));
    } else if (ADDRESS_KEYS.has(key)) {
      if (val !== false) return err(floorErr(path, 'EXACT_ADDRESS_EXPOSURE'));
    } else if (FEDERATE_KEYS.has(key)) {
      if (val !== false) return err(floorErr(path, 'P2_FEDERATION_FORBIDDEN'));
    } else if (LEGAL_HOLD_KEYS.has(key)) {
      if (val !== false) return err(floorErr(path, 'LEGAL_HOLD_PRECEDENCE'));
    } else if (PRIVACY_CONTAINER_KEYS.has(key)) {
      if (typeof val !== 'object' || val === null || Array.isArray(val)) return err(floorErr(path, 'PRIVACY_OVERRIDE_FORBIDDEN'));
      const nested = checkPrivacyObject(val as Record<string, unknown>, path);
      if (!nested.ok) return nested;
    } else if (key === 'retentionOverrides' && typeof val === 'object' && val !== null && !Array.isArray(val)) {
      const nested = checkPrivacyObject(val as Record<string, unknown>, path);
      if (!nested.ok) return nested;
    }
  }
  return ok(undefined);
}

/**
 * Enforces CTR-PRV-001 privacy floors (V03): public location at most L2, exact home addresses never public,
 * P2/P3 data never federated, and legal-hold precedence never overridden.
 */
export function checkPrivacyFloor(raw: unknown): Result<void, AppError> {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return ok(undefined);
  return checkPrivacyObject(raw as Record<string, unknown>, '');
}

const DRAFT_ALLOWED_KEYS = new Set([
  'profileId',
  'expectedRevision',
  'code',
  'name',
  'countryCodes',
  'retentionOverrides',
  'minimumAge',
  'ageGate',
  'requiredNotices',
  'restrictedCategoryIds',
  'taxonomyRef',
  'cashLimit',
  'breachNotificationHours',
  'disclaimerKey',
  'effectiveFrom',
  ...PRIVACY_FLOOR_KEYS,
]);

const PAYLOAD_ALLOWED_KEYS = new Set([
  'publisherId',
  'code',
  'version',
  'name',
  'countryCodes',
  'retentionOverrides',
  'minimumAge',
  'ageGate',
  'requiredNotices',
  'restrictedCategoryIds',
  'taxonomyRef',
  'cashLimit',
  'breachNotificationHours',
  'disclaimerKey',
  'effectiveFrom',
  'releasedAt',
  'proposalId',
  'decisionCid',
  'decision',
  ...PRIVACY_FLOOR_KEYS,
]);

export interface ValidatedProfileContent {
  readonly code: string;
  readonly name: Record<string, string>;
  readonly countryCodes: string[];
  readonly retentionOverrides: RetentionOverrides;
  readonly minimumAge?: number;
  readonly ageGate?: AgeGate;
  readonly requiredNotices: RequiredNotice[];
  readonly restrictedCategoryIds: string[];
  readonly taxonomyRef?: TaxonomyRef;
  readonly cashLimit?: CashLimit;
  readonly breachNotificationHours?: number;
  readonly disclaimerKey: string;
  readonly effectiveFrom?: string;
}

function parseCashLimit(raw: unknown): Result<CashLimit, AppError> {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return err(boundsErr('cashLimit', 'INVALID_CASH_LIMIT'));
  const obj = raw as Record<string, unknown>;
  for (const k of Object.keys(obj)) {
    if (k !== 'amountMinor' && k !== 'amount' && k !== 'currency') return err(validationErr(`cashLimit.${k}`, 'UNKNOWN_FIELD'));
  }
  const currency = obj['currency'];
  if (typeof currency !== 'string' || !isValidIso4217(currency)) return err(boundsErr('cashLimit.currency', 'INVALID_ISO_4217'));
  const rawAmt = obj['amountMinor'] ?? obj['amount'];
  let amountMinor: number;
  if (typeof rawAmt === 'number') {
    if (!Number.isSafeInteger(rawAmt) || rawAmt <= 0) return err(boundsErr('cashLimit.amountMinor', 'NOT_POSITIVE_INTEGER'));
    amountMinor = rawAmt;
  } else if (typeof rawAmt === 'string') {
    if (!minorAmountPattern({ sign: 'positive', maxDigits: 15 }).test(rawAmt)) return err(boundsErr('cashLimit.amountMinor', 'NOT_POSITIVE_INTEGER'));
    const n = Number(rawAmt);
    if (!Number.isSafeInteger(n) || n <= 0) return err(boundsErr('cashLimit.amountMinor', 'NOT_POSITIVE_INTEGER'));
    amountMinor = n;
  } else {
    return err(boundsErr('cashLimit.amountMinor', 'INVALID_AMOUNT'));
  }
  return ok({ amountMinor, currency });
}

function parseRetentionOverrides(raw: unknown): Result<RetentionOverrides, AppError> {
  if (raw === undefined) return ok({});
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return err(validationErr('retentionOverrides', 'INVALID_OBJECT'));
  const obj = raw as Record<string, unknown>;
  for (const k of Object.keys(obj)) {
    if (k !== 'evidenceDays' && k !== 'standardPurgeDays' && k !== 'auditDays' && !LEGAL_HOLD_KEYS.has(k)) {
      return err(validationErr(`retentionOverrides.${k}`, 'UNKNOWN_FIELD'));
    }
  }
  const out: { evidenceDays?: number; standardPurgeDays?: number; auditDays?: number } = {};
  if (obj['evidenceDays'] !== undefined) {
    const v = obj['evidenceDays'];
    if (typeof v !== 'number' || !Number.isInteger(v) || v < MIN_EVIDENCE_DAYS || v > MAX_EVIDENCE_DAYS) {
      return err(boundsErr('retentionOverrides.evidenceDays', 'OUT_OF_BOUNDS'));
    }
    out.evidenceDays = v;
  }
  if (obj['standardPurgeDays'] !== undefined) {
    const v = obj['standardPurgeDays'];
    if (typeof v !== 'number' || !Number.isInteger(v) || v < MIN_STANDARD_PURGE_DAYS || v > MAX_STANDARD_PURGE_DAYS) {
      return err(boundsErr('retentionOverrides.standardPurgeDays', 'OUT_OF_BOUNDS'));
    }
    out.standardPurgeDays = v;
  }
  if (obj['auditDays'] !== undefined) {
    const v = obj['auditDays'];
    if (typeof v !== 'number' || !Number.isInteger(v) || v < MIN_AUDIT_DAYS || v > MAX_AUDIT_DAYS) {
      return err(boundsErr('retentionOverrides.auditDays', 'OUT_OF_BOUNDS'));
    }
    out.auditDays = v;
  }
  return ok(out);
}

/**
 * Pure content validation (V01-V06, V10, V11) with exact error codes.
 */
export function validateProfileContent(
  raw: unknown,
  opts: { readonly mode?: 'draft' | 'payload' } = {},
): Result<ValidatedProfileContent, AppError> {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return err(validationErr('', 'INVALID_OBJECT'));
  const obj = raw as Record<string, unknown>;

  // V03: privacy floors checked before strict key rejection so privacy-weakening keys always yield GOVERNANCE_PROFILE_PRIVACY_FLOOR.
  const floor = checkPrivacyFloor(obj);
  if (!floor.ok) return floor;

  const allowed = opts.mode === 'payload' ? PAYLOAD_ALLOWED_KEYS : DRAFT_ALLOWED_KEYS;
  for (const k of Object.keys(obj)) {
    if (!allowed.has(k)) return err(validationErr(k, 'UNKNOWN_FIELD'));
  }

  // V01: code & name & countryCodes
  const codeParsed = profileCodeSchema.safeParse(obj['code']);
  if (!codeParsed.success) return err(validationErr('code', 'INVALID_CODE'));

  const nameParsed = namesMapSchema.safeParse(obj['name']);
  if (!nameParsed.success) return err(validationErr('name', 'INVALID_NAME'));

  if (!Array.isArray(obj['countryCodes']) || obj['countryCodes'].length > MAX_COUNTRIES) {
    return err(validationErr('countryCodes', 'INVALID_COUNTRIES'));
  }
  const countries: string[] = [];
  const seenCountries = new Set<string>();
  for (const c of obj['countryCodes']) {
    const cp = countryCodeSchema.safeParse(c);
    if (!cp.success || seenCountries.has(cp.data)) return err(validationErr('countryCodes', 'INVALID_COUNTRY_CODE'));
    seenCountries.add(cp.data);
    countries.push(cp.data);
  }

  // V06: disclaimerKey present
  if (typeof obj['disclaimerKey'] !== 'string' || obj['disclaimerKey'].length < 1 || obj['disclaimerKey'].length > 160) {
    return err(validationErr('disclaimerKey', 'REQUIRED'));
  }

  // V02: retentionOverrides bounds
  const retention = parseRetentionOverrides(obj['retentionOverrides']);
  if (!retention.ok) return retention;

  // V04: minimumAge between 13 and 21
  let minimumAge: number | undefined;
  if (obj['minimumAge'] !== undefined) {
    const age = obj['minimumAge'];
    if (typeof age !== 'number' || !Number.isInteger(age) || age < MIN_AGE || age > MAX_AGE) {
      return err(boundsErr('minimumAge', 'OUT_OF_BOUNDS'));
    }
    minimumAge = age;
  }

  // V11: ageGate present when minimumAge is set, appliesTo non-empty subset, max 50 categoryIds
  let ageGate: AgeGate | undefined;
  if (minimumAge !== undefined) {
    if (obj['ageGate'] === undefined) return err(validationErr('ageGate', 'REQUIRED_WITH_MINIMUM_AGE'));
    const gp = ageGateSchema.safeParse(obj['ageGate']);
    if (!gp.success) return err(validationErr('ageGate', 'INVALID_AGE_GATE'));
    const appliesTo = [...new Set(gp.data.appliesTo)];
    const categoryIds = gp.data.categoryIds ? [...new Set(gp.data.categoryIds)] : undefined;
    if (categoryIds && categoryIds.length > MAX_AGE_GATE_CATEGORIES) return err(validationErr('ageGate.categoryIds', 'TOO_MANY'));
    ageGate = { appliesTo, ...(categoryIds ? { categoryIds } : {}) };
  } else if (obj['ageGate'] !== undefined) {
    return err(validationErr('ageGate', 'REQUIRES_MINIMUM_AGE'));
  }

  // V05: at most 20 notices each with textKey; at most 200 restricted category ids
  if (!Array.isArray(obj['requiredNotices']) || obj['requiredNotices'].length > MAX_NOTICES) {
    return err(validationErr('requiredNotices', 'TOO_MANY_OR_INVALID'));
  }
  const notices: RequiredNotice[] = [];
  const seenNotices = new Set<string>();
  for (const item of obj['requiredNotices']) {
    const np = requiredNoticeSchema.safeParse(item);
    if (!np.success || seenNotices.has(np.data.noticeId)) return err(validationErr('requiredNotices', 'INVALID_NOTICE'));
    seenNotices.add(np.data.noticeId);
    notices.push(np.data);
  }

  if (!Array.isArray(obj['restrictedCategoryIds']) || obj['restrictedCategoryIds'].length > MAX_RESTRICTED_CATEGORIES) {
    return err(validationErr('restrictedCategoryIds', 'TOO_MANY_OR_INVALID'));
  }
  const restrictedIds: string[] = [];
  const seenCats = new Set<string>();
  for (const id of obj['restrictedCategoryIds']) {
    if (typeof id !== 'string' || !isUuidV7(id)) return err(validationErr('restrictedCategoryIds', 'INVALID_UUIDV7'));
    if (!seenCats.has(id)) {
      seenCats.add(id);
      restrictedIds.push(id);
    }
  }

  // taxonomyRef optional
  let taxonomyRef: TaxonomyRef | undefined;
  if (obj['taxonomyRef'] !== undefined) {
    const tp = taxonomyRefSchema.safeParse(obj['taxonomyRef']);
    if (!tp.success) return err(validationErr('taxonomyRef', 'INVALID_TAXONOMY_REF'));
    taxonomyRef = tp.data;
  }

  // V10: cashLimit and breachNotificationHours bounds
  let cashLimit: CashLimit | undefined;
  if (obj['cashLimit'] !== undefined) {
    const cl = parseCashLimit(obj['cashLimit']);
    if (!cl.ok) return cl;
    cashLimit = cl.value;
  }

  let breachNotificationHours: number | undefined;
  if (obj['breachNotificationHours'] !== undefined) {
    const h = obj['breachNotificationHours'];
    if (typeof h !== 'number' || !Number.isInteger(h) || h < MIN_BREACH_HOURS || h > MAX_BREACH_HOURS) {
      return err(boundsErr('breachNotificationHours', 'OUT_OF_BOUNDS'));
    }
    breachNotificationHours = h;
  }

  if (obj['effectiveFrom'] !== undefined) {
    if (typeof obj['effectiveFrom'] !== 'string' || Number.isNaN(Date.parse(obj['effectiveFrom']))) {
      return err(validationErr('effectiveFrom', 'INVALID_TIMESTAMP'));
    }
  }

  return ok({
    code: codeParsed.data,
    name: nameParsed.data,
    countryCodes: countries,
    retentionOverrides: retention.value,
    ...(minimumAge !== undefined ? { minimumAge } : {}),
    ...(ageGate !== undefined ? { ageGate } : {}),
    requiredNotices: notices,
    restrictedCategoryIds: restrictedIds,
    ...(taxonomyRef !== undefined ? { taxonomyRef } : {}),
    ...(cashLimit !== undefined ? { cashLimit } : {}),
    ...(breachNotificationHours !== undefined ? { breachNotificationHours } : {}),
    disclaimerKey: obj['disclaimerKey'],
    ...(typeof obj['effectiveFrom'] === 'string' ? { effectiveFrom: obj['effectiveFrom'] } : {}),
  });
}

export interface GovernedFieldsInput {
  readonly countryCodes: readonly string[];
  readonly retentionOverrides: RetentionOverrides;
  readonly minimumAge?: number | undefined;
  readonly ageGate?: AgeGate | undefined;
  readonly requiredNotices: readonly RequiredNotice[];
  readonly restrictedCategoryIds: readonly string[];
  readonly cashLimit?: CashLimit | undefined;
  readonly breachNotificationHours?: number | undefined;
}

/** Exact canonical governed fields object used for V07 changeDigest computation. */
export function governedFieldsOf(p: GovernedFieldsInput): Record<string, unknown> {
  const retention: Record<string, number> = {};
  if (p.retentionOverrides.evidenceDays !== undefined) retention['evidenceDays'] = p.retentionOverrides.evidenceDays;
  if (p.retentionOverrides.standardPurgeDays !== undefined) retention['standardPurgeDays'] = p.retentionOverrides.standardPurgeDays;
  if (p.retentionOverrides.auditDays !== undefined) retention['auditDays'] = p.retentionOverrides.auditDays;
  return {
    countryCodes: [...p.countryCodes],
    retentionOverrides: retention,
    ...(p.minimumAge !== undefined ? { minimumAge: p.minimumAge } : {}),
    ...(p.ageGate !== undefined ? { ageGate: p.ageGate } : {}),
    requiredNotices: [...p.requiredNotices],
    restrictedCategoryIds: [...p.restrictedCategoryIds],
    ...(p.cashLimit !== undefined ? { cashLimit: p.cashLimit } : {}),
    ...(p.breachNotificationHours !== undefined ? { breachNotificationHours: p.breachNotificationHours } : {}),
  };
}

/** Effective normalized governed representation so explicit defaults equal omitted defaults (T17). */
function effectiveGovernedKey(p: GovernedFieldsInput): string {
  const actions = p.ageGate
    ? [...new Set(p.ageGate.appliesTo.includes('all') ? ['all'] : p.ageGate.appliesTo)].sort()
    : undefined;
  return canonicalJson({
    countryCodes: [...new Set(p.countryCodes)].sort(),
    retentionOverrides: {
      evidenceDays: p.retentionOverrides.evidenceDays ?? DEFAULT_EVIDENCE_DAYS,
      standardPurgeDays: p.retentionOverrides.standardPurgeDays ?? DEFAULT_STANDARD_PURGE_DAYS,
      auditDays: p.retentionOverrides.auditDays ?? DEFAULT_AUDIT_DAYS,
    },
    minimumAge: p.minimumAge ?? null,
    ageGate: p.ageGate
      ? {
          appliesTo: actions,
          categoryIds: p.ageGate.categoryIds ? [...new Set(p.ageGate.categoryIds)].sort() : null,
        }
      : null,
    requiredNotices: [...p.requiredNotices].sort((a, b) => a.noticeId.localeCompare(b.noticeId)),
    restrictedCategoryIds: [...new Set(p.restrictedCategoryIds)].sort(),
    cashLimit: p.cashLimit ?? null,
    breachNotificationHours: p.breachNotificationHours ?? DEFAULT_BREACH_HOURS,
  });
}

/** True when `a` and `b` have identical effective governed fields. */
export function governedEqual(a: GovernedFieldsInput, b: GovernedFieldsInput = BUNDLED_GENERIC_PROFILE): boolean {
  return effectiveGovernedKey(a) === effectiveGovernedKey(b);
}

/** Computes V07 changeDigest = sha256-JCS({ [code]: governedFields }). */
export async function computeChangeDigest(code: string, p: GovernedFieldsInput): Promise<string> {
  const digest = await sha256Hex(canonicalJson({ [code]: governedFieldsOf(p) }));
  return `sha256-${digest}`;
}

/** Resolves restrictedCategoryIds against the local F18.S01.M03 category mirror; unknown ids become scope_unresolved. */
export function resolveProfileCategories(
  tx: ReadScope,
  ids: readonly string[],
  taxonomyPublisherId?: string,
): { readonly resolved: string[]; readonly unresolved: string[] } {
  if (ids.length === 0) return { resolved: [], unresolved: [] };
  const repo = tx.repo(categoryRepo);
  const allRows = collectAll(repo);
  if (allRows.length === 0) {
    // No taxonomy loaded yet -> all declared category ids are scope_unresolved until taxonomy arrives.
    return { resolved: [], unresolved: [...ids] };
  }
  const byId = new Map(allRows.map((r) => [r.id, nodeOf(r.id, r.data)] as const));
  const get = (id: string) => {
    const n = byId.get(id);
    if (!n) return undefined;
    if (taxonomyPublisherId !== undefined && n.publisherId !== taxonomyPublisherId) return undefined;
    return n;
  };
  const resolved: string[] = [];
  const unresolved: string[] = [];
  for (const id of ids) {
    const r = resolveIn(get, id);
    if (r) resolved.push(r.resolvedId);
    else unresolved.push(id);
  }
  return { resolved: [...new Set(resolved)], unresolved: [...new Set(unresolved)] };
}

export function isValidPublisherDid(v: unknown): v is string {
  return didKeySchema.safeParse(v).success;
}
