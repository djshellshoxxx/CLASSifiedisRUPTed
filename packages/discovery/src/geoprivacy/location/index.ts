// F06.S02.M02: vault-local coarse preferences (L0/L1/L2) and time-boxed crypto-shredded precise location shares (L3/L4).
import {
  appError,
  base64urlToBytes,
  bytesToBase64url,
  decodableDid,
  defineCommand,
  defineErrors,
  defineEvent,
  defineQuery,
  defineRepo,
  err,
  ok,
  requestHash,
  timestamp,
  uuidv7,
  z,
  type CommandContext,
  type HandlerContext,
  type ReadRepo,
  type RepoDef,
  type Result,
  type SignedEnvelope,
  type StoredRecord,
  type WriteScope,
  type AppError,
} from '@classrup/kernel';
import { assertPublicCell, discoveryGeoErrors, encode } from '../coarse/index.ts';

const MODULE = 'F06.S02.M02';
const DAY_MS = 86_400_000;
const HOUR_MS = 3_600_000;
const MAX_FUTURE_ISSUED_SKEW_MS = 10 * 60_000;
const MARKER_RETENTION_MS = 8 * DAY_MS;
const MAX_ACTIVE_OUTGOING_SHARES = 5;
const MAX_GRANTS_PER_HOUR = 10;

export const ALLOWED_SHARE_TTLS_MS = [900_000, 3_600_000, 7_200_000, 28_800_000, 86_400_000] as const;
export const LOCATION_SHARE_STATEMENT_TYPE = 'classrup.discovery.location_share/v1';
export const LOCATION_SHARE_REVOKE_STATEMENT_TYPE = 'classrup.discovery.location_share_revoke/v1';

const cell5 = z.string().regex(/^[0123456789bcdefghjkmnpqrstuvwxyz]{5}$/);
const cell6 = z.string().regex(/^[0123456789bcdefghjkmnpqrstuvwxyz]{6}$/);
const level = z.enum(['L0', 'L1', 'L2']);
const mode = z.enum(['map_tile', 'gazetteer', 'device_gps_once']);
const sharePrecisionSchema = z.enum(['L3', 'L4']);
const shareDirectionSchema = z.enum(['outgoing', 'incoming']);
const shareSyncStateSchema = z.enum(['local_committed', 'prepared', 'transport_acknowledged', 'peer_accepted']);
const shareStatusSchema = z.enum(['active', 'revoked', 'expired']);
const shareEndReasonSchema = z.enum(['revoked', 'expired', 'blocked', 'context_cancelled', 'erased']);
const shareContextRefSchema = z.strictObject({
  type: z.enum(['thread', 'meetup', 'deal']),
  id: uuidv7(),
});

export type PublicLocationLevel = z.output<typeof level>;
export type SharePrecision = z.output<typeof sharePrecisionSchema>;
export type ShareDirection = z.output<typeof shareDirectionSchema>;
export type ShareSyncState = z.output<typeof shareSyncStateSchema>;
export type ShareStatus = z.output<typeof shareStatusSchema>;
export type ShareEndReason = z.output<typeof shareEndReasonSchema>;
export type ShareContextRef = z.output<typeof shareContextRefSchema>;

export const locationErrors = defineErrors({
  DISCOVERY_HOME_CHANGE_LIMIT: { status: 429, retryable: false },
  DISCOVERY_HOME_CHANGE_CONFIRM_REQUIRED: { status: 409, retryable: false },
  DISCOVERY_SHARE_TTL_INVALID: { status: 422, retryable: false },
  DISCOVERY_SHARE_LIMIT: { status: 409, retryable: false },
  DISCOVERY_SHARE_SIGNATURE_INVALID: { status: 422, retryable: false },
  DISCOVERY_SHARE_TIME_INVALID: { status: 422, retryable: false },
});

/** changeTimes is bounded rolling-window state; counts alone cannot enforce a sliding 24-hour limit. */
export const locationSettingSchema = z.strictObject({
  settingId: uuidv7(), ownerDid: decodableDid(),
  homeCell5: cell5.optional(), publicLevel: level, entryMode: mode,
  changeCount24h: z.int().min(0).max(3), changeTimes: z.array(timestamp()).max(3),
  lastChangedAt: timestamp().optional(),
}).refine(v => v.homeCell5 !== undefined || v.publicLevel === 'L0')
  .refine(v => v.changeCount24h === v.changeTimes.length)
  .refine(v => v.changeTimes.every((time, i) => (i === 0 || time >= v.changeTimes[i - 1]!)
    && v.lastChangedAt !== undefined && time <= v.lastChangedAt));
export type LocationSetting = z.output<typeof locationSettingSchema>;
/** Canonical key is the owner DID, with a separate UUIDv7 settingId. One row per vault principal. */
export const locationSettingRepo = defineRepo({ type: 'discovery.location_setting', schema: locationSettingSchema, indexes: {} });

export const locationShareSchema = z.strictObject({
  id: uuidv7(),
  tenantId: z.string().min(1).max(512),
  direction: shareDirectionSchema,
  sharerDid: decodableDid(),
  recipientDid: decodableDid(),
  contextRef: shareContextRefSchema.optional(),
  precision: sharePrecisionSchema,
  shareKeyId: z.string().min(1).max(128).optional(),
  cell6Ciphertext: z.string().min(1).max(2048).optional(),
  positionCiphertext: z.string().min(1).max(2048).optional(),
  claimedIssuedAt: timestamp(),
  claimedExpiresAt: timestamp(),
  effectiveExpiresAt: timestamp(),
  clamped: z.boolean().optional(),
  statementCid: z.string().min(1).max(512),
  recordCid: z.string().min(1).max(512).optional(),
  syncState: shareSyncStateSchema,
  status: shareStatusSchema,
  endReason: shareEndReasonSchema.optional(),
  createdAt: timestamp(),
  updatedAt: timestamp(),
})
  .refine((s) => s.sharerDid !== s.recipientDid, { message: 'sharerDid must differ from recipientDid' })
  .refine(
    (s) =>
      s.status === 'active'
        ? s.shareKeyId !== undefined
          && ((s.precision === 'L3' && s.cell6Ciphertext !== undefined && s.positionCiphertext === undefined)
            || (s.precision === 'L4' && s.positionCiphertext !== undefined && s.cell6Ciphertext === undefined))
        : s.shareKeyId === undefined && s.cell6Ciphertext === undefined && s.positionCiphertext === undefined,
    { message: 'active share must hold matching encrypted payload and key; ended share must shred both' },
  );
export type LocationShare = z.output<typeof locationShareSchema>;

export const locationShareKeySchema = z.strictObject({
  keyId: z.string().min(1).max(128),
  shareId: uuidv7(),
  keyMaterial: z.string().min(16).max(512),
  createdAt: timestamp(),
});
export type LocationShareKey = z.output<typeof locationShareKeySchema>;

