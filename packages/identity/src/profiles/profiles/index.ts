// F07.S02.M02 Pseudonym profiles (per-field visibility, coarse L1/L2 region, avatar limits) and private P3 local block list.
import {
  appError,
  boundedString,
  codePointLength,
  decodableDid,
  defineCommand,
  defineErrors,
  defineEvent,
  defineQuery,
  defineRepo,
  err,
  isDecodableDid,
  ok,
  timestamp,
  uuidv7String,
  z,
  type AppError,
  type CommandContext,
  type ReadScope,
  type Result,
  type StoredRecord,
  type WriteScope,
} from '@classrup/kernel';
import {
  decodeBase64url,
  ed25519VerifyStrict,
  encodeBase64url,
  jcs,
  sha256Base64url,
} from '@classrup/security';
import { metadata } from '@classrup/privacy';
import {
  validatePseudonym,
  type ConsentCheckPort,
} from '../../accounts/pseudonyms/index.ts';
import type { BlockFilterPort, KeyStatusPort } from '../portable/index.ts';

export const PROFILES_MODULE = 'F07.S02.M02';
export const PROFILE_SCHEMA = 'classrup.identity.profile/v1';
export const BLOCK_ENTRY_SCHEMA = 'classrup.identity.block_entry/v1';
export const TOMBSTONE_SCHEMA = 'classrup.federation.tombstone/v1';

export const MAX_BIO_CODE_POINTS = 500;
export const MAX_LANGUAGES = 5;
export const AVATAR_SIDE_PX = 128;
export const MAX_AVATAR_BYTES = 24_576;
export const MAX_MAILBOXES = 5;
export const MAX_ACTIVE_BLOCKS = 1_000;
export const MAX_FILTER_BLOCKED = 500;
export const MAX_BLOCK_NOTE_CODE_POINTS = 140;
export const MAX_PROFILE_STATEMENT_BYTES = 32_768;

export const profileErrors = defineErrors({
  IDENTITY_AVATAR_INVALID: { status: 422, retryable: false },
  IDENTITY_REGION_INVALID: { status: 422, retryable: false },
  IDENTITY_BLOCK_LIMIT: { status: 409, retryable: false },
  IDENTITY_PROFILE_INVALID: { status: 422, retryable: false },
});

const encoder = new TextEncoder();
const B64_32_RE = /^[A-Za-z0-9_-]{43}$/;
const B64_64_RE = /^[A-Za-z0-9_-]{86}$/;
const CID_RE = /^sha256-[A-Za-z0-9_-]{43}$/;
const BLOB_REF_RE = /^blob:sha256-[A-Za-z0-9_-]{43}$/;
const HEX_64_RE = /^[a-f0-9]{64}$/;
// Standard base32 geohash alphabet (no a, i, l, o), length 4 (L1) or 5 (L2) ONLY — never finer!
const GEOHASH_L1_L2_RE = /^[0-9bcdefghjkmnpqrstuvwxyz]{4,5}$/;
const BCP47_RE = /^[A-Za-z]{2,3}(?:-[A-Za-z]{4})?(?:-(?:[A-Za-z]{2}|\d{3}))?(?:-[A-Za-z0-9]{5,8})*$/;
const MAILBOX_ID_RE = /^[A-Za-z0-9_-]{22}$/;
const CONTROL_CHARS_RE = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F-\u009F]/g;

export type FieldVisibility = 'public' | 'contacts' | 'private';
export type FieldPrivacyClass = 'P0' | 'P2' | 'P3';

export interface ProfileVisibility {
  readonly bio: FieldVisibility;
  readonly avatar: FieldVisibility;
  readonly languages: FieldVisibility;
  readonly region: FieldVisibility;
  readonly mailboxes: FieldVisibility;
}

export interface ProfileFieldClasses {
  readonly bio: FieldPrivacyClass;
  readonly avatar: FieldPrivacyClass;
  readonly languages: FieldPrivacyClass;
  readonly region: FieldPrivacyClass;
  readonly mailboxes: FieldPrivacyClass;
}

export const DEFAULT_PROFILE_VISIBILITY: ProfileVisibility = Object.freeze({
  bio: 'public',
  avatar: 'public',
  languages: 'public',
  region: 'private',
  mailboxes: 'public',
});

export function privacyClassForVisibility(v: FieldVisibility): FieldPrivacyClass {
  if (v === 'public') return 'P0';
  if (v === 'contacts') return 'P2';
  return 'P3';
}

export function fieldClassesForVisibility(vis: ProfileVisibility): ProfileFieldClasses {
  return Object.freeze({
    bio: privacyClassForVisibility(vis.bio),
    avatar: privacyClassForVisibility(vis.avatar),
    languages: privacyClassForVisibility(vis.languages),
    region: privacyClassForVisibility(vis.region),
    mailboxes: privacyClassForVisibility(vis.mailboxes),
  });
}

/** V01: NFC normalize, remove control characters, and enforce <= 500 code points. */
export function sanitizeBio(raw: string): Result<string, AppError> {
  const cleaned = raw.normalize('NFC').replace(CONTROL_CHARS_RE, '');
  if (codePointLength(cleaned) > MAX_BIO_CODE_POINTS) {
    return err(appError('VALIDATION_FAILED'));
  }
  return ok(cleaned);
}

/** V03: Enforce L1/L2 coarse public geohash cell (4 or 5 base32 chars, never finer). */
export function assertPublicCell(cell: string): Result<string, AppError> {
  if (typeof cell !== 'string' || !GEOHASH_L1_L2_RE.test(cell)) {
    return err(profileErrors.make('IDENTITY_REGION_INVALID'));
  }
  return ok(cell);
}

/** V04: Validate up to 5 BCP 47 language tags. */
export function validateLanguages(languages: readonly string[]): Result<readonly string[], AppError> {
  if (languages.length > MAX_LANGUAGES) return err(appError('VALIDATION_FAILED'));
  const normalized: string[] = [];
  for (const tag of languages) {
    if (!BCP47_RE.test(tag)) return err(appError('VALIDATION_FAILED'));
    normalized.push(tag);
  }
  return ok(normalized);
}

export const avatarSchema = z.strictObject({
  ref: z.string().regex(BLOB_REF_RE),
  mime: z.literal('image/webp'),
  widthPx: z.literal(AVATAR_SIDE_PX),
  heightPx: z.literal(AVATAR_SIDE_PX),
  bytes: z.int().min(1).max(MAX_AVATAR_BYTES),
  sha256: z.string().regex(HEX_64_RE),
});
export type ProfileAvatar = z.output<typeof avatarSchema>;