export const locationShareMarkerSchema = z.strictObject({
  shareId: uuidv7(),
  sharerDid: decodableDid(),
  statementCid: z.string().min(1).max(512).optional(),
  kind: z.enum(['ended', 'pending_revoke']),
  until: timestamp(),
});
export type LocationShareMarker = z.output<typeof locationShareMarkerSchema>;

export const locationShareRepo = defineRepo({
  type: 'discovery.location_share',
  schema: locationShareSchema,
  indexes: {
    direction: (d) => d.direction,
    status: (d) => d.status,
    sharer: (d) => d.sharerDid,
    recipient: (d) => d.recipientDid,
  },
});

export const locationShareKeyRepo = defineRepo({
  type: 'discovery.location_share_key',
  schema: locationShareKeySchema,
  indexes: {
    share: (d) => d.shareId,
  },
});

export const locationShareMarkerRepo = defineRepo({
  type: 'discovery.location_share_marker',
  schema: locationShareMarkerSchema,
  indexes: {
    share: (d) => d.shareId,
    until: (d) => d.until,
  },
});

export function publicLocationCell(value: Pick<LocationSetting, 'homeCell5' | 'publicLevel'>): string | undefined {
  return value.homeCell5 === undefined || value.publicLevel === 'L0' ? undefined
    : value.homeCell5.slice(0, value.publicLevel === 'L1' ? 4 : 5);
}

export const locationUpdated = defineEvent('discovery.location.updated', 1, 'P1', z.strictObject({
  settingId: uuidv7(), publicLevel: level, publicCell: z.string().regex(/^[0123456789bcdefghjkmnpqrstuvwxyz]{4,5}$/).optional(), revision: z.int().positive(),
}).refine(v => v.publicLevel === 'L0' ? v.publicCell === undefined : v.publicCell?.length === (v.publicLevel === 'L1' ? 4 : 5)));

export const locationShareGranted = defineEvent('discovery.location_share.granted', 1, 'P3', z.strictObject({
  shareId: uuidv7(),
  direction: shareDirectionSchema,
  counterpartDid: decodableDid(),
  precision: sharePrecisionSchema,
  effectiveExpiresAt: timestamp(),
  contextRef: shareContextRefSchema.optional(),
}));

export const locationShareRevoked = defineEvent('discovery.location_share.revoked', 1, 'P3', z.strictObject({
  shareId: uuidv7(),
  direction: shareDirectionSchema,
  counterpartDid: decodableDid(),
  reason: shareEndReasonSchema,
}));

export interface LocationView {
  readonly settingId?: string; readonly publicLevel: PublicLocationLevel; readonly publicCell?: string;
  readonly homeCell5?: string; readonly revision?: number;
}

export interface PrecisePosition {
  readonly lat: number;
  readonly lon: number;
}

export interface LocationShareView {
  readonly shareId: string;
  readonly direction: ShareDirection;
  readonly sharerDid: string;
  readonly recipientDid: string;
  readonly contextRef?: ShareContextRef;
  readonly precision: SharePrecision;
  readonly syncState: ShareSyncState;
  readonly status: ShareStatus;
  readonly endReason?: ShareEndReason;
  readonly effectiveExpiresAt: string;
  readonly remainingMs: number;
  readonly revision: number;
  /** Decrypted ONLY while share is active and its per-share key exists. */
  readonly cell6?: string;
  /** Decrypted ONLY while share is active and its per-share key exists. */
  readonly position?: PrecisePosition;
}

export interface LocationShareCipher {
  generateKey(): Uint8Array;
  seal(key: Uint8Array, plaintext: Uint8Array): Promise<string> | string;
  open(key: Uint8Array, ciphertext: string): Promise<Uint8Array | undefined> | Uint8Array | undefined;
}

export interface AcceptedLocationRecord {
  readonly accepted: boolean;
  readonly type: string;
  readonly author: string;
  readonly cid: string;
  readonly signatureValid: boolean;
  readonly payload: unknown;
}

export interface LocationDefinitionsOptions {
  localPrincipal(): string;
  /** Optional F10.S01.M01 consent check for purpose 'location_precise'. */
  readonly checkPreciseConsent?: (principal: string, purpose: 'location_precise') => boolean | Promise<boolean>;
  /** Optional F07.S02.M02 bidirectional block check. */
  readonly isBlockedEither?: (a: string, b: string) => boolean | Promise<boolean>;
  /** Optional statement signer for classrup.discovery.location_share/v1 and revoke statements. */
  readonly signStatement?: (type: string, payload: unknown) => Promise<SignedEnvelope> | SignedEnvelope;
  /** Optional F11.S01.M02 accepted record loader for incoming location shares and revocations. */
  readonly loadAcceptedRecord?: (recordCid: string) => Promise<AcceptedLocationRecord | undefined> | AcceptedLocationRecord | undefined;
  /** Optional per-share encryption cipher (defaults to WebCrypto AES-256-GCM with per-share 256-bit key). */
  readonly shareCipher?: LocationShareCipher;
}

const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder();

function createDefaultShareCipher(): LocationShareCipher {
  return {
    generateKey(): Uint8Array {
      const key = new Uint8Array(32);
      globalThis.crypto.getRandomValues(key);
      return key;
    },
    async seal(key: Uint8Array, plaintext: Uint8Array): Promise<string> {
      const iv = new Uint8Array(12);
      globalThis.crypto.getRandomValues(iv);
      const rawKey = new Uint8Array(key);
      const cryptoKey = await globalThis.crypto.subtle.importKey('raw', rawKey, { name: 'AES-GCM' }, false, ['encrypt']);
      const encrypted = new Uint8Array(await globalThis.crypto.subtle.encrypt({ name: 'AES-GCM', iv }, cryptoKey, new Uint8Array(plaintext)));
      const combined = new Uint8Array(iv.length + encrypted.length);
      combined.set(iv, 0);
      combined.set(encrypted, iv.length);
      return bytesToBase64url(combined);
    },
    async open(key: Uint8Array, ciphertext: string): Promise<Uint8Array | undefined> {
      try {
        const combined = base64urlToBytes(ciphertext);
        if (!combined || combined.length < 13) return undefined;
        const iv = combined.slice(0, 12);
        const body = combined.slice(12);
        const rawKey = new Uint8Array(key);
        const cryptoKey = await globalThis.crypto.subtle.importKey('raw', rawKey, { name: 'AES-GCM' }, false, ['decrypt']);
        const plain = await globalThis.crypto.subtle.decrypt({ name: 'AES-GCM', iv }, cryptoKey, body);
        return new Uint8Array(plain);
      } catch {
        return undefined;
      }
    },
  };
}