/** V02: Validate avatar shape + optional WebP bytes metadata-cleanliness via F10.S02.M03. */
export function validateProfileAvatar(
  avatar: unknown,
  rawWebpBytes?: Uint8Array,
): Result<ProfileAvatar, AppError> {
  const parsed = avatarSchema.safeParse(avatar);
  if (!parsed.success) return err(profileErrors.make('IDENTITY_AVATAR_INVALID'));
  if (rawWebpBytes) {
    if (
      rawWebpBytes.length < 12 ||
      rawWebpBytes.length > MAX_AVATAR_BYTES ||
      rawWebpBytes[0] !== 0x52 ||
      rawWebpBytes[1] !== 0x49 ||
      rawWebpBytes[2] !== 0x46 ||
      rawWebpBytes[3] !== 0x46 ||
      rawWebpBytes[8] !== 0x57 ||
      rawWebpBytes[9] !== 0x45 ||
      rawWebpBytes[10] !== 0x42 ||
      rawWebpBytes[11] !== 0x50
    ) {
      return err(profileErrors.make('IDENTITY_AVATAR_INVALID'));
    }
    const clean = metadata.verifyImageClean(rawWebpBytes);
    if (!clean.clean) {
      return err(profileErrors.make('IDENTITY_AVATAR_INVALID'));
    }
  }
  return ok(parsed.data);
}

export const mailboxHintSchema = z.strictObject({
  relayId: z.string().min(1).max(255),
  mailboxId: z.string().regex(MAILBOX_ID_RE),
});
export type MailboxHint = z.output<typeof mailboxHintSchema>;

export const profileVisibilitySchema = z.strictObject({
  bio: z.enum(['public', 'contacts', 'private']),
  avatar: z.enum(['public', 'contacts', 'private']),
  languages: z.enum(['public', 'contacts', 'private']),
  region: z.enum(['public', 'contacts', 'private']),
  mailboxes: z.enum(['public', 'contacts', 'private']),
});

export const profileFieldClassesSchema = z.strictObject({
  bio: z.enum(['P0', 'P2', 'P3']),
  avatar: z.enum(['P0', 'P2', 'P3']),
  languages: z.enum(['P0', 'P2', 'P3']),
  region: z.enum(['P0', 'P2', 'P3']),
  mailboxes: z.enum(['P0', 'P2', 'P3']),
});

export const profileStatementPayloadSchema = z.strictObject({
  did: decodableDid(),
  displayPseudonym: boundedString({ min: 3, max: 32 }),
  bio: boundedString({ min: 0, max: MAX_BIO_CODE_POINTS }).optional(),
  avatar: avatarSchema.optional(),
  languages: z.array(z.string().regex(BCP47_RE)).max(MAX_LANGUAGES).optional(),
  regionCell: z.string().regex(GEOHASH_L1_L2_RE).optional(),
  mailboxes: z.array(mailboxHintSchema).max(MAX_MAILBOXES).optional(),
});
export type ProfileStatementPayload = z.output<typeof profileStatementPayloadSchema>;

export const profileEnvelopeSchema = z.strictObject({
  v: z.literal(1),
  type: z.literal(PROFILE_SCHEMA),
  author: decodableDid(),
  createdAt: timestamp(),
  seq: z.int().min(1),
  prev: z.string().regex(CID_RE).nullable(),
  payload: profileStatementPayloadSchema,
  ext: z.strictObject({
    stream: z.string().min(1).max(64),
    audience: z.enum(['public', 'participants']),
    signerKey: z.string().regex(B64_32_RE),
  }),
  cid: z.string().regex(CID_RE),
  sig: z.string().regex(B64_64_RE),
});
export type ProfileEnvelope = z.output<typeof profileEnvelopeSchema>;

export const tombstoneEnvelopeSchema = z.strictObject({
  v: z.literal(1),
  type: z.literal(TOMBSTONE_SCHEMA),
  author: decodableDid(),
  createdAt: timestamp(),
  seq: z.int().min(1),
  prev: z.string().regex(CID_RE).nullable(),
  payload: z.strictObject({
    target: z.string().regex(CID_RE),
    reason: z.string().min(1).max(64),
  }),
  ext: z.strictObject({
    stream: z.string().min(1).max(64),
    audience: z.enum(['public', 'participants', 'as_target']),
    signerKey: z.string().regex(B64_32_RE),
  }),
  cid: z.string().regex(CID_RE),
  sig: z.string().regex(B64_64_RE),
});
export type TombstoneEnvelope = z.output<typeof tombstoneEnvelopeSchema>;

function computeEnvelopeCid(unsigned: Record<string, unknown>): string {
  const { cid: _cid, sig: _sig, ...rest } = unsigned;
  return `sha256-${sha256Base64url(encoder.encode(jcs(rest)))}`;
}

export async function signProfileEnvelope(params: {
  readonly authorDid: string;
  readonly signerKeyPublic: string;
  readonly sign: (bytes: Uint8Array) => Promise<Uint8Array> | Uint8Array;
  readonly createdAt: string;
  readonly seq: number;
  readonly prev: string | null;
  readonly audience: 'public' | 'participants';
  readonly payload: ProfileStatementPayload;
}): Promise<ProfileEnvelope> {
  const unsigned = {
    v: 1 as const,
    type: PROFILE_SCHEMA as typeof PROFILE_SCHEMA,
    author: params.authorDid,
    createdAt: params.createdAt,
    seq: params.seq,
    prev: params.prev,
    payload: params.payload,
    ext: {
      stream: params.audience === 'public' ? 'pub' : 'e2e',
      audience: params.audience,
      signerKey: params.signerKeyPublic,
    },
  };
  const cid = computeEnvelopeCid(unsigned);
  const withCid = { ...unsigned, cid };
  const sig = encodeBase64url(await params.sign(encoder.encode(jcs(withCid))));
  return Object.freeze({ ...withCid, sig });
}

export async function signTombstoneEnvelope(params: {
  readonly authorDid: string;
  readonly signerKeyPublic: string;
  readonly sign: (bytes: Uint8Array) => Promise<Uint8Array> | Uint8Array;
  readonly createdAt: string;
  readonly seq: number;
  readonly prev: string | null;
  readonly targetCid: string;
  readonly reason: string;
}): Promise<TombstoneEnvelope> {
  const unsigned = {
    v: 1 as const,
    type: TOMBSTONE_SCHEMA as typeof TOMBSTONE_SCHEMA,
    author: params.authorDid,
    createdAt: params.createdAt,
    seq: params.seq,
    prev: params.prev,
    payload: { target: params.targetCid, reason: params.reason },
    ext: {
      stream: 'pub',
      audience: 'public' as const,
      signerKey: params.signerKeyPublic,
    },
  };
  const cid = computeEnvelopeCid(unsigned);
  const withCid = { ...unsigned, cid };
  const sig = encodeBase64url(await params.sign(encoder.encode(jcs(withCid))));
  return Object.freeze({ ...withCid, sig });
}