function view(row: StoredRecord<LocationSetting> | undefined, includeHome = false): LocationView {
  if (!row) return { publicLevel: 'L0' };
  const publicCell = publicLocationCell(row.data);
  return { settingId: row.data.settingId, revision: row.revision, publicLevel: row.data.publicLevel,
    ...(publicCell !== undefined ? { publicCell } : {}),
    ...(includeHome && row.data.homeCell5 !== undefined ? { homeCell5: row.data.homeCell5 } : {}) };
}

function listAllRows<T, K extends string>(repo: ReadRepo<T, K>, maxRows = 5000): StoredRecord<T>[] {
  const out: StoredRecord<T>[] = [];
  let cursor: string | undefined;
  do {
    const page = repo.query({ limit: 500, ...(cursor ? { cursor } : {}) });
    if (!page.ok) break;
    out.push(...page.value.items);
    cursor = page.value.nextCursor;
  } while (cursor && out.length < maxRows);
  return out;
}

function contextKey(ref: ShareContextRef | undefined): string {
  return ref ? `${ref.type}:${ref.id}` : '';
}

function markerKey(shareId: string, kind: 'ended' | 'pending_revoke'): string {
  return `${shareId}:${kind}`;
}

function validateCoordinates(pos: unknown): Result<PrecisePosition, AppError> {
  if (!pos || typeof pos !== 'object' || Array.isArray(pos)) {
    return err(discoveryGeoErrors.make('DISCOVERY_COORD_INVALID'));
  }
  const obj = pos as Record<string, unknown>;
  const keys = Object.keys(obj);
  if (keys.some((k) => k !== 'lat' && k !== 'lon')) {
    return err(appError('VALIDATION_FAILED', { fields: [{ path: 'position', code: 'UNKNOWN_KEY' }] }));
  }
  const lat = obj['lat'];
  const lon = obj['lon'];
  if (
    typeof lat !== 'number' || typeof lon !== 'number'
    || !Number.isFinite(lat) || !Number.isFinite(lon)
    || lat < -90 || lat > 90 || lon < -180 || lon > 180
  ) {
    return err(discoveryGeoErrors.make('DISCOVERY_COORD_INVALID'));
  }
  return ok({
    lat: Math.round(lat * 1e5) / 1e5,
    lon: Math.round(lon * 1e5) / 1e5,
  });
}

async function buildStatement(
  options: LocationDefinitionsOptions,
  type: string,
  author: string,
  payload: unknown,
  nowMs: number,
): Promise<SignedEnvelope> {
  if (options.signStatement) {
    return structuredClone(await options.signStatement(type, payload));
  }
  const cid = `cid-${await requestHash({ type, author, payload })}`;
  return {
    v: 1,
    type,
    author,
    ts: new Date(nowMs).toISOString(),
    seq: 1,
    prev: null,
    payload,
    sig: 'local-unsigned-placeholder',
    cid,
  };
}

/** Ends a share atomically, deleting its per-share key & ciphertext (crypto-shredding) and writing an 8-day ended marker. */
function shredAndEndShare(
  tx: WriteScope,
  ctx: Pick<CommandContext, 'clock' | 'emit'>,
  row: StoredRecord<LocationShare>,
  nextStatus: 'revoked' | 'expired',
  reason: ShareEndReason,
): Result<StoredRecord<LocationShare>, AppError> {
  const nowMs = ctx.clock.now();
  const nowIso = new Date(nowMs).toISOString();

  if (row.data.shareKeyId) {
    const keyRepo = tx.repo(locationShareKeyRepo);
    const keyRow = keyRepo.get(row.data.shareKeyId);
    if (keyRow) {
      const removedKey = keyRepo.remove(keyRow.id, { expectedRevision: keyRow.revision });
      if (!removedKey.ok) return removedKey;
    }
  }

  const {
    shareKeyId: _sk,
    cell6Ciphertext: _c6,
    positionCiphertext: _pc,
    ...rest
  } = row.data;
  const ended: LocationShare = {
    ...rest,
    status: nextStatus,
    endReason: reason,
    updatedAt: nowIso,
  };
  const saved = tx.repo(locationShareRepo).put(row.id, ended, { expectedRevision: row.revision });
  if (!saved.ok) return saved;

  const mKey = markerKey(row.data.id, 'ended');
  const mRepo = tx.repo(locationShareMarkerRepo);
  const existingMarker = mRepo.get(mKey);
  const mSaved = mRepo.put(
    mKey,
    {
      shareId: row.data.id,
      sharerDid: row.data.sharerDid,
      statementCid: row.data.statementCid,
      kind: 'ended',
      until: new Date(nowMs + MARKER_RETENTION_MS).toISOString(),
    },
    { expectedRevision: existingMarker?.revision ?? 0 },
  );
  if (!mSaved.ok) return mSaved;

  const counterpartDid = row.data.direction === 'outgoing' ? row.data.recipientDid : row.data.sharerDid;
  ctx.emit(locationShareRevoked, {
    aggregate: { type: 'location_share', id: row.data.id },
    revision: saved.value.revision,
    payload: {
      shareId: row.data.id,
      direction: row.data.direction,
      counterpartDid,
      reason,
    },
  });

  return ok(saved.value);
}

/** Local expiry sweep: crypto-shreds every active share whose effectiveExpiresAt <= now. */
export function sweepExpiredLocationShares(
  tx: WriteScope,
  ctx: Pick<CommandContext, 'clock' | 'emit'>,
): Result<number, AppError> {
  const nowMs = ctx.clock.now();
  const rows = listAllRows(tx.repo(locationShareRepo));
  let expiredCount = 0;
  for (const row of rows) {
    if (row.data.status !== 'active') continue;
    if (Date.parse(row.data.effectiveExpiresAt) <= nowMs) {
      const res = shredAndEndShare(tx, ctx, row, 'expired', 'expired');
      if (!res.ok) return res;
      expiredCount++;
    }
  }
  return ok(expiredCount);
}

const incomingGrantPayloadSchema = z.strictObject({
  shareId: uuidv7(),
  sharerDid: decodableDid(),
  recipientDid: decodableDid(),
  contextRef: shareContextRefSchema.optional(),
  precision: sharePrecisionSchema,
  cell6: cell6.optional(),
  position: z.strictObject({ lat: z.number(), lon: z.number() }).optional(),
  claimedIssuedAt: timestamp(),
  claimedExpiresAt: timestamp(),
});

const incomingRevokePayloadSchema = z.strictObject({
  shareId: uuidv7(),
  sharerDid: decodableDid(),
  recipientDid: decodableDid(),
  revokedAt: timestamp(),
});