export async function verifyProfileEnvelope(
  input: unknown,
  options: { readonly keyStatus?: KeyStatusPort; readonly nowIso: string },
): Promise<Result<ProfileEnvelope, AppError>> {
  let bytes: number;
  try {
    bytes = encoder.encode(JSON.stringify(input)).length;
  } catch {
    return err(profileErrors.make('IDENTITY_PROFILE_INVALID'));
  }
  if (bytes > MAX_PROFILE_STATEMENT_BYTES) {
    return err(profileErrors.make('IDENTITY_PROFILE_INVALID'));
  }
  const parsed = profileEnvelopeSchema.safeParse(input);
  if (!parsed.success) return err(profileErrors.make('IDENTITY_PROFILE_INVALID'));
  const env = parsed.data;
  if (env.author !== env.payload.did) {
    return err(profileErrors.make('IDENTITY_PROFILE_INVALID'));
  }
  if (env.payload.regionCell && !assertPublicCell(env.payload.regionCell).ok) {
    return err(profileErrors.make('IDENTITY_PROFILE_INVALID'));
  }

  // V06: check signer key status at receipt time (whatever createdAt claims)
  if (options.keyStatus) {
    const active = await options.keyStatus.isActive(env.author, env.ext.signerKey, options.nowIso);
    if (!active) return err(profileErrors.make('IDENTITY_PROFILE_INVALID'));
  }

  try {
    const pub = decodeBase64url(env.ext.signerKey, 32);
    if (pub.length !== 32) return err(profileErrors.make('IDENTITY_PROFILE_INVALID'));
    if (computeEnvelopeCid(env) !== env.cid) return err(profileErrors.make('IDENTITY_PROFILE_INVALID'));
    const { sig, ...withCid } = env;
    const valid = ed25519VerifyStrict(decodeBase64url(sig, 64), encoder.encode(jcs(withCid)), pub);
    if (!valid) return err(profileErrors.make('IDENTITY_PROFILE_INVALID'));
  } catch {
    return err(profileErrors.make('IDENTITY_PROFILE_INVALID'));
  }
  return ok(env);
}

// Repos
export const profileRecordSchema = z.strictObject({
  did: decodableDid(),
  origin: z.enum(['own', 'received']),
  seq: z.int().min(0),
  displayPseudonym: boundedString({ min: 3, max: 32 }),
  bio: boundedString({ min: 0, max: MAX_BIO_CODE_POINTS }).optional(),
  avatar: avatarSchema.optional(),
  languages: z.array(z.string().regex(BCP47_RE)).max(MAX_LANGUAGES).optional(),
  regionCell: z.string().regex(GEOHASH_L1_L2_RE).optional(),
  mailboxes: z.array(mailboxHintSchema).max(MAX_MAILBOXES).optional(),
  visibility: profileVisibilitySchema,
  fieldClasses: profileFieldClassesSchema,
  publishState: z.enum(['never', 'published', 'withdrawn']).optional(),
  publishedRelays: z.array(z.string().max(255)).max(16).optional(),
  cid: z.string().regex(CID_RE).optional(),
  signerKey: z.string().regex(B64_32_RE).optional(),
  firstSeenAt: timestamp().optional(),
  sig: z.string().regex(B64_64_RE).optional(),
  tombstone: tombstoneEnvelopeSchema.optional(),
  revokedSignerMarker: z.boolean().optional(),
  provenance: z
    .strictObject({
      originRelay: z.string().max(255).optional(),
      via: z.array(z.string().max(255)).max(32),
      receivedAt: timestamp(),
      verifiedAt: timestamp(),
      notServedBy: z.array(z.string().max(255)).max(32).optional(),
    })
    .optional(),
  syncState: z.enum(['local_committed', 'prepared', 'transport_acknowledged', 'peer_accepted']).optional(),
  status: z.enum(['active', 'hidden', 'deleted']),
  createdAt: timestamp(),
  updatedAt: timestamp(),
});
export type ProfileData = z.output<typeof profileRecordSchema>;

export const profileRepo = defineRepo({
  type: 'identity.profile',
  schema: profileRecordSchema,
  indexes: {
    didOrigin: d => `${d.did}|${d.origin}`,
    did: d => d.did,
    cid: d => d.cid ?? null,
    status: d => d.status,
  },
});

export const blockEntryRecordSchema = z.strictObject({
  blockerDid: decodableDid(),
  blockedDid: decodableDid(),
  note: boundedString({ min: 0, max: MAX_BLOCK_NOTE_CODE_POINTS }).optional(),
  status: z.enum(['active', 'removed']),
  removedAt: timestamp().optional(),
  createdAt: timestamp(),
  updatedAt: timestamp(),
});
export type BlockEntryData = z.output<typeof blockEntryRecordSchema>;

export const blockEntryRepo = defineRepo({
  type: 'identity.block_entry',
  schema: blockEntryRecordSchema,
  indexes: {
    pair: d => `${d.blockerDid}|${d.blockedDid}`,
    blockerStatus: d => `${d.blockerDid}|${d.status}`,
    blockedDid: d => d.blockedDid,
    status: d => d.status,
  },
});

// Events
export const profileUpdatedEvent = defineEvent(
  'identity.profile.updated',
  1,
  'P0',
  z.strictObject({
    did: decodableDid(),
    origin: z.enum(['own', 'received']),
    seq: z.int().min(0),
    changedFields: z.array(z.string().min(1).max(32)).max(16),
  }),
);

export const blockAddedEvent = defineEvent(
  'identity.block.added',
  1,
  'P3',
  z.strictObject({
    blockId: uuidv7String(),
    blockerDid: decodableDid(),
    blockedDid: decodableDid(),
  }),
);

export const blockRemovedEvent = defineEvent(
  'identity.block.removed',
  1,
  'P3',
  z.strictObject({
    blockId: uuidv7String(),
    blockerDid: decodableDid(),
    blockedDid: decodableDid(),
  }),
);

// Structural port compatible with F11.S01.M01 StatementPublisherPort
export interface ProfileStatementPublisherPort {
  publish(input: {
    readonly type: string;
    readonly audience: 'public' | 'participants';
    readonly payload: unknown;
    readonly sourceRecordId?: string;
    readonly destinationRelays?: readonly string[];
  }): Promise<Result<{ readonly cid: string; readonly seq: number; readonly envelope: unknown }, AppError>>
    | Result<{ readonly cid: string; readonly seq: number; readonly envelope: unknown }, AppError>;
  issueTombstone(input: {
    readonly targetCid?: string;
    readonly reason: string;
    readonly audience?: 'public' | 'participants' | 'as_target';
    readonly sourceRecordId?: string;
    readonly destinationRelays?: readonly string[];
  }): Promise<Result<{ readonly cid: string; readonly seq: number; readonly envelope: unknown }, AppError>>
    | Result<{ readonly cid: string; readonly seq: number; readonly envelope: unknown }, AppError>;
}

export interface BlockPort {
  isBlockedEither(didA: string, didB: string): boolean;
  filterBlocked(dids: readonly string[]): readonly string[];
}

export interface MailboxHintPort {
  set(
    tx: WriteScope,
    relayId: string,
    mailboxId: string,
    previousMailboxId?: string,
    emit?: CommandContext['emit'],
  ): Result<readonly MailboxHint[], AppError>;
}