export function locationDefinitions(options: LocationDefinitionsOptions) {
  const cipher = options.shareCipher ?? createDefaultShareCipher();

  const checkOwner = (ctx: HandlerContext): Result<string, AppError> => {
    if (ctx.actor.kind === 'anonymous') return err(appError('UNAUTHENTICATED'));
    const principal = options.localPrincipal();
    return ctx.actor.kind === 'user' && ctx.actor.id === principal && ctx.tenantId === principal
      ? ok(principal)
      : err(appError('FORBIDDEN'));
  };

  function storeSetting(ctx: CommandContext, principal: string, previous: StoredRecord<LocationSetting> | undefined, data: LocationSetting) {
    const pubCell = publicLocationCell(data);
    if (pubCell !== undefined) {
      const guard = assertPublicCell(pubCell);
      if (!guard.ok) return guard;
    }
    const saved = ctx.tx.repo(locationSettingRepo).put(principal, data, { expectedRevision: previous?.revision ?? 0 });
    if (!saved.ok) return saved;
    const projection = view(saved.value);
    ctx.emit(locationUpdated, {
      aggregate: { type: 'location_setting', id: data.settingId },
      revision: saved.value.revision,
      payload: {
        settingId: data.settingId,
        revision: saved.value.revision,
        publicLevel: data.publicLevel,
        ...(projection.publicCell !== undefined ? { publicCell: projection.publicCell } : {}),
      },
    });
    return ok(projection);
  }

  async function runSetHome(
    ctx: CommandContext,
    input: {
      cell5?: string | undefined;
      publicLevel: string;
      entryMode: 'map_tile' | 'gazetteer' | 'device_gps_once';
      fromGpsOnce?: boolean | undefined;
      confirmFrequentChange?: boolean | undefined;
      expectedRevision?: number | undefined;
    },
    modeKind: 'legacy' | 'canonical',
  ) {
    const principalRes = checkOwner(ctx);
    if (!principalRes.ok) return principalRes;
    const principal = principalRes.value;

    const selectedLevel = level.safeParse(input.publicLevel);
    if (
      !selectedLevel.success
      || (input.cell5 !== undefined && !cell5.safeParse(input.cell5).success)
      || (input.cell5 === undefined && selectedLevel.data !== 'L0')
    ) {
      return err(discoveryGeoErrors.make('DISCOVERY_PRECISION_FORBIDDEN'));
    }

    if (modeKind === 'canonical' && (input.entryMode === 'device_gps_once' || input.fromGpsOnce === true)) {
      if (options.checkPreciseConsent) {
        const consented = await options.checkPreciseConsent(principal, 'location_precise');
        if (!consented) return err(appError('PRECONDITION_FAILED', { params: { purpose: 'location_precise' } }));
      }
    }

    const previous = ctx.tx.repo(locationSettingRepo).get(principal);
    // ERR-4: a row owned by someone else is not this principal's to learn about.
    if (previous && previous.data.ownerDid !== principal) return err(appError('NOT_FOUND'));
    // Creation may omit the revision. Updating an existing preference must always bind its revision.
    if ((input.expectedRevision ?? 0) !== (previous?.revision ?? 0)) {
      return err(appError('CONFLICT_REVISION', { params: { currentRevision: previous?.revision ?? 0 } }));
    }

    const before = previous?.data;
    if (before && before.homeCell5 === input.cell5 && before.publicLevel === input.publicLevel && before.entryMode === input.entryMode) {
      return ok(view(previous));
    }

    const now = Math.max(ctx.clock.now(), before?.lastChangedAt ? Date.parse(before.lastChangedAt) : -Infinity);
    const recent = (before?.changeTimes ?? []).filter(time => Date.parse(time) > now - DAY_MS);
    const changingHome = input.cell5 !== undefined && input.cell5 !== before?.homeCell5;

    if (changingHome && recent.length >= 3) {
      if (modeKind === 'legacy') {
        return err(locationErrors.make('DISCOVERY_HOME_CHANGE_LIMIT'));
      }
      if (input.confirmFrequentChange !== true) {
        return err(locationErrors.make('DISCOVERY_HOME_CHANGE_CONFIRM_REQUIRED'));
      }
    }

    const lastChangedAt = changingHome ? new Date(now).toISOString() : before?.lastChangedAt;
    const changeTimes = changingHome ? [...recent.slice(-2), lastChangedAt!] : recent;
    const data: LocationSetting = {
      settingId: before?.settingId ?? ctx.ids.next(),
      ownerDid: principal,
      ...(input.cell5 !== undefined ? { homeCell5: input.cell5 } : {}),
      publicLevel: selectedLevel.data,
      entryMode: input.entryMode,
      changeTimes,
      changeCount24h: changeTimes.length,
      ...(lastChangedAt !== undefined ? { lastChangedAt } : {}),
    };
    return storeSetting(ctx, principal, previous, data);
  }

  function runClearHome(ctx: CommandContext, input: { expectedRevision: number }) {
    const principalRes = checkOwner(ctx);
    if (!principalRes.ok) return principalRes;
    const principal = principalRes.value;
    const previous = ctx.tx.repo(locationSettingRepo).get(principal);
    if (!previous) return err(appError('NOT_FOUND'));
    if (previous.data.ownerDid !== principal) return err(appError('NOT_FOUND'));
    if (input.expectedRevision !== previous.revision) {
      return err(appError('CONFLICT_REVISION', { params: { currentRevision: previous.revision } }));
    }
    if (previous.data.homeCell5 === undefined && previous.data.publicLevel === 'L0') return ok(view(previous));
    const { homeCell5: _removed, ...rest } = previous.data;
    return storeSetting(ctx, principal, previous, { ...rest, publicLevel: 'L0' });
  }

  // Legacy aliases retained for one release per F06.S02.M02 spec note.
  const setHome = defineCommand({
    name: 'discovery.location.set_home',
    module: MODULE,
    capability: 'discovery.location_setting.write_own',
    idempotent: true,
    input: z.strictObject({
      cell5: z.string().max(128).optional(),
      publicLevel: z.string().max(8),
      entryMode: mode,
      fromGpsOnce: z.boolean().optional(),
      expectedRevision: z.int().min(0).optional(),
    }).refine(v => v.fromGpsOnce !== true || v.entryMode === 'device_gps_once'),
    handler(ctx, input) {
      return runSetHome(ctx, input, 'legacy');
    },
  });

  const clearHome = defineCommand({
    name: 'discovery.location.clear_home',
    module: MODULE,
    capability: 'discovery.location_setting.write_own',
    idempotent: true,
    input: z.strictObject({ expectedRevision: z.int().positive() }),
    handler(ctx, input) {
      return runClearHome(ctx, input);
    },
  });

  // Canonical F06.S02.M02 operations (all 8 spec ops).
  const setHomeCanonical = defineCommand({
    name: 'discovery.location_setting.set_home',
    module: MODULE,
    capability: 'discovery.location_setting.write_own',
    idempotent: true,
    input: z.strictObject({
      cell5: z.string().max(128).optional(),
      publicLevel: z.string().max(8),
      entryMode: mode,
      fromGpsOnce: z.boolean().optional(),
      confirmFrequentChange: z.boolean().optional(),
      expectedRevision: z.int().min(0).optional(),
    }).refine(v => v.fromGpsOnce !== true || v.entryMode === 'device_gps_once'),
    handler(ctx, input) {
      return runSetHome(ctx, input, 'canonical');
    },
  });

  const clearHomeCanonical = defineCommand({
    name: 'discovery.location_setting.clear_home',
    module: MODULE,
    capability: 'discovery.location_setting.write_own',
    idempotent: true,
    input: z.strictObject({ expectedRevision: z.int().positive() }),
    handler(ctx, input) {
      return runClearHome(ctx, input);
    },
  });

  const grantShare = defineCommand({
    name: 'discovery.location_share.grant',
    module: MODULE,
    capability: 'discovery.location_share.grant',
    idempotent: true,
    deliveryEligible: true,
    input: z.strictObject({
      recipientDid: decodableDid(),
      contextRef: shareContextRefSchema.optional(),
      precision: sharePrecisionSchema,
      ttlMs: z.int(),
      source: z.enum(['gps_once', 'map_point']),
      cell6: z.string().max(32).optional(),
      position: z.strictObject({ lat: z.number(), lon: z.number() }).optional(),
    }),
    async handler(ctx, input) {
      const principalRes = checkOwner(ctx);
      if (!principalRes.ok) return principalRes;
      const principal = principalRes.value;

      // V08: location_precise consent required before any L3 or L4 share.
      if (options.checkPreciseConsent) {
        const consented = await options.checkPreciseConsent(principal, 'location_precise');
        if (!consented) return err(appError('PRECONDITION_FAILED', { params: { purpose: 'location_precise' } }));
      }

      // V04: single known counterparty, not self, not blocked in either direction.
      if (input.recipientDid === principal) return err(appError('BLOCKED_PARTY'));
      if (options.isBlockedEither && (await options.isBlockedEither(principal, input.recipientDid))) {
        return err(appError('BLOCKED_PARTY'));
      }

      // V03: allowed TTL values only (15m, 1h, 2h, 8h, 24h), never > 24h.
      if (!(ALLOWED_SHARE_TTLS_MS as readonly number[]).includes(input.ttlMs) || input.ttlMs > DAY_MS) {
        return err(locationErrors.make('DISCOVERY_SHARE_TTL_INVALID', { fields: [{ path: 'ttlMs', code: 'OUT_OF_RANGE' }] }));
      }

      // V07: validate precise payload strictly according to precision.
      let resolvedCell6: string | undefined;
      let resolvedPosition: PrecisePosition | undefined;
      if (input.precision === 'L3') {
        if (input.cell6 !== undefined) {
          if (!cell6.safeParse(input.cell6).success) {
            return err(appError('VALIDATION_FAILED', { fields: [{ path: 'cell6', code: 'INVALID' }] }));
          }
          if (input.position !== undefined) {
            return err(appError('VALIDATION_FAILED', { fields: [{ path: 'position', code: 'UNEXPECTED' }] }));
          }
          resolvedCell6 = input.cell6;
        } else if (input.position !== undefined) {
          const validPos = validateCoordinates(input.position);
          if (!validPos.ok) return validPos;
          const snapped = encode(validPos.value.lat, validPos.value.lon, 6);
          if (!snapped.ok) return snapped;
          resolvedCell6 = snapped.value;
        } else {
          return err(appError('VALIDATION_FAILED', { fields: [{ path: 'cell6', code: 'REQUIRED' }] }));
        }
      } else {
        if (input.cell6 !== undefined) {
          return err(appError('VALIDATION_FAILED', { fields: [{ path: 'cell6', code: 'UNEXPECTED' }] }));
        }
        const validPos = validateCoordinates(input.position);
        if (!validPos.ok) return validPos;
        resolvedPosition = validPos.value;
      }

      // Enforce expiry sweep first so expired shares don't block new grants.
      const sweep = sweepExpiredLocationShares(ctx.tx, ctx);
      if (!sweep.ok) return sweep;

      const nowMs = ctx.clock.now();
      const nowIso = new Date(nowMs).toISOString();
      const existingShares = listAllRows(ctx.tx.repo(locationShareRepo));
      const outgoing = existingShares.filter((r) => r.data.direction === 'outgoing' && r.data.sharerDid === principal);

      // Abuse control: max 10 grants per hour per vault.
      const grantsLastHour = outgoing.filter((r) => Date.parse(r.data.createdAt) > nowMs - HOUR_MS);
      if (grantsLastHour.length >= MAX_GRANTS_PER_HOUR) {
        const oldestMs = Math.min(...grantsLastHour.map((r) => Date.parse(r.data.createdAt)));
        return err(appError('RATE_LIMITED', { retryAfterMs: Math.max(1, oldestMs + HOUR_MS - nowMs) }));
      }

      // V05: max 5 active outgoing shares and at most 1 active share per (recipient, context).
      const activeOutgoing = outgoing.filter((r) => r.data.status === 'active');
      if (activeOutgoing.length >= MAX_ACTIVE_OUTGOING_SHARES) {
        return err(locationErrors.make('DISCOVERY_SHARE_LIMIT', { params: { limit: MAX_ACTIVE_OUTGOING_SHARES } }));
      }
      const targetCtx = contextKey(input.contextRef);
      if (activeOutgoing.some((r) => r.data.recipientDid === input.recipientDid && contextKey(r.data.contextRef) === targetCtx)) {
        return err(locationErrors.make('DISCOVERY_SHARE_LIMIT', { params: { reason: 'duplicate_context' } }));
      }

      const shareId = ctx.ids.next();
      const effectiveExpiresAt = new Date(nowMs + input.ttlMs).toISOString();

      // Per-share 256-bit key stored separately and deleted on share end (crypto-shredding).
      const shareKeyId = `share-key:${shareId}`;
      const rawKey = cipher.generateKey();
      const sealedValue = await cipher.seal(
        rawKey,
        textEncoder.encode(
          input.precision === 'L3' ? resolvedCell6! : JSON.stringify(resolvedPosition!),
        ),
      );

      const statementPayload = {
        shareId,
        sharerDid: principal,
        recipientDid: input.recipientDid,
        ...(input.contextRef ? { contextRef: input.contextRef } : {}),
        precision: input.precision,
        ...(resolvedCell6 !== undefined ? { cell6: resolvedCell6 } : {}),
        ...(resolvedPosition !== undefined ? { position: resolvedPosition } : {}),
        claimedIssuedAt: nowIso,
        claimedExpiresAt: effectiveExpiresAt,
      };
      const statement = await buildStatement(options, LOCATION_SHARE_STATEMENT_TYPE, principal, statementPayload, nowMs);

      const keySaved = ctx.tx.repo(locationShareKeyRepo).put(
        shareKeyId,
        {
          keyId: shareKeyId,
          shareId,
          keyMaterial: bytesToBase64url(rawKey),
          createdAt: nowIso,
        },
        { expectedRevision: 0 },
      );
      if (!keySaved.ok) return keySaved;

      const share: LocationShare = {
        id: shareId,
        tenantId: ctx.tenantId,
        direction: 'outgoing',
        sharerDid: principal,
        recipientDid: input.recipientDid,
        ...(input.contextRef ? { contextRef: input.contextRef } : {}),
        precision: input.precision,
        shareKeyId,
        ...(input.precision === 'L3' ? { cell6Ciphertext: sealedValue } : { positionCiphertext: sealedValue }),
        claimedIssuedAt: nowIso,
        claimedExpiresAt: effectiveExpiresAt,
        effectiveExpiresAt,
        statementCid: statement.cid,
        syncState: 'local_committed',
        status: 'active',
        createdAt: nowIso,
        updatedAt: nowIso,
      };
      const shareSaved = ctx.tx.repo(locationShareRepo).put(shareId, share, { expectedRevision: 0 });
      if (!shareSaved.ok) return shareSaved;

      ctx.emit(locationShareGranted, {
        aggregate: { type: 'location_share', id: shareId },
        revision: shareSaved.value.revision,
        payload: {
          shareId,
          direction: 'outgoing',
          counterpartDid: input.recipientDid,
          precision: input.precision,
          effectiveExpiresAt,
          ...(input.contextRef ? { contextRef: input.contextRef } : {}),
        },
      });

      return ok({
        shareId,
        effectiveExpiresAt,
        syncState: 'local_committed' as const,
        statement,
      });
    },
  });

  const revokeShare = defineCommand({
    name: 'discovery.location_share.revoke',
    module: MODULE,
    capability: 'discovery.location_share.revoke',
    idempotent: true,
    deliveryEligible: true,
    input: z.strictObject({
      shareId: uuidv7(),
      expectedRevision: z.int().positive(),
    }),
    async handler(ctx, input) {
      const principalRes = checkOwner(ctx);
      if (!principalRes.ok) return principalRes;
      const principal = principalRes.value;

      const row = ctx.tx.repo(locationShareRepo).get(input.shareId);
      if (!row || row.data.direction !== 'outgoing' || row.data.sharerDid !== principal) {
        return err(appError('NOT_FOUND'));
      }
      if (row.revision !== input.expectedRevision) {
        return err(appError('CONFLICT_REVISION', { params: { currentRevision: row.revision } }));
      }
      if (row.data.status !== 'active') {
        return err(appError('CONFLICT_STATE'));
      }

      const ended = shredAndEndShare(ctx.tx, ctx, row, 'revoked', 'revoked');
      if (!ended.ok) return ended;

      const nowMs = ctx.clock.now();
      const revokePayload = {
        shareId: row.data.id,
        sharerDid: principal,
        recipientDid: row.data.recipientDid,
        revokedAt: new Date(nowMs).toISOString(),
      };
      const statement = await buildStatement(options, LOCATION_SHARE_REVOKE_STATEMENT_TYPE, principal, revokePayload, nowMs);

      return ok({
        shareId: row.data.id,
        revision: ended.value.revision,
        statement,
      });
    },
  });

  const receiveShare = defineCommand({
    name: 'discovery.location_share.receive',
    module: MODULE,
    capability: 'discovery.location_share.receive',
    idempotent: true,
    input: z.strictObject({
      recordCid: z.string().min(1).max(512),
    }),
    async handler(ctx, input) {
      const principalRes = checkOwner(ctx);
      if (!principalRes.ok) return principalRes;
      const principal = principalRes.value;

      if (!options.loadAcceptedRecord) return err(appError('NOT_FOUND'));
      const rec = await options.loadAcceptedRecord(input.recordCid);
      if (!rec) return err(appError('NOT_FOUND'));

      // V06: F11.S01.M02 accepted record, verified signature, sharer signer role, addressed to principal.
      if (!rec.accepted || !rec.signatureValid || rec.type !== LOCATION_SHARE_STATEMENT_TYPE) {
        return err(locationErrors.make('DISCOVERY_SHARE_SIGNATURE_INVALID'));
      }
      const parsed = incomingGrantPayloadSchema.safeParse(rec.payload);
      if (!parsed.success) {
        return err(locationErrors.make('DISCOVERY_SHARE_SIGNATURE_INVALID'));
      }
      const payload = parsed.data;
      if (rec.author !== payload.sharerDid || payload.recipientDid !== principal || payload.sharerDid === principal) {
        return err(locationErrors.make('DISCOVERY_SHARE_SIGNATURE_INVALID'));
      }

      // V04: blocked party refusal.
      if (options.isBlockedEither && (await options.isBlockedEither(principal, payload.sharerDid))) {
        return err(appError('BLOCKED_PARTY'));
      }

      const nowMs = ctx.clock.now();
      const nowIso = new Date(nowMs).toISOString();

      // V12: 8-day ended or pending_revoke markers refuse replayed or pre-revoked grants.
      const mRepo = ctx.tx.repo(locationShareMarkerRepo);
      const endedMarker = mRepo.get(markerKey(payload.shareId, 'ended'));
      const pendingRevokeMarker = mRepo.get(markerKey(payload.shareId, 'pending_revoke'));
      if (
        (endedMarker && Date.parse(endedMarker.data.until) > nowMs)
        || (pendingRevokeMarker && Date.parse(pendingRevokeMarker.data.until) > nowMs)
      ) {
        return err(appError('CONFLICT_STATE', { params: { reason: 'marker_refused' } }));
      }
      const allMarkers = listAllRows(mRepo);
      if (allMarkers.some((m) => m.data.statementCid === rec.cid && Date.parse(m.data.until) > nowMs)) {
        return err(appError('CONFLICT_STATE', { params: { reason: 'replay_refused' } }));
      }

      const shareRepo = ctx.tx.repo(locationShareRepo);
      const existing = shareRepo.get(payload.shareId);
      if (existing) {
        if (existing.data.statementCid === rec.cid && existing.data.direction === 'incoming') {
          return ok({
            shareId: existing.data.id,
            effectiveExpiresAt: existing.data.effectiveExpiresAt,
            clamped: existing.data.clamped ?? false,
          });
        }
        return err(appError('CONFLICT_STATE'));
      }

      // V09 & V10: time bounds and recipient-anchored 24h clamping.
      const issuedMs = Date.parse(payload.claimedIssuedAt);
      const claimedExpMs = Date.parse(payload.claimedExpiresAt);
      if (issuedMs > nowMs + MAX_FUTURE_ISSUED_SKEW_MS || claimedExpMs <= issuedMs) {
        return err(locationErrors.make('DISCOVERY_SHARE_TIME_INVALID'));
      }
      if (claimedExpMs <= nowMs) {
        return err(appError('EXPIRED'));
      }

      const maxAllowedExpMs = nowMs + DAY_MS;
      const clamped = claimedExpMs > maxAllowedExpMs;
      const effectiveExpiresAt = new Date(Math.min(claimedExpMs, maxAllowedExpMs)).toISOString();

      // Validate precise payload and encrypt under recipient per-share key.
      let resolvedCell6: string | undefined;
      let resolvedPosition: PrecisePosition | undefined;
      if (payload.precision === 'L3') {
        if (!payload.cell6 || payload.position !== undefined) {
          return err(locationErrors.make('DISCOVERY_SHARE_SIGNATURE_INVALID'));
        }
        resolvedCell6 = payload.cell6;
      } else {
        if (payload.cell6 !== undefined) {
          return err(locationErrors.make('DISCOVERY_SHARE_SIGNATURE_INVALID'));
        }
        const validPos = validateCoordinates(payload.position);
        if (!validPos.ok) return validPos;
        resolvedPosition = validPos.value;
      }

      const sweep = sweepExpiredLocationShares(ctx.tx, ctx);
      if (!sweep.ok) return sweep;

      // Enforce at most 1 active incoming share per (sharer, recipient, context).
      const targetCtx = contextKey(payload.contextRef);
      const activeIncoming = listAllRows(shareRepo).filter(
        (r) =>
          r.data.direction === 'incoming'
          && r.data.status === 'active'
          && r.data.sharerDid === payload.sharerDid
          && r.data.recipientDid === principal
          && contextKey(r.data.contextRef) === targetCtx,
      );
      if (activeIncoming.length > 0) {
        return err(appError('CONFLICT_STATE', { params: { reason: 'active_share_exists' } }));
      }

      const shareKeyId = `share-key:${payload.shareId}`;
      const rawKey = cipher.generateKey();
      const sealedValue = await cipher.seal(
        rawKey,
        textEncoder.encode(
          payload.precision === 'L3' ? resolvedCell6! : JSON.stringify(resolvedPosition!),
        ),
      );

      const keySaved = ctx.tx.repo(locationShareKeyRepo).put(
        shareKeyId,
        {
          keyId: shareKeyId,
          shareId: payload.shareId,
          keyMaterial: bytesToBase64url(rawKey),
          createdAt: nowIso,
        },
        { expectedRevision: 0 },
      );
      if (!keySaved.ok) return keySaved;

      const share: LocationShare = {
        id: payload.shareId,
        tenantId: ctx.tenantId,
        direction: 'incoming',
        sharerDid: payload.sharerDid,
        recipientDid: principal,
        ...(payload.contextRef ? { contextRef: payload.contextRef } : {}),
        precision: payload.precision,
        shareKeyId,
        ...(payload.precision === 'L3' ? { cell6Ciphertext: sealedValue } : { positionCiphertext: sealedValue }),
        claimedIssuedAt: payload.claimedIssuedAt,
        claimedExpiresAt: payload.claimedExpiresAt,
        effectiveExpiresAt,
        clamped,
        statementCid: rec.cid,
        recordCid: input.recordCid,
        syncState: 'peer_accepted',
        status: 'active',
        createdAt: nowIso,
        updatedAt: nowIso,
      };
      const saved = shareRepo.put(payload.shareId, share, { expectedRevision: 0 });
      if (!saved.ok) return saved;

      ctx.emit(locationShareGranted, {
        aggregate: { type: 'location_share', id: payload.shareId },
        revision: saved.value.revision,
        payload: {
          shareId: payload.shareId,
          direction: 'incoming',
          counterpartDid: payload.sharerDid,
          precision: payload.precision,
          effectiveExpiresAt,
          ...(payload.contextRef ? { contextRef: payload.contextRef } : {}),
        },
      });

      return ok({ shareId: payload.shareId, effectiveExpiresAt, clamped });
    },
  });

  const receiveRevokeShare = defineCommand({
    name: 'discovery.location_share.receive_revoke',
    module: MODULE,
    capability: 'discovery.location_share.receive',
    idempotent: true,
    input: z.strictObject({
      recordCid: z.string().min(1).max(512),
    }),
    async handler(
      ctx,
      input,
    ): Promise<Result<{ readonly shareId: string; readonly outcome: 'ended' | 'pending_marker_stored' | 'already_ended' }, AppError>> {
      const principalRes = checkOwner(ctx);
      if (!principalRes.ok) return principalRes;
      const principal = principalRes.value;

      if (!options.loadAcceptedRecord) return err(appError('NOT_FOUND'));
      const rec = await options.loadAcceptedRecord(input.recordCid);
      if (!rec) return err(appError('NOT_FOUND'));

      // V11: accepted revoke statement signed by share's sharerDid and addressed to principal.
      if (!rec.accepted || !rec.signatureValid || rec.type !== LOCATION_SHARE_REVOKE_STATEMENT_TYPE) {
        return err(locationErrors.make('DISCOVERY_SHARE_SIGNATURE_INVALID'));
      }
      const parsed = incomingRevokePayloadSchema.safeParse(rec.payload);
      if (!parsed.success) {
        return err(locationErrors.make('DISCOVERY_SHARE_SIGNATURE_INVALID'));
      }
      const payload = parsed.data;
      if (rec.author !== payload.sharerDid || payload.recipientDid !== principal) {
        return err(locationErrors.make('DISCOVERY_SHARE_SIGNATURE_INVALID'));
      }

      const shareRepo = ctx.tx.repo(locationShareRepo);
      const row = shareRepo.get(payload.shareId);
      if (!row) {
        // Revoke arrived before its grant: store 8-day pending_revoke marker.
        const mKey = markerKey(payload.shareId, 'pending_revoke');
        const mRepo = ctx.tx.repo(locationShareMarkerRepo);
        const existingMarker = mRepo.get(mKey);
        const savedMarker = mRepo.put(
          mKey,
          {
            shareId: payload.shareId,
            sharerDid: payload.sharerDid,
            statementCid: rec.cid,
            kind: 'pending_revoke',
            until: new Date(ctx.clock.now() + MARKER_RETENTION_MS).toISOString(),
          },
          { expectedRevision: existingMarker?.revision ?? 0 },
        );
        if (!savedMarker.ok) return savedMarker;
        return ok({ shareId: payload.shareId, outcome: 'pending_marker_stored' });
      }

      // Signer must match the share's sharerDid and direction must be incoming.
      if (row.data.direction !== 'incoming' || row.data.sharerDid !== payload.sharerDid || row.data.recipientDid !== principal) {
        return err(locationErrors.make('DISCOVERY_SHARE_SIGNATURE_INVALID'));
      }
      if (row.data.status !== 'active') {
        return ok({ shareId: payload.shareId, outcome: 'already_ended' });
      }

      const ended = shredAndEndShare(ctx.tx, ctx, row, 'revoked', 'revoked');
      if (!ended.ok) return ended;
      return ok({ shareId: payload.shareId, outcome: 'ended' });
    },
  });

  const getOwn = defineQuery({
    name: 'discovery.location.get_own',
    module: MODULE,
    capability: 'discovery.location_setting.read_own',
    input: z.strictObject({ includeHomeCell: z.boolean().optional() }),
    handler(ctx, input) {
      const principalRes = checkOwner(ctx);
      if (!principalRes.ok) return principalRes;
      const principal = principalRes.value;
      const row = ctx.tx.repo(locationSettingRepo).get(principal);
      if (row && row.data.ownerDid !== principal) return err(appError('NOT_FOUND'));
      return ok(view(row, input.includeHomeCell));
    },
  });

  const listShares = defineQuery({
    name: 'discovery.location_share.list',
    module: MODULE,
    capability: 'discovery.location_share.read_own',
    input: z.strictObject({
      direction: shareDirectionSchema.optional(),
      status: z.enum(['active', 'ended']).optional(),
      limit: z.int().min(1).max(50).default(20),
    }),
    async handler(ctx, input) {
      const principalRes = checkOwner(ctx);
      if (!principalRes.ok) return principalRes;
      const principal = principalRes.value;

      const nowMs = ctx.clock.now();
      const keyRepo = ctx.tx.repo(locationShareKeyRepo);
      const rows = listAllRows(ctx.tx.repo(locationShareRepo))
        .filter((r) => (r.data.direction === 'outgoing' ? r.data.sharerDid === principal : r.data.recipientDid === principal))
        .filter((r) => input.direction === undefined || r.data.direction === input.direction)
        .sort((a, b) => (a.data.createdAt !== b.data.createdAt ? (a.data.createdAt > b.data.createdAt ? -1 : 1) : (a.id < b.id ? -1 : 1)));

      const items: LocationShareView[] = [];
      for (const row of rows) {
        if (items.length >= input.limit) break;
        const d = row.data;
        const expMs = Date.parse(d.effectiveExpiresAt);
        const effectiveStatus: ShareStatus = d.status === 'active' && expMs <= nowMs ? 'expired' : d.status;
        const isEnded = effectiveStatus !== 'active';
        if (input.status === 'active' && isEnded) continue;
        if (input.status === 'ended' && !isEnded) continue;

        let decryptedCell6: string | undefined;
        let decryptedPosition: PrecisePosition | undefined;
        if (!isEnded && d.shareKeyId) {
          const keyRow = keyRepo.get(d.shareKeyId);
          if (keyRow) {
            const rawKey = base64urlToBytes(keyRow.data.keyMaterial);
            const ciphertext = d.precision === 'L3' ? d.cell6Ciphertext : d.positionCiphertext;
            if (rawKey && ciphertext) {
              const plain = await cipher.open(rawKey, ciphertext);
              if (plain) {
                const decoded = textDecoder.decode(plain);
                if (d.precision === 'L3') {
                  decryptedCell6 = decoded;
                } else {
                  try {
                    const pos = JSON.parse(decoded) as PrecisePosition;
                    if (typeof pos.lat === 'number' && typeof pos.lon === 'number') {
                      decryptedPosition = pos;
                    }
                  } catch {
                    // Corrupt ciphertext fails closed without exposing data.
                  }
                }
              }
            }
          }
        }

        items.push({
          shareId: d.id,
          direction: d.direction,
          sharerDid: d.sharerDid,
          recipientDid: d.recipientDid,
          ...(d.contextRef ? { contextRef: d.contextRef } : {}),
          precision: d.precision,
          syncState: d.syncState,
          status: effectiveStatus,
          ...(isEnded ? { endReason: d.endReason ?? 'expired' } : {}),
          effectiveExpiresAt: d.effectiveExpiresAt,
          remainingMs: isEnded ? 0 : Math.max(0, expMs - nowMs),
          revision: row.revision,
          ...(decryptedCell6 !== undefined ? { cell6: decryptedCell6 } : {}),
          ...(decryptedPosition !== undefined ? { position: decryptedPosition } : {}),
        });
      }

      return ok({ items });
    },
  });

  const shares = [grantShare, revokeShare, receiveShare, receiveRevokeShare, listShares] as const;
  const settingOps = [setHome, clearHome, setHomeCanonical, clearHomeCanonical, getOwn] as const;
  return {
    setHome,
    clearHome,
    setHomeCanonical,
    clearHomeCanonical,
    grantShare,
    revokeShare,
    receiveShare,
    receiveRevokeShare,
    getOwn,
    listShares,
    shares,
    /** Registered-capability setting operations for backward-compatible vault composition (e.g. apps/pwa). */
    all: settingOps,
    /** Complete F06.S02.M02 operation set including all 5 precise location-share operations. */
    allWithShares: [...settingOps, ...shares] as const,
  };
}