export interface ProfileOptions {
  /** Returns local principal DID + current Account pseudonym. */
  readonly localAccount?: () => { readonly did: string; readonly pseudonym: string } | undefined;
  /** F11.S01.M01 StatementPublisherPort (preferred signing/storage path per T23). */
  readonly statementPublisher?: ProfileStatementPublisherPort;
  /** Direct device signer fallback when statementPublisher is not wired. */
  readonly deviceSigner?: () => { readonly publicKey: string; readonly sign: (bytes: Uint8Array) => Promise<Uint8Array> | Uint8Array } | undefined;
  /** F07.S02.M01 KeyStatusPort for verifying received profiles. */
  readonly keyStatus?: KeyStatusPort;
  /** F10.S01.M01 ConsentCheckPort for federation_publish per relay. */
  readonly consent?: ConsentCheckPort;
  /** Optional last publicCell received from discovery.location.updated (V03). */
  readonly lastLocationPublicCell?: () => string | undefined;
  /** Optional custom F06.S02.M01 assertPublicCell hook. */
  readonly checkPublicCell?: (cell: string) => Result<string, AppError>;
}

function listAll<T>(
  repo: { query(q?: { readonly limit?: number; readonly cursor?: string }): Result<{ readonly items: readonly StoredRecord<T>[]; readonly nextCursor?: string }, AppError> },
): StoredRecord<T>[] {
  const out: StoredRecord<T>[] = [];
  let cursor: string | undefined;
  for (;;) {
    const page = repo.query({ limit: 500, ...(cursor ? { cursor } : {}) });
    if (!page.ok) break;
    out.push(...page.value.items);
    if (!page.value.nextCursor) break;
    cursor = page.value.nextCursor;
  }
  return out;
}

/** Filters a Profile's fields according to the viewer perspective ('stranger' | 'contact' | 'owner'). */
export function filterProfileForViewer(
  profile: ProfileData,
  viewerContext: 'stranger' | 'contact' | 'owner',
): Partial<ProfileData> & { readonly did: string; readonly displayPseudonym: string; readonly seq: number; readonly status: ProfileData['status'] } {
  const allow = (vis: FieldVisibility): boolean => {
    if (viewerContext === 'owner') return true;
    if (viewerContext === 'contact') return vis === 'public' || vis === 'contacts';
    return vis === 'public';
  };
  return {
    did: profile.did,
    origin: profile.origin,
    seq: profile.seq,
    displayPseudonym: profile.displayPseudonym,
    status: profile.status,
    ...(profile.bio !== undefined && allow(profile.visibility.bio) ? { bio: profile.bio } : {}),
    ...(profile.avatar !== undefined && allow(profile.visibility.avatar) ? { avatar: profile.avatar } : {}),
    ...(profile.languages !== undefined && allow(profile.visibility.languages) ? { languages: profile.languages } : {}),
    ...(profile.regionCell !== undefined && allow(profile.visibility.region) ? { regionCell: profile.regionCell } : {}),
    ...(profile.mailboxes !== undefined && allow(profile.visibility.mailboxes) ? { mailboxes: profile.mailboxes } : {}),
    ...(viewerContext === 'owner'
      ? { visibility: profile.visibility, fieldClasses: profile.fieldClasses, ...(profile.publishState ? { publishState: profile.publishState } : {}) }
      : {}),
  };
}

/** True when either (didA blocked didB) OR (didB blocked didA) is active in this vault. */
export function isBlockedEitherIn(tx: ReadScope, didA: string, didB: string): boolean {
  if (didA === didB) return false;
  const repo = tx.repo(blockEntryRepo);
  const ab = repo.query({ where: { pair: `${didA}|${didB}` }, limit: 10 });
  if (ab.ok && ab.value.items.some(b => b.data.status === 'active')) return true;
  const ba = repo.query({ where: { pair: `${didB}|${didA}` }, limit: 10 });
  if (ba.ok && ba.value.items.some(b => b.data.status === 'active')) return true;
  return false;
}

/** Filters out any DID actively blocked in this vault (input capped at 500 DIDs per spec). */
export function filterBlockedIn(tx: ReadScope, dids: readonly string[], localPrincipalDid?: string): readonly string[] {
  const capped = dids.slice(0, MAX_FILTER_BLOCKED);
  const repo = tx.repo(blockEntryRepo);
  const active = repo.query({ where: { status: 'active' }, limit: 500 });
  if (!active.ok || active.value.items.length === 0) return capped;
  const blockedSet = new Set<string>();
  for (const rec of active.value.items) {
    if (!localPrincipalDid || rec.data.blockerDid === localPrincipalDid) {
      blockedSet.add(rec.data.blockedDid);
    }
    if (localPrincipalDid && rec.data.blockedDid === localPrincipalDid) {
      blockedSet.add(rec.data.blockerDid);
    }
  }
  return capped.filter(d => !blockedSet.has(d));
}

function getOwnProfileRecord(tx: ReadScope, did: string): StoredRecord<ProfileData> | undefined {
  const res = tx.repo(profileRepo).query({ where: { didOrigin: `${did}|own` }, limit: 1 });
  return res.ok ? res.value.items[0] : undefined;
}

function getReceivedProfileRecord(tx: ReadScope, did: string): StoredRecord<ProfileData> | undefined {
  const res = tx.repo(profileRepo).query({ where: { didOrigin: `${did}|received` }, limit: 1 });
  return res.ok ? res.value.items[0] : undefined;
}

/**
 * Applies a tombstone to a received profile:
 * - Only a tombstone whose author equals Profile.did deletes the received profile.
 * - A tombstone authored by an origin relay drops only that relay from provenance and keeps the profile active.
 */
export function applyProfileTombstone(
  tx: WriteScope,
  params: { readonly targetDid: string; readonly tombstoneAuthorDid: string; readonly originRelay?: string; readonly nowIso: string },
): Result<{ readonly deleted: boolean }, AppError> {
  const rec = getReceivedProfileRecord(tx, params.targetDid);
  if (!rec) return ok({ deleted: false });
  if (params.tombstoneAuthorDid === params.targetDid) {
    const saved = tx.repo(profileRepo).put(
      rec.id,
      {
        did: rec.data.did,
        origin: 'received',
        seq: rec.data.seq,
        displayPseudonym: rec.data.displayPseudonym,
        visibility: rec.data.visibility,
        fieldClasses: rec.data.fieldClasses,
        status: 'deleted',
        createdAt: rec.data.createdAt,
        updatedAt: params.nowIso,
      },
      { expectedRevision: rec.revision },
    );
    return saved.ok ? ok({ deleted: true }) : saved;
  }
  // Relay-signed tombstone only updates provenance
  if (params.originRelay && rec.data.provenance) {
    const notServed = new Set(rec.data.provenance.notServedBy ?? []);
    notServed.add(params.originRelay);
    const saved = tx.repo(profileRepo).put(
      rec.id,
      {
        ...rec.data,
        provenance: {
          ...rec.data.provenance,
          ...(rec.data.provenance.originRelay === params.originRelay ? {} : { originRelay: rec.data.provenance.originRelay }),
          via: rec.data.provenance.via.filter(v => v !== params.originRelay),
          notServedBy: [...notServed],
        },
        updatedAt: params.nowIso,
      },
      { expectedRevision: rec.revision },
    );
    return saved.ok ? ok({ deleted: false }) : saved;
  }
  return ok({ deleted: false });
}