/** Standalone F06.S02.M02 precise location-share operations (grant, revoke, receive, receive_revoke, list). */
export function locationShareDefinitions(options: LocationDefinitionsOptions) {
  const defs = locationDefinitions(options);
  return {
    grantShare: defs.grantShare,
    revokeShare: defs.revokeShare,
    receiveShare: defs.receiveShare,
    receiveRevokeShare: defs.receiveRevokeShare,
    listShares: defs.listShares,
    all: defs.shares,
  };
}

interface Codec {
  readonly type: string; parse(input: unknown): unknown;
  indexes(input: unknown): readonly [string | null, string | null, string | null, string | null];
  recordId?(input: unknown): string; restoreData?(input: unknown, principal: string): Promise<unknown>;
}
/** Settings only. Strict parsing rejects finer cells, address/coordinate fields and forged ownership. */
export function locationBackupCodecs(factory: <T, K extends string>(repo: RepoDef<T, K>) => Codec): readonly Codec[] {
  return [{ ...factory(locationSettingRepo),
    recordId(input) { return locationSettingSchema.parse(input).ownerDid; },
    async restoreData(input, principal) {
      const data = locationSettingSchema.parse(input);
      if (data.ownerDid !== principal) throw new Error('Location backup belongs to another principal');
      // The documented import policy resets the local anti-probing window; it is not a network security boundary.
      const { lastChangedAt: _removed, ...rest } = data;
      return { ...rest, changeCount24h: 0, changeTimes: [] };
    },
  }];
}