export function profileDefinitions(options: ProfileOptions = {}) {
  const checkCell = options.checkPublicCell ?? assertPublicCell;

  function ensureOwnProfile(
    ctx: Pick<CommandContext, 'tx' | 'clock' | 'ids'>,
    did: string,
    pseudonym: string,
  ): Result<StoredRecord<ProfileData>, AppError> {
    const existing = getOwnProfileRecord(ctx.tx, did);
    if (existing) return ok(existing);
    const nowIso = ctx.clock.iso();
    const id = ctx.ids.next();
    return ctx.tx.repo(profileRepo).put(
      id,
      {
        did,
        origin: 'own',
        seq: 0,
        displayPseudonym: pseudonym,
        visibility: DEFAULT_PROFILE_VISIBILITY,
        fieldClasses: fieldClassesForVisibility(DEFAULT_PROFILE_VISIBILITY),
        publishState: 'never',
        status: 'active',
        createdAt: nowIso,
        updatedAt: nowIso,
      },
      { expectedRevision: 0 },
    );
  }

  const updateProfile = defineCommand({
    name: 'identity.profile.update',
    module: PROFILES_MODULE,
    capability: 'identity.profile.write_own',
    idempotent: true,
    surface: 'vault',
    auth: 'required',
    input: z.strictObject({
      bio: z.string().max(2048).optional(),
      avatar: z.unknown().optional(),
      avatarBytes: z.instanceof(Uint8Array).optional(),
      languages: z.array(z.string().max(32)).max(16).optional(),
      regionCell: z.string().max(32).nullable().optional(),
      visibility: profileVisibilitySchema.partial().optional(),
      expectedRevision: z.int().min(0),
    }),
    handler(ctx, input) {
      if (ctx.actor.kind === 'anonymous') return err(appError('UNAUTHENTICATED'));
      const own = options.localAccount?.();
      const did = own?.did ?? ctx.actor.id;
      const pseudonym = own?.pseudonym ?? 'Member';

      let existing = getOwnProfileRecord(ctx.tx, did);
      if (!existing && input.expectedRevision === 0) {
        const created = ensureOwnProfile(ctx, did, pseudonym);
        if (!created.ok) return created;
        existing = created.value;
      }
      if (!existing) return err(appError('NOT_FOUND'));
      if (input.expectedRevision !== 0 && existing.revision !== input.expectedRevision) {
        return err(appError('CONFLICT_REVISION', { params: { currentRevision: existing.revision } }));
      }

      const changedFields: string[] = [];
      let nextBio = existing.data.bio;
      let nextAvatar = existing.data.avatar;
      let nextLanguages = existing.data.languages;
      let nextRegionCell = existing.data.regionCell;
      let nextVisibility: ProfileVisibility = existing.data.visibility;

      if (input.bio !== undefined) {
        const clean = sanitizeBio(input.bio);
        if (!clean.ok) return clean;
        nextBio = clean.value;
        changedFields.push('bio');
      }
      if (input.avatar !== undefined) {
        const validAv = validateProfileAvatar(input.avatar, input.avatarBytes);
        if (!validAv.ok) return validAv;
        nextAvatar = validAv.value;
        changedFields.push('avatar');
      }
      if (input.languages !== undefined) {
        const validLangs = validateLanguages(input.languages);
        if (!validLangs.ok) return validLangs;
        nextLanguages = [...validLangs.value];
        changedFields.push('languages');
      }
      if (input.regionCell !== undefined) {
        if (input.regionCell === null) {
          nextRegionCell = undefined;
          changedFields.push('region');
        } else {
          const validCell = checkCell(input.regionCell);
          if (!validCell.ok) return validCell;
          const expectedCell = options.lastLocationPublicCell?.();
          if (expectedCell !== undefined && validCell.value !== expectedCell) {
            return err(profileErrors.make('IDENTITY_REGION_INVALID'));
          }
          nextRegionCell = validCell.value;
          changedFields.push('region');
        }
      }
      if (input.visibility !== undefined) {
        nextVisibility = { ...existing.data.visibility, ...input.visibility };
        changedFields.push('visibility');
      }

      const nowIso = ctx.clock.iso();
      const saved = ctx.tx.repo(profileRepo).put(
        existing.id,
        {
          ...existing.data,
          displayPseudonym: pseudonym,
          ...(nextBio !== undefined ? { bio: nextBio } : {}),
          ...(nextAvatar !== undefined ? { avatar: nextAvatar } : {}),
          ...(nextLanguages !== undefined ? { languages: nextLanguages } : {}),
          ...(nextRegionCell !== undefined ? { regionCell: nextRegionCell } : {}),
          visibility: nextVisibility,
          fieldClasses: fieldClassesForVisibility(nextVisibility),
          updatedAt: nowIso,
        },
        { expectedRevision: existing.revision },
      );
      if (!saved.ok) return saved;

      ctx.emit(profileUpdatedEvent, {
        aggregate: { type: 'identity.profile', id: existing.id },
        revision: saved.value.revision,
        payload: {
          did,
          origin: 'own',
          seq: saved.value.data.seq,
          changedFields,
        },
      });

      return ok({ profileId: existing.id, revision: saved.value.revision });
    },
  });

  const publishProfile = defineCommand({
    name: 'identity.profile.publish',
    module: PROFILES_MODULE,
    capability: 'identity.profile.publish_own',
    idempotent: true,
    surface: 'vault',
    auth: 'required',
    deliveryEligible: true,
    input: z.strictObject({
      audience: z.enum(['public', 'contacts']),
      targetRelays: z.array(z.string().min(1).max(255)).max(16).optional(),
      threadIds: z.array(uuidv7String()).max(32).optional(),
      expectedRevision: z.int().min(1),
    }),
    async handler(ctx, input) {
      if (ctx.actor.kind === 'anonymous') return err(appError('UNAUTHENTICATED'));
      const own = options.localAccount?.();
      const did = own?.did ?? ctx.actor.id;
      const rec = getOwnProfileRecord(ctx.tx, did);
      if (!rec) return err(appError('NOT_FOUND'));
      if (rec.revision !== input.expectedRevision) {
        return err(appError('CONFLICT_REVISION', { params: { currentRevision: rec.revision } }));
      }
      if (input.audience === 'contacts' && (!input.threadIds || input.threadIds.length === 0)) {
        return err(appError('VALIDATION_FAILED'));
      }
      if (rec.data.regionCell && !checkCell(rec.data.regionCell).ok) {
        return err(profileErrors.make('IDENTITY_REGION_INVALID'));
      }

      // V09: Check federation_publish consent per target relay for public publish
      const targetRelays = input.targetRelays ?? [];
      const consentedRelays: string[] = [];
      const skippedRelays: string[] = [];
      if (input.audience === 'public') {
        for (const relayId of targetRelays) {
          const granted = options.consent ? await options.consent.isGranted('federation_publish', relayId) : true;
          if (granted) consentedRelays.push(relayId);
          else skippedRelays.push(relayId);
        }
        if (targetRelays.length > 0 && consentedRelays.length === 0) {
          return err(appError('PRECONDITION_FAILED'));
        }
      }

      // Compose statement payload strictly honoring per-field visibility
      const allow = (vis: FieldVisibility): boolean =>
        input.audience === 'public' ? vis === 'public' : vis === 'public' || vis === 'contacts';

      const payload: ProfileStatementPayload = {
        did,
        displayPseudonym: rec.data.displayPseudonym,
        ...(rec.data.bio !== undefined && allow(rec.data.visibility.bio) ? { bio: rec.data.bio } : {}),
        ...(rec.data.avatar !== undefined && allow(rec.data.visibility.avatar) ? { avatar: rec.data.avatar } : {}),
        ...(rec.data.languages !== undefined && allow(rec.data.visibility.languages) ? { languages: rec.data.languages } : {}),
        ...(rec.data.regionCell !== undefined && allow(rec.data.visibility.region) ? { regionCell: rec.data.regionCell } : {}),
        ...(rec.data.mailboxes !== undefined && allow(rec.data.visibility.mailboxes) ? { mailboxes: rec.data.mailboxes } : {}),
      };

      const nowIso = ctx.clock.iso();
      let seq: number;
      let cid: string;
      let statement: unknown;
      let signerKey: string | undefined;
      let sig: string | undefined;

      if (options.statementPublisher) {
        const pub = await options.statementPublisher.publish({
          type: PROFILE_SCHEMA,
          audience: input.audience === 'public' ? 'public' : 'participants',
          payload,
          sourceRecordId: rec.id,
          ...(consentedRelays.length > 0 ? { destinationRelays: consentedRelays } : {}),
        });
        if (!pub.ok) return pub;
        seq = pub.value.seq;
        cid = pub.value.cid;
        statement = pub.value.envelope;
      } else {
        const signer = options.deviceSigner?.();
        if (!signer) return err(appError('FORBIDDEN'));
        seq = rec.data.seq + 1;
        const env = await signProfileEnvelope({
          authorDid: did,
          signerKeyPublic: signer.publicKey,
          sign: signer.sign,
          createdAt: nowIso,
          seq,
          prev: rec.data.cid ?? null,
          audience: input.audience === 'public' ? 'public' : 'participants',
          payload,
        });
        if (encoder.encode(JSON.stringify(env)).length > MAX_PROFILE_STATEMENT_BYTES) {
          return err(appError('VALIDATION_FAILED'));
        }
        cid = env.cid;
        statement = env;
        signerKey = signer.publicKey;
        sig = env.sig;
        for (const relayId of consentedRelays) {
          ctx.tx.sync.enqueue(relayId, env);
        }
      }

      const saved = ctx.tx.repo(profileRepo).put(
        rec.id,
        {
          ...rec.data,
          seq,
          cid,
          ...(signerKey ? { signerKey } : {}),
          ...(sig ? { sig } : {}),
          publishState: input.audience === 'public' ? 'published' : rec.data.publishState ?? 'never',
          ...(consentedRelays.length > 0
            ? { publishedRelays: [...new Set([...(rec.data.publishedRelays ?? []), ...consentedRelays])] }
            : {}),
          syncState: 'local_committed',
          updatedAt: nowIso,
        },
        { expectedRevision: input.expectedRevision },
      );
      if (!saved.ok) return saved;

      ctx.emit(profileUpdatedEvent, {
        aggregate: { type: 'identity.profile', id: rec.id },
        revision: saved.value.revision,
        payload: {
          did,
          origin: 'own',
          seq,
          changedFields: ['published'],
        },
      });

      return ok({
        profileId: rec.id,
        seq,
        cid,
        statement,
        syncState: 'local_committed' as const,
        skippedRelays,
      });
    },
  });

  const unpublishProfile = defineCommand({
    name: 'identity.profile.unpublish',
    module: PROFILES_MODULE,
    capability: 'identity.profile.unpublish_own',
    idempotent: true,
    surface: 'vault',
    auth: 'required',
    deliveryEligible: true,
    input: z.strictObject({
      targetRelays: z.array(z.string().min(1).max(255)).max(16).optional(),
      expectedRevision: z.int().min(1),
    }),
    async handler(ctx, input) {
      if (ctx.actor.kind === 'anonymous') return err(appError('UNAUTHENTICATED'));
      const own = options.localAccount?.();
      const did = own?.did ?? ctx.actor.id;
      const rec = getOwnProfileRecord(ctx.tx, did);
      if (!rec) return err(appError('NOT_FOUND'));
      if (rec.revision !== input.expectedRevision) {
        return err(appError('CONFLICT_REVISION', { params: { currentRevision: rec.revision } }));
      }
      if (rec.data.publishState === 'withdrawn' && rec.data.tombstone) {
        const relays = input.targetRelays ?? rec.data.publishedRelays ?? [];
        return ok({
          profileId: rec.id,
          revision: rec.revision,
          tombstone: rec.data.tombstone,
          syncStates: relays.map(relayId => ({ relayId, syncState: 'local_committed' as const })),
        });
      }
      if (rec.data.publishState !== 'published' || !rec.data.cid) {
        return err(appError('CONFLICT_STATE'));
      }

      const targetRelays = input.targetRelays ?? rec.data.publishedRelays ?? [];
      const nowIso = ctx.clock.iso();
      let tombstone: unknown;

      if (options.statementPublisher) {
        const res = await options.statementPublisher.issueTombstone({
          targetCid: rec.data.cid,
          reason: 'withdrawn',
          audience: 'public',
          sourceRecordId: rec.id,
          ...(targetRelays.length > 0 ? { destinationRelays: targetRelays } : {}),
        });
        if (!res.ok) return res;
        tombstone = res.value.envelope;
      } else {
        const signer = options.deviceSigner?.();
        if (!signer) return err(appError('FORBIDDEN'));
        const env = await signTombstoneEnvelope({
          authorDid: did,
          signerKeyPublic: signer.publicKey,
          sign: signer.sign,
          createdAt: nowIso,
          seq: rec.data.seq + 1,
          prev: rec.data.cid,
          targetCid: rec.data.cid,
          reason: 'withdrawn',
        });
        tombstone = env;
        for (const relayId of targetRelays) {
          ctx.tx.sync.enqueue(relayId, env);
        }
      }

      const parsedTombstone = tombstoneEnvelopeSchema.safeParse(tombstone);
      const saved = ctx.tx.repo(profileRepo).put(
        rec.id,
        {
          ...rec.data,
          publishState: 'withdrawn',
          ...(parsedTombstone.success ? { tombstone: parsedTombstone.data } : {}),
          syncState: 'local_committed',
          updatedAt: nowIso,
        },
        { expectedRevision: input.expectedRevision },
      );
      if (!saved.ok) return saved;

      ctx.emit(profileUpdatedEvent, {
        aggregate: { type: 'identity.profile', id: rec.id },
        revision: saved.value.revision,
        payload: {
          did,
          origin: 'own',
          seq: saved.value.data.seq,
          changedFields: ['withdrawn'],
        },
      });

      return ok({
        profileId: rec.id,
        revision: saved.value.revision,
        tombstone,
        syncStates: targetRelays.map(relayId => ({ relayId, syncState: 'local_committed' as const })),
      });
    },
  });

  const receiveProfile = defineCommand({
    name: 'identity.profile.receive',
    module: PROFILES_MODULE,
    capability: 'identity.profile.receive',
    idempotent: true,
    surface: 'vault',
    auth: 'required',
    input: z.strictObject({
      statement: z.unknown(),
      provenance: z.strictObject({
        originRelay: z.string().max(255).optional(),
        via: z.array(z.string().max(255)).max(32).default([]),
        receivedAt: timestamp(),
      }),
    }),
    async handler(ctx, input): Promise<Result<{ readonly profileId: string; readonly seq: number; readonly status: 'active' | 'hidden' | 'deleted' }, AppError>> {
      const own = options.localAccount?.();
      const rawAuthor =
        input.statement && typeof input.statement === 'object' && 'author' in input.statement && typeof (input.statement as { author?: unknown }).author === 'string'
          ? (input.statement as { author: string }).author
          : undefined;

      // Silent drop for blocked DIDs — sender receives no error revealing the block
      if (rawAuthor && own && isBlockedEitherIn(ctx.tx, own.did, rawAuthor)) {
        return ok({ profileId: '', seq: 0, status: 'deleted' });
      }

      const nowIso = ctx.clock.iso();
      const verified = await verifyProfileEnvelope(input.statement, {
        ...(options.keyStatus ? { keyStatus: options.keyStatus } : {}),
        nowIso,
      });
      if (!verified.ok) return verified;
      const env = verified.value;

      // Validate displayPseudonym
      if (!validatePseudonym(env.payload.displayPseudonym).ok) {
        return err(profileErrors.make('IDENTITY_PROFILE_INVALID'));
      }

      const existing = getReceivedProfileRecord(ctx.tx, env.author);
      if (existing) {
        if (existing.data.cid === env.cid) {
          return ok({ profileId: existing.id, seq: existing.data.seq, status: existing.data.status });
        }
        if (env.seq <= existing.data.seq) {
          return err(profileErrors.make('IDENTITY_PROFILE_INVALID'));
        }
      }

      const vis: ProfileVisibility =
        env.ext.audience === 'public'
          ? { bio: 'public', avatar: 'public', languages: 'public', region: 'public', mailboxes: 'public' }
          : { bio: 'contacts', avatar: 'contacts', languages: 'contacts', region: 'contacts', mailboxes: 'contacts' };

      const profileId = existing?.id ?? ctx.ids.next();
      const saved = ctx.tx.repo(profileRepo).put(
        profileId,
        {
          did: env.author,
          origin: 'received',
          seq: env.seq,
          displayPseudonym: env.payload.displayPseudonym,
          ...(env.payload.bio !== undefined ? { bio: env.payload.bio } : {}),
          ...(env.payload.avatar !== undefined ? { avatar: env.payload.avatar } : {}),
          ...(env.payload.languages !== undefined ? { languages: env.payload.languages } : {}),
          ...(env.payload.regionCell !== undefined ? { regionCell: env.payload.regionCell } : {}),
          ...(env.payload.mailboxes !== undefined ? { mailboxes: env.payload.mailboxes } : {}),
          visibility: vis,
          fieldClasses: fieldClassesForVisibility(vis),
          cid: env.cid,
          signerKey: env.ext.signerKey,
          firstSeenAt: nowIso,
          sig: env.sig,
          provenance: {
            ...(input.provenance.originRelay ? { originRelay: input.provenance.originRelay } : {}),
            via: [...input.provenance.via],
            receivedAt: input.provenance.receivedAt,
            verifiedAt: nowIso,
          },
          status: existing?.data.status === 'hidden' ? 'hidden' : 'active',
          createdAt: existing?.data.createdAt ?? nowIso,
          updatedAt: nowIso,
        },
        { expectedRevision: existing?.revision ?? 0 },
      );
      if (!saved.ok) return saved;

      ctx.emit(profileUpdatedEvent, {
        aggregate: { type: 'identity.profile', id: profileId },
        revision: saved.value.revision,
        federated: { author: env.author, sig: env.sig },
        payload: {
          did: env.author,
          origin: 'received',
          seq: env.seq,
          changedFields: ['received'],
        },
      });

      return ok({ profileId, seq: env.seq, status: saved.value.data.status });
    },
  });

  const addBlock = defineCommand({
    name: 'identity.block.add',
    module: PROFILES_MODULE,
    capability: 'identity.block_entry.write_own',
    idempotent: true,
    surface: 'vault',
    auth: 'required',
    input: z.strictObject({
      blockedDid: z.string().min(1).max(128),
      note: boundedString({ min: 0, max: MAX_BLOCK_NOTE_CODE_POINTS }).optional(),
    }),
    handler(ctx, input) {
      if (ctx.actor.kind === 'anonymous') return err(appError('UNAUTHENTICATED'));
      if (!isDecodableDid(input.blockedDid)) return err(appError('VALIDATION_FAILED'));
      const blockerDid = options.localAccount?.()?.did ?? ctx.actor.id;
      if (blockerDid === input.blockedDid) return err(appError('VALIDATION_FAILED'));

      const repo = ctx.tx.repo(blockEntryRepo);
      const existingPair = repo.query({ where: { pair: `${blockerDid}|${input.blockedDid}` }, limit: 10 });
      if (existingPair.ok) {
        const active = existingPair.value.items.find(b => b.data.status === 'active');
        if (active) {
          return ok({ blockId: active.id, revision: active.revision });
        }
      }

      // V05: max 1000 active blocks
      const allBlocks = listAll(repo).filter(b => b.data.blockerDid === blockerDid && b.data.status === 'active');
      if (allBlocks.length >= MAX_ACTIVE_BLOCKS) {
        return err(profileErrors.make('IDENTITY_BLOCK_LIMIT'));
      }

      const nowIso = ctx.clock.iso();
      const blockId = ctx.ids.next();
      const saved = repo.put(
        blockId,
        {
          blockerDid,
          blockedDid: input.blockedDid,
          ...(input.note !== undefined ? { note: input.note } : {}),
          status: 'active',
          createdAt: nowIso,
          updatedAt: nowIso,
        },
        { expectedRevision: 0 },
      );
      if (!saved.ok) return saved;

      ctx.emit(blockAddedEvent, {
        aggregate: { type: 'identity.block_entry', id: blockId },
        revision: saved.value.revision,
        payload: { blockId, blockerDid, blockedDid: input.blockedDid },
      });

      return ok({ blockId, revision: saved.value.revision });
    },
  });

  const removeBlock = defineCommand({
    name: 'identity.block.remove',
    module: PROFILES_MODULE,
    capability: 'identity.block_entry.write_own',
    idempotent: true,
    surface: 'vault',
    auth: 'required',
    input: z.strictObject({
      blockId: uuidv7String(),
      expectedRevision: z.int().min(1),
    }),
    handler(ctx, input) {
      if (ctx.actor.kind === 'anonymous') return err(appError('UNAUTHENTICATED'));
      const blockerDid = options.localAccount?.()?.did ?? ctx.actor.id;
      const repo = ctx.tx.repo(blockEntryRepo);
      const rec = repo.get(input.blockId);
      if (!rec || rec.data.blockerDid !== blockerDid) return err(appError('NOT_FOUND'));
      if (rec.revision !== input.expectedRevision) {
        return err(appError('CONFLICT_REVISION', { params: { currentRevision: rec.revision } }));
      }
      if (rec.data.status !== 'active') return err(appError('CONFLICT_STATE'));

      const nowIso = ctx.clock.iso();
      const saved = repo.put(
        rec.id,
        { ...rec.data, status: 'removed', removedAt: nowIso, updatedAt: nowIso },
        { expectedRevision: input.expectedRevision },
      );
      if (!saved.ok) return saved;

      ctx.emit(blockRemovedEvent, {
        aggregate: { type: 'identity.block_entry', id: rec.id },
        revision: saved.value.revision,
        payload: { blockId: rec.id, blockerDid, blockedDid: rec.data.blockedDid },
      });

      return ok({ blockId: rec.id, revision: saved.value.revision });
    },
  });

  const getProfile = defineQuery({
    name: 'identity.profile.get',
    module: PROFILES_MODULE,
    capability: 'identity.profile.read_view',
    surface: 'both',
    auth: 'public',
    input: z.strictObject({
      did: decodableDid(),
      viewerContext: z.enum(['stranger', 'contact', 'owner']).optional(),
    }),
    handler(ctx, input) {
      const own = options.localAccount?.();
      const callerDid = ctx.actor.kind === 'anonymous' ? undefined : ctx.actor.id;
      const isSelf = (own?.did ?? callerDid) === input.did;
      const rec = isSelf
        ? getOwnProfileRecord(ctx.tx, input.did) ?? getReceivedProfileRecord(ctx.tx, input.did)
        : getReceivedProfileRecord(ctx.tx, input.did) ?? getOwnProfileRecord(ctx.tx, input.did);
      if (!rec || rec.data.status === 'deleted') return err(appError('NOT_FOUND'));

      const effectiveViewer: 'stranger' | 'contact' | 'owner' =
        input.viewerContext === 'owner' && !isSelf
          ? 'stranger'
          : input.viewerContext ?? (isSelf ? 'owner' : 'stranger');

      const blockedByMe = own ? isBlockedEitherIn(ctx.tx, own.did, input.did) : false;

      return ok({
        profile: {
          id: rec.id,
          revision: rec.revision,
          ...filterProfileForViewer(rec.data, effectiveViewer),
        },
        ...(rec.data.provenance ? { provenance: rec.data.provenance } : {}),
        blockedByMe,
      });
    },
  });

  const listBlocks = defineQuery({
    name: 'identity.block.list',
    module: PROFILES_MODULE,
    capability: 'identity.block_entry.read_own',
    surface: 'vault',
    auth: 'required',
    input: z.strictObject({
      cursor: z.string().max(256).optional(),
      limit: z.int().min(1).max(100).optional(),
    }),
    handler(ctx, input) {
      if (ctx.actor.kind === 'anonymous') return err(appError('UNAUTHENTICATED'));
      const blockerDid = options.localAccount?.()?.did ?? ctx.actor.id;
      const page = ctx.tx.repo(blockEntryRepo).query({
        where: { blockerStatus: `${blockerDid}|active` },
        limit: input.limit ?? 50,
        ...(input.cursor ? { cursor: input.cursor } : {}),
      });
      if (!page.ok) return page;
      return ok({
        items: page.value.items.map(r => ({
          id: r.id,
          tenantId: r.tenantId,
          revision: r.revision,
          ...r.data,
        })),
        ...(page.value.nextCursor ? { nextCursor: page.value.nextCursor } : {}),
      });
    },
  });

  const mailboxHintPort: MailboxHintPort = {
    set(tx, relayId, mailboxId, previousMailboxId, emit) {
      if (!MAILBOX_ID_RE.test(mailboxId)) return err(appError('VALIDATION_FAILED'));
      const own = options.localAccount?.();
      if (!own) return err(appError('NOT_FOUND'));
      const rec = getOwnProfileRecord(tx, own.did);
      if (!rec) return err(appError('NOT_FOUND'));

      const existing = [...(rec.data.mailboxes ?? [])].filter(
        m => !(m.relayId === relayId && (previousMailboxId ? m.mailboxId === previousMailboxId : true)),
      );
      if (existing.length >= MAX_MAILBOXES) return err(appError('VALIDATION_FAILED'));
      const next: MailboxHint[] = [...existing, { relayId, mailboxId }];
      const saved = tx.repo(profileRepo).put(
        rec.id,
        { ...rec.data, mailboxes: next, updatedAt: new Date().toISOString() },
        { expectedRevision: rec.revision },
      );
      if (!saved.ok) return saved;
      emit?.(profileUpdatedEvent, {
        aggregate: { type: 'identity.profile', id: rec.id },
        revision: saved.value.revision,
        payload: { did: own.did, origin: 'own', seq: saved.value.data.seq, changedFields: ['mailboxes'] },
      });
      return ok(next);
    },
  };

  function blockPort(txProvider: () => ReadScope): BlockPort {
    return {
      isBlockedEither: (a, b) => isBlockedEitherIn(txProvider(), a, b),
      filterBlocked: dids => filterBlockedIn(txProvider(), dids, options.localAccount?.()?.did),
    };
  }

  function blockFilterPort(txProvider: () => ReadScope): BlockFilterPort {
    return {
      isBlocked: did => {
        const own = options.localAccount?.();
        return own ? isBlockedEitherIn(txProvider(), own.did, did) : false;
      },
    };
  }

  return {
    updateProfile,
    publishProfile,
    unpublishProfile,
    receiveProfile,
    addBlock,
    removeBlock,
    getProfile,
    listBlocks,
    mailboxHintPort,
    blockPort,
    blockFilterPort,
    all: [
      updateProfile,
      publishProfile,
      unpublishProfile,
      receiveProfile,
      addBlock,
      removeBlock,
      getProfile,
      listBlocks,
    ] as const,
  };
}
