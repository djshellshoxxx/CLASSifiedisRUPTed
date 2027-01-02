// F07.S03.M02 Signed trust attestations, endorsements, cosigned same_owner linkage, relay key checks, and evidence bundles.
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
  ok,
  timestamp,
  uuidv7String,
  z,
  type Actor,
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
import {
  fingerprintOf,
  formatFingerprint,
  type ConsentCheckPort,
} from '../../accounts/pseudonyms/index.ts';
import type { KeyStatusPort, SameOwnerLinkPort } from '../../profiles/portable/index.ts';
import type { BlockPort, ProfileStatementPublisherPort } from '../../profiles/profiles/index.ts';

export const EVIDENCE_MODULE = 'F07.S03.M02';
export const ATTESTATION_SCHEMA = 'classrup.identity.attestation/v1';
export const ATTESTATION_REVOCATION_SCHEMA = 'classrup.identity.attestation_revocation/v1';
export const ATTESTATION_ENDORSEMENT_SCHEMA = 'classrup.identity.attestation_endorsement/v1';
export const ATTESTATION_BUNDLE_SCHEMA = 'classrup.identity.evidence_bundle/v1';

export const ATTESTATION_PREFIX = 'classrup-attestation:v1';
export const ATTESTATION_COSIGN_PREFIX = 'classrup-attestation-cosign:v1';
export const ATTESTATION_ENDORSEMENT_PREFIX = 'classrup-attestation-endorsement:v1';

export const ATTESTATION_KINDS = [
  'self_claim',
  'peer_met_in_person',
  'relay_email_check',
  'third_party',
  'same_owner',
] as const;
export type AttestationKind = (typeof ATTESTATION_KINDS)[number];

export const ATTESTATION_MAX_VALIDITY_DAYS: Readonly<Record<AttestationKind, number>> = Object.freeze({
  self_claim: 365,
  peer_met_in_person: 180,
  relay_email_check: 365,
  third_party: 365,
  same_owner: 365,
});

export const RESERVED_SELF_CLAIM_WORDS = [
  'verified',
  'official',
  'certified',
  'government',
  'police',
] as const;

export const ASSERTION_HONESTY_NOTE = 'this shows they said so';
export const MAX_ATTESTATION_BYTES = 4_096;
export const MAX_LABEL_CODE_POINTS = 80;
export const MAX_CHECK_NOTE_CODE_POINTS = 140;
export const MAX_ISSUED_PER_24H = 10;
export const MAX_RELAY_ISSUED_PER_24H = 100;
export const MAX_DISPLAYED_PER_SUBJECT = 20;

export const evidenceErrors = defineErrors({
  IDENTITY_ATTESTATION_SIGNATURE_INVALID: { status: 422, retryable: false },
  IDENTITY_ATTESTATION_KIND_INVALID: { status: 422, retryable: false },
});

const encoder = new TextEncoder();
const B64_32_RE = /^[A-Za-z0-9_-]{43}$/;
const B64_64_RE = /^[A-Za-z0-9_-]{86}$/;
const CID_RE = /^sha256-[A-Za-z0-9_-]{43}$/;
const CLAIM_KEY_RE = /^(?:[a-z][a-z0-9_]{0,39}|custom:[a-z0-9][a-z0-9_-]{0,32})$/;
const LINK_RE = /(?:https?:\/\/|www\.|[a-z0-9-]+\.(?:com|org|net|io|co|gov|edu|app|dev|xyz)\b)/i;
const SCHEME_LINK_RE = /(?:https?:\/\/|ftp:\/\/|mailto:|javascript:|www\.)/i;
const EMAIL_RE = /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/;
const CONTROL_CHARS_RE = /[\u0000-\u001F\u007F-\u009F]/;

/** Blinded context reference so raw meetup/deal IDs never leak in public attestations or endorsements (V10). */
export function blindedContextRef(id: string, issuerDid: string, subjectDid: string): string {
  return sha256Base64url(encoder.encode(jcs({ id, issuerDid, subjectDid })));
}

/** True when free text looks like it contains an email address (rejected for relay check notes; no KYC/contact storage). */
export function containsEmailLikeString(text: string): boolean {
  return EMAIL_RE.test(text);
}

/** V03: plain text 1..80 code points, no links, no reserved official words for self_claim. */
export function validateAttestationLabel(kind: AttestationKind, rawLabel: string): Result<string, AppError> {
  if (typeof rawLabel !== 'string' || CONTROL_CHARS_RE.test(rawLabel)) {
    return err(appError('VALIDATION_FAILED'));
  }
  const label = rawLabel.normalize('NFC').trim();
  const len = codePointLength(label);
  if (len < 1 || len > MAX_LABEL_CODE_POINTS) {
    return err(appError('VALIDATION_FAILED'));
  }
  if (kind === 'relay_email_check' ? SCHEME_LINK_RE.test(label) : LINK_RE.test(label)) {
    return err(appError('VALIDATION_FAILED'));
  }
  if (kind === 'self_claim') {
    const lower = label.toLowerCase();
    for (const word of RESERVED_SELF_CLAIM_WORDS) {
      if (new RegExp(`\\b${word}\\b`, 'i').test(lower)) {
        return err(appError('VALIDATION_FAILED'));
      }
    }
  }
  return ok(label);
}

function isValidHttpsOrigin(raw: string): boolean {
  try {
    const u = new URL(raw);
    return u.protocol === 'https:' && u.origin === raw;
  } catch {
    return false;
  }
}

export const attestationContextRefSchema = z.strictObject({
  type: z.enum(['meetup', 'deal']),
  blindedRef: z.string().regex(B64_32_RE),
  localEvidence: z.boolean(),
  rawId: uuidv7String().optional(),
});
export type AttestationContextRef = z.output<typeof attestationContextRefSchema>;

export const attestationCosignatureSchema = z.strictObject({
  did: decodableDid(),
  keyId: z.string().regex(B64_32_RE),
  sig: z.string().regex(B64_64_RE),
});
export type AttestationCosignature = z.output<typeof attestationCosignatureSchema>;

export const attestationPayloadSchema = z.strictObject({
  kind: z.enum(ATTESTATION_KINDS),
  subject: decodableDid(),
  issuer: decodableDid(),
  issuerRelayOrigin: z.string().min(8).max(255).optional(),
  claimKey: z.string().regex(CLAIM_KEY_RE),
  label: boundedString({ min: 1, max: MAX_LABEL_CODE_POINTS }),
  contextRef: attestationContextRefSchema.optional(),
  audience: z.enum(['subject_only', 'public']),
  claimedIssuedAt: timestamp(),
  claimedExpiresAt: timestamp(),
  cosignature: attestationCosignatureSchema.optional(),
});
export type AttestationPayload = z.output<typeof attestationPayloadSchema>;

export const attestationEnvelopeSchema = z.strictObject({
  v: z.literal(1),
  type: z.literal(ATTESTATION_SCHEMA),
  author: decodableDid(),
  createdAt: timestamp(),
  seq: z.int().min(1),
  prev: z.string().regex(CID_RE).nullable(),
  payload: attestationPayloadSchema,
  ext: z.strictObject({
    stream: z.string().min(1).max(64),
    audience: z.enum(['public', 'participants']),
    signerKey: z.string().regex(B64_32_RE),
  }),
  cid: z.string().regex(CID_RE),
  sig: z.string().regex(B64_64_RE),
});
export type AttestationEnvelope = z.output<typeof attestationEnvelopeSchema>;

export const attestationEndorsementEnvelopeSchema = z.strictObject({
  v: z.literal(1),
  type: z.literal(ATTESTATION_ENDORSEMENT_SCHEMA),
  author: decodableDid(),
  createdAt: timestamp(),
  seq: z.int().min(1),
  prev: z.string().regex(CID_RE).nullable(),
  payload: z.strictObject({
    attestationCid: z.string().regex(CID_RE),
    subject: decodableDid(),
    endorsementSig: z.string().regex(B64_64_RE),
    cosignature: attestationCosignatureSchema.optional(),
    publish: z.boolean(),
  }),
  ext: z.strictObject({
    stream: z.string().min(1).max(64),
    audience: z.enum(['public', 'participants']),
    signerKey: z.string().regex(B64_32_RE),
  }),
  cid: z.string().regex(CID_RE),
  sig: z.string().regex(B64_64_RE),
});
export type AttestationEndorsementEnvelope = z.output<typeof attestationEndorsementEnvelopeSchema>;

export const attestationRevocationEnvelopeSchema = z.strictObject({
  v: z.literal(1),
  type: z.literal(ATTESTATION_REVOCATION_SCHEMA),
  author: decodableDid(),
  createdAt: timestamp(),
  seq: z.int().min(1),
  prev: z.string().regex(CID_RE).nullable(),
  payload: z.strictObject({
    attestationCid: z.string().regex(CID_RE),
    reason: z.enum(['issuer_revoked', 'key_retired']),
    revokedAt: timestamp(),
  }),
  ext: z.strictObject({
    stream: z.string().min(1).max(64),
    audience: z.literal('public'),
    signerKey: z.string().regex(B64_32_RE),
  }),
  cid: z.string().regex(CID_RE),
  sig: z.string().regex(B64_64_RE),
});
export type AttestationRevocationEnvelope = z.output<typeof attestationRevocationEnvelopeSchema>;

function envCid(unsigned: Record<string, unknown>): string {
  const { cid: _cid, sig: _sig, ...rest } = unsigned;
  return `sha256-${sha256Base64url(encoder.encode(jcs(rest)))}`;
}

export function cosignBytes(attestationCid: string): Uint8Array {
  return encoder.encode(`${ATTESTATION_COSIGN_PREFIX}:${attestationCid}`);
}

export function endorsementBytes(attestationCid: string): Uint8Array {
  return encoder.encode(`${ATTESTATION_ENDORSEMENT_PREFIX}:${attestationCid}`);
}

export async function signAttestationCosignature(
  subjectDid: string,
  keyIdPublic: string,
  sign: (bytes: Uint8Array) => Promise<Uint8Array> | Uint8Array,
  attestationCid: string,
): Promise<AttestationCosignature> {
  const sig = encodeBase64url(await sign(cosignBytes(attestationCid)));
  return Object.freeze({ did: subjectDid, keyId: keyIdPublic, sig });
}

export function verifyAttestationCosignature(
  attestationCid: string,
  expectedSubjectDid: string,
  cosign: AttestationCosignature,
): boolean {
  if (cosign.did !== expectedSubjectDid) return false;
  try {
    const pub = decodeBase64url(cosign.keyId, 32);
    const sig = decodeBase64url(cosign.sig, 64);
    return pub.length === 32 && sig.length === 64 && ed25519VerifyStrict(sig, cosignBytes(attestationCid), pub);
  } catch {
    return false;
  }
}

export async function signAttestationEnvelope(params: {
  readonly authorDid: string;
  readonly signerKeyPublic: string;
  readonly sign: (bytes: Uint8Array) => Promise<Uint8Array> | Uint8Array;
  readonly createdAt: string;
  readonly seq: number;
  readonly prev: string | null;
  readonly payload: AttestationPayload;
}): Promise<AttestationEnvelope> {
  const envAudience = params.payload.audience === 'public' ? ('public' as const) : ('participants' as const);
  const unsigned = {
    v: 1 as const,
    type: ATTESTATION_SCHEMA as typeof ATTESTATION_SCHEMA,
    author: params.authorDid,
    createdAt: params.createdAt,
    seq: params.seq,
    prev: params.prev,
    payload: params.payload,
    ext: {
      stream: envAudience === 'public' ? 'pub' : 'e2e',
      audience: envAudience,
      signerKey: params.signerKeyPublic,
    },
  };
  const cid = envCid(unsigned);
  const withCid = { ...unsigned, cid };
  const sig = encodeBase64url(await params.sign(encoder.encode(jcs(withCid))));
  return Object.freeze({ ...withCid, sig });
}

export async function signAttestationEndorsementEnvelope(params: {
  readonly subjectDid: string;
  readonly signerKeyPublic: string;
  readonly sign: (bytes: Uint8Array) => Promise<Uint8Array> | Uint8Array;
  readonly createdAt: string;
  readonly seq: number;
  readonly prev: string | null;
  readonly attestationCid: string;
  readonly publish: boolean;
  readonly includeCosignature?: boolean;
}): Promise<AttestationEndorsementEnvelope> {
  const endorsementSig = encodeBase64url(await params.sign(endorsementBytes(params.attestationCid)));
  const cosignature = params.includeCosignature
    ? await signAttestationCosignature(params.subjectDid, params.signerKeyPublic, params.sign, params.attestationCid)
    : undefined;
  const audience = params.publish ? ('public' as const) : ('participants' as const);
  const unsigned = {
    v: 1 as const,
    type: ATTESTATION_ENDORSEMENT_SCHEMA as typeof ATTESTATION_ENDORSEMENT_SCHEMA,
    author: params.subjectDid,
    createdAt: params.createdAt,
    seq: params.seq,
    prev: params.prev,
    payload: {
      attestationCid: params.attestationCid,
      subject: params.subjectDid,
      endorsementSig,
      ...(cosignature ? { cosignature } : {}),
      publish: params.publish,
    },
    ext: {
      stream: audience === 'public' ? 'pub' : 'e2e',
      audience,
      signerKey: params.signerKeyPublic,
    },
  };
  const cid = envCid(unsigned);
  const withCid = { ...unsigned, cid };
  const sig = encodeBase64url(await params.sign(encoder.encode(jcs(withCid))));
  return Object.freeze({ ...withCid, sig });
}

export async function signAttestationRevocationEnvelope(params: {
  readonly issuerDid: string;
  readonly signerKeyPublic: string;
  readonly sign: (bytes: Uint8Array) => Promise<Uint8Array> | Uint8Array;
  readonly createdAt: string;
  readonly seq: number;
  readonly prev: string | null;
  readonly attestationCid: string;
  readonly reason: 'issuer_revoked' | 'key_retired';
}): Promise<AttestationRevocationEnvelope> {
  const unsigned = {
    v: 1 as const,
    type: ATTESTATION_REVOCATION_SCHEMA as typeof ATTESTATION_REVOCATION_SCHEMA,
    author: params.issuerDid,
    createdAt: params.createdAt,
    seq: params.seq,
    prev: params.prev,
    payload: {
      attestationCid: params.attestationCid,
      reason: params.reason,
      revokedAt: params.createdAt,
    },
    ext: {
      stream: 'pub',
      audience: 'public' as const,
      signerKey: params.signerKeyPublic,
    },
  };
  const cid = envCid(unsigned);
  const withCid = { ...unsigned, cid };
  const sig = encodeBase64url(await params.sign(encoder.encode(jcs(withCid))));
  return Object.freeze({ ...withCid, sig });
}

export type RelayKeyCheckResult = 'listed' | 'retired' | 'not_listed' | 'unverifiable';

export interface RelayKeySetPort {
  checkKey(relayOrigin: string, signerKeyPublic: string): Promise<RelayKeyCheckResult> | RelayKeyCheckResult;
}

function clampEffectiveExpiry(kind: AttestationKind, claimedExpiresAt: string, firstSeenAt: string): string {
  const maxMs = Date.parse(firstSeenAt) + ATTESTATION_MAX_VALIDITY_DAYS[kind] * 86_400_000;
  const claimedMs = Date.parse(claimedExpiresAt);
  return new Date(Math.min(claimedMs, maxMs)).toISOString();
}

function verifyEnvelopeCryptographicSignature(env: {
  readonly cid: string;
  readonly sig: string;
  readonly ext: { readonly signerKey: string };
}): boolean {
  try {
    const pub = decodeBase64url(env.ext.signerKey, 32);
    if (pub.length !== 32) return false;
    if (envCid(env as unknown as Record<string, unknown>) !== env.cid) return false;
    const { sig, ...withCid } = env as unknown as Record<string, unknown> & { sig: string };
    return ed25519VerifyStrict(decodeBase64url(sig, 64), encoder.encode(jcs(withCid)), pub);
  } catch {
    return false;
  }
}

// Repo
export const attestationRecordSchema = z.strictObject({
  kind: z.enum(ATTESTATION_KINDS),
  subjectDid: decodableDid(),
  issuerDid: decodableDid(),
  issuerRelayOrigin: z.string().min(8).max(255).optional(),
  signerKey: z.string().regex(B64_32_RE),
  claimKey: z.string().regex(CLAIM_KEY_RE),
  label: boundedString({ min: 1, max: MAX_LABEL_CODE_POINTS }),
  contextRef: attestationContextRefSchema.optional(),
  cosignature: attestationCosignatureSchema.optional(),
  endorsement: z
    .strictObject({
      statementCid: z.string().regex(CID_RE),
      keyId: z.string().regex(B64_32_RE),
      envelope: attestationEndorsementEnvelopeSchema.optional(),
    })
    .optional(),
  audience: z.enum(['subject_only', 'public']),
  claimedIssuedAt: timestamp(),
  claimedExpiresAt: timestamp(),
  effectiveExpiresAt: timestamp(),
  firstSeenAt: timestamp(),
  origin: z.enum(['issued', 'received']),
  provenance: z
    .strictObject({
      originRelay: z.string().max(255).optional(),
      via: z.array(z.string().max(255)).max(32),
      receivedAt: timestamp(),
      verifiedAt: timestamp(),
      notServedBy: z.array(z.string().max(255)).max(32).optional(),
    })
    .optional(),
  relayKeyCheck: z
    .strictObject({
      result: z.enum(['listed', 'retired', 'not_listed', 'unverifiable']),
      checkedAt: timestamp(),
    })
    .optional(),
  cid: z.string().regex(CID_RE),
  sig: z.string().regex(B64_64_RE),
  statement: attestationEnvelopeSchema.optional(),
  visibility: z.enum(['public', 'contacts', 'private']),
  syncState: z.enum(['local_committed', 'prepared', 'transport_acknowledged', 'peer_accepted']).optional(),
  status: z.enum(['active', 'revoked', 'expired']),
  revocation: z
    .strictObject({
      statementCid: z.string().regex(CID_RE),
      reason: z.enum(['issuer_revoked', 'key_retired', 'tombstoned', 'expired']),
      receivedAt: timestamp(),
      envelope: attestationRevocationEnvelopeSchema.optional(),
    })
    .optional(),
  createdAt: timestamp(),
  updatedAt: timestamp(),
});
export type TrustAttestationData = z.output<typeof attestationRecordSchema>;

export const attestationRepo = defineRepo({
  type: 'identity.attestation',
  schema: attestationRecordSchema,
  indexes: {
    cid: d => d.cid,
    subjectDid: d => d.subjectDid,
    issuerDid: d => d.issuerDid,
    kindStatus: d => `${d.kind}|${d.status}`,
  },
});

// Events
export const attestationAddedEvent = defineEvent(
  'identity.attestation.added',
  1,
  'P1',
  z.strictObject({
    attestationId: uuidv7String(),
    kind: z.enum(ATTESTATION_KINDS),
    subjectDid: decodableDid(),
    issuerDid: decodableDid(),
    effectiveExpiresAt: timestamp(),
    displayable: z.boolean(),
    origin: z.enum(['issued', 'received']),
  }),
);

export const attestationRevokedEvent = defineEvent(
  'identity.attestation.revoked',
  1,
  'P1',
  z.strictObject({
    attestationId: uuidv7String(),
    kind: z.enum(ATTESTATION_KINDS),
    subjectDid: decodableDid(),
    issuerDid: decodableDid(),
    reason: z.enum(['issuer_revoked', 'key_retired', 'tombstoned', 'expired']),
  }),
);

// Portable verifiable trust evidence bundle
export interface TrustEvidenceBundle {
  readonly schema: typeof ATTESTATION_BUNDLE_SCHEMA;
  readonly subjectDid: string;
  readonly exportedAt: string;
  readonly attestations: readonly AttestationEnvelope[];
  readonly endorsements: readonly AttestationEndorsementEnvelope[];
  readonly revocations: readonly AttestationRevocationEnvelope[];
  readonly bundleDigest: string;
}

export function exportEvidenceBundle(
  tx: ReadScope,
  subjectDid: string,
  exportedAt: string,
): TrustEvidenceBundle {
  const page = tx.repo(attestationRepo).query({ where: { subjectDid }, limit: 500 });
  const records = page.ok ? page.value.items : [];
  const attestations: AttestationEnvelope[] = [];
  const endorsements: AttestationEndorsementEnvelope[] = [];
  const revocations: AttestationRevocationEnvelope[] = [];

  for (const r of records) {
    if (r.data.statement) attestations.push(r.data.statement);
    if (r.data.endorsement?.envelope) endorsements.push(r.data.endorsement.envelope);
    if (r.data.revocation?.envelope) revocations.push(r.data.revocation.envelope);
  }
  attestations.sort((a, b) => (a.cid < b.cid ? -1 : a.cid > b.cid ? 1 : 0));
  endorsements.sort((a, b) => (a.cid < b.cid ? -1 : a.cid > b.cid ? 1 : 0));
  revocations.sort((a, b) => (a.cid < b.cid ? -1 : a.cid > b.cid ? 1 : 0));

  const body = {
    schema: ATTESTATION_BUNDLE_SCHEMA as typeof ATTESTATION_BUNDLE_SCHEMA,
    subjectDid,
    exportedAt,
    attestations,
    endorsements,
    revocations,
  };
  const bundleDigest = `sha256-${sha256Base64url(encoder.encode(jcs(body)))}`;
  return Object.freeze({ ...body, bundleDigest });
}

export async function verifyEvidenceBundle(
  bundle: TrustEvidenceBundle,
  options: { readonly keyStatus?: KeyStatusPort; readonly relayKeySet?: RelayKeySetPort; readonly nowIso: string },
): Promise<Result<{ readonly validAttestations: readonly string[]; readonly revokedCids: readonly string[]; readonly endorsedCids: readonly string[] }, AppError>> {
  const { bundleDigest, ...body } = bundle;
  if (bundle.schema !== ATTESTATION_BUNDLE_SCHEMA) {
    return err(appError('VALIDATION_FAILED'));
  }
  if (`sha256-${sha256Base64url(encoder.encode(jcs(body)))}` !== bundleDigest) {
    return err(evidenceErrors.make('IDENTITY_ATTESTATION_SIGNATURE_INVALID'));
  }

  const byCid = new Map<string, AttestationEnvelope>();
  const validAttestations: string[] = [];
  for (const att of bundle.attestations) {
    if (!verifyEnvelopeCryptographicSignature(att)) {
      return err(evidenceErrors.make('IDENTITY_ATTESTATION_SIGNATURE_INVALID'));
    }
    if (att.payload.subject !== bundle.subjectDid) {
      return err(evidenceErrors.make('IDENTITY_ATTESTATION_KIND_INVALID'));
    }
    if (att.payload.kind === 'relay_email_check' && options.relayKeySet && att.payload.issuerRelayOrigin) {
      const check = await options.relayKeySet.checkKey(att.payload.issuerRelayOrigin, att.ext.signerKey);
      if (check === 'not_listed') return err(evidenceErrors.make('IDENTITY_ATTESTATION_KIND_INVALID'));
    } else if (options.keyStatus) {
      const active = await options.keyStatus.isActive(att.author, att.ext.signerKey, options.nowIso);
      if (!active) return err(evidenceErrors.make('IDENTITY_ATTESTATION_SIGNATURE_INVALID'));
    }
    byCid.set(att.cid, att);
    validAttestations.push(att.cid);
  }

  const endorsedCids: string[] = [];
  for (const end of bundle.endorsements) {
    if (!verifyEnvelopeCryptographicSignature(end)) {
      return err(evidenceErrors.make('IDENTITY_ATTESTATION_SIGNATURE_INVALID'));
    }
    const target = byCid.get(end.payload.attestationCid);
    if (!target || end.author !== target.payload.subject) {
      return err(evidenceErrors.make('IDENTITY_ATTESTATION_SIGNATURE_INVALID'));
    }
    const pub = decodeBase64url(end.ext.signerKey, 32);
    const sig = decodeBase64url(end.payload.endorsementSig, 64);
    if (!ed25519VerifyStrict(sig, endorsementBytes(target.cid), pub)) {
      return err(evidenceErrors.make('IDENTITY_ATTESTATION_SIGNATURE_INVALID'));
    }
    if (end.payload.cosignature && !verifyAttestationCosignature(target.cid, target.payload.subject, end.payload.cosignature)) {
      return err(evidenceErrors.make('IDENTITY_ATTESTATION_SIGNATURE_INVALID'));
    }
    endorsedCids.push(target.cid);
  }

  const revokedCids: string[] = [];
  for (const rev of bundle.revocations) {
    if (!verifyEnvelopeCryptographicSignature(rev)) {
      return err(evidenceErrors.make('IDENTITY_ATTESTATION_SIGNATURE_INVALID'));
    }
    const target = byCid.get(rev.payload.attestationCid);
    if (!target || rev.author !== target.author) {
      return err(evidenceErrors.make('IDENTITY_ATTESTATION_SIGNATURE_INVALID'));
    }
    revokedCids.push(target.cid);
  }

  return ok({ validAttestations, revokedCids, endorsedCids });
}

export interface EvidenceOptions {
  readonly localDid?: () => string | undefined;
  readonly statementPublisher?: ProfileStatementPublisherPort;
  readonly deviceSigner?: () => { readonly publicKey: string; readonly sign: (bytes: Uint8Array) => Promise<Uint8Array> | Uint8Array } | undefined;
  /** Relay identity/operator configuration for identity.attestation.issue_relay. */
  readonly relayOrigin?: string;
  readonly relaySigner?: () => { readonly did: string; readonly publicKey: string; readonly sign: (bytes: Uint8Array) => Promise<Uint8Array> | Uint8Array } | undefined;
  readonly isOperator?: (actor: Actor) => boolean;
  readonly keyStatus?: KeyStatusPort;
  readonly relayKeySet?: RelayKeySetPort;
  readonly blockPort?: BlockPort;
  readonly consent?: ConsentCheckPort;
  readonly pseudonymOf?: (did: string) => string | undefined;
  readonly allowLinkageRead?: (actor: Actor) => boolean;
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

function isDisplayableAttestation(a: TrustAttestationData): boolean {
  if (a.status !== 'active') return false;
  if (a.kind === 'self_claim') return true;
  if (a.kind === 'same_owner') return a.cosignature !== undefined;
  return a.endorsement !== undefined;
}

/** Sweeps active attestations past effectiveExpiresAt and emits identity.attestation.revoked with reason expired. */
export function sweepExpiredAttestations(
  tx: WriteScope,
  nowMs: number,
  emit?: CommandContext['emit'],
): Result<number, AppError> {
  const repo = tx.repo(attestationRepo);
  const nowIso = new Date(nowMs).toISOString();
  let expired = 0;
  for (const rec of listAll(repo)) {
    if (rec.data.status !== 'active') continue;
    if (nowMs < Date.parse(rec.data.effectiveExpiresAt)) continue;
    const saved = repo.put(
      rec.id,
      { ...rec.data, status: 'expired', updatedAt: nowIso },
      { expectedRevision: rec.revision },
    );
    if (!saved.ok) return saved;
    expired++;
    emit?.(attestationRevokedEvent, {
      aggregate: { type: 'identity.attestation', id: rec.id },
      revision: saved.value.revision,
      payload: {
        attestationId: rec.id,
        kind: rec.data.kind,
        subjectDid: rec.data.subjectDid,
        issuerDid: rec.data.issuerDid,
        reason: 'expired',
      },
    });
  }
  return ok(expired);
}

/** Re-checks all relay_email_check attestations when the viewer's relay key set changes (peer add/remove/rotation). */
export async function recheckRelayEmailAttestations(
  tx: WriteScope,
  relayKeySet: RelayKeySetPort,
  nowIso: string,
  emit?: CommandContext['emit'],
): Promise<Result<number, AppError>> {
  const repo = tx.repo(attestationRepo);
  let checked = 0;
  for (const rec of listAll(repo)) {
    if (rec.data.kind !== 'relay_email_check' || !rec.data.issuerRelayOrigin) continue;
    const result = await relayKeySet.checkKey(rec.data.issuerRelayOrigin, rec.data.signerKey);
    const shouldRetire = result === 'retired' && rec.data.status === 'active';
    const saved = repo.put(
      rec.id,
      {
        ...rec.data,
        relayKeyCheck: { result, checkedAt: nowIso },
        ...(shouldRetire
          ? {
              status: 'revoked' as const,
              revocation: {
                statementCid: rec.data.cid,
                reason: 'key_retired' as const,
                receivedAt: nowIso,
              },
            }
          : {}),
        updatedAt: nowIso,
      },
      { expectedRevision: rec.revision },
    );
    if (!saved.ok) return saved;
    checked++;
    if (shouldRetire) {
      emit?.(attestationRevokedEvent, {
        aggregate: { type: 'identity.attestation', id: rec.id },
        revision: saved.value.revision,
        payload: {
          attestationId: rec.id,
          kind: rec.data.kind,
          subjectDid: rec.data.subjectDid,
          issuerDid: rec.data.issuerDid,
          reason: 'key_retired',
        },
      });
    }
  }
  return ok(checked);
}

/** Applies a tombstone: only issuer-authored tombstone revokes the attestation; relay tombstone drops provenance only. */
export function applyAttestationTombstone(
  tx: WriteScope,
  params: { readonly targetCid: string; readonly tombstoneAuthorDid: string; readonly originRelay?: string; readonly nowIso: string },
  emit?: CommandContext['emit'],
): Result<{ readonly revoked: boolean }, AppError> {
  const repo = tx.repo(attestationRepo);
  const found = repo.query({ where: { cid: params.targetCid }, limit: 1 });
  if (!found.ok || found.value.items.length === 0) return ok({ revoked: false });
  const rec = found.value.items[0]!;

  if (params.tombstoneAuthorDid === rec.data.issuerDid) {
    if (rec.data.status === 'revoked') return ok({ revoked: false });
    const saved = repo.put(
      rec.id,
      {
        ...rec.data,
        status: 'revoked',
        revocation: { statementCid: params.targetCid, reason: 'tombstoned', receivedAt: params.nowIso },
        updatedAt: params.nowIso,
      },
      { expectedRevision: rec.revision },
    );
    if (!saved.ok) return saved;
    emit?.(attestationRevokedEvent, {
      aggregate: { type: 'identity.attestation', id: rec.id },
      revision: saved.value.revision,
      payload: {
        attestationId: rec.id,
        kind: rec.data.kind,
        subjectDid: rec.data.subjectDid,
        issuerDid: rec.data.issuerDid,
        reason: 'tombstoned',
      },
    });
    return ok({ revoked: true });
  }

  if (params.originRelay && rec.data.provenance) {
    const notServed = new Set(rec.data.provenance.notServedBy ?? []);
    notServed.add(params.originRelay);
    const saved = repo.put(
      rec.id,
      {
        ...rec.data,
        provenance: {
          ...rec.data.provenance,
          via: rec.data.provenance.via.filter(v => v !== params.originRelay),
          notServedBy: [...notServed],
        },
        updatedAt: params.nowIso,
      },
      { expectedRevision: rec.revision },
    );
    return saved.ok ? ok({ revoked: false }) : saved;
  }

  return ok({ revoked: false });
}

export function evidenceDefinitions(options: EvidenceOptions = {}) {
  const issuedByDid24h = new Map<string, number[]>();
  const relayIssued24h: number[] = [];

  const issueAttestation = defineCommand({
    name: 'identity.attestation.issue',
    module: EVIDENCE_MODULE,
    capability: 'identity.attestation.issue',
    idempotent: true,
    surface: 'vault',
    auth: 'required',
    deliveryEligible: true,
    input: z.strictObject({
      kind: z.enum(['self_claim', 'peer_met_in_person', 'third_party', 'same_owner']),
      subjectDid: decodableDid(),
      claimKey: z.string().regex(CLAIM_KEY_RE),
      label: z.string().min(1).max(256),
      contextRef: z
        .strictObject({
          type: z.enum(['meetup', 'deal']),
          id: uuidv7String(),
          localEvidence: z.boolean().optional(),
        })
        .optional(),
      validityDays: z.int().min(1).optional(),
      audience: z.enum(['public', 'subject_only']),
      targetRelays: z.array(z.string().min(1).max(255)).max(16).optional(),
    }),
    async handler(ctx, input) {
      if (ctx.actor.kind === 'anonymous') return err(appError('UNAUTHENTICATED'));
      const issuerDid = options.localDid?.() ?? ctx.actor.id;

      // V02: kind rules
      if (input.kind === 'self_claim' && issuerDid !== input.subjectDid) {
        return err(evidenceErrors.make('IDENTITY_ATTESTATION_KIND_INVALID'));
      }
      if (input.kind !== 'self_claim' && issuerDid === input.subjectDid) {
        return err(evidenceErrors.make('IDENTITY_ATTESTATION_KIND_INVALID'));
      }

      // V08: non-self attestations MUST be issued subject_only
      if (input.kind !== 'self_claim' && input.audience !== 'subject_only') {
        return err(appError('VALIDATION_FAILED'));
      }

      // Block check
      if (issuerDid !== input.subjectDid && options.blockPort?.isBlockedEither(issuerDid, input.subjectDid)) {
        return err(appError('BLOCKED_PARTY'));
      }

      // V03: label validation
      const validLabel = validateAttestationLabel(input.kind, input.label);
      if (!validLabel.ok) return validLabel;

      // V05: issuer limit 10 per 24 hours
      const nowMs = ctx.clock.now();
      const nowIso = ctx.clock.iso();
      const recent = (issuedByDid24h.get(issuerDid) ?? []).filter(t => nowMs - t < 86_400_000);
      if (recent.length >= MAX_ISSUED_PER_24H) {
        return err(appError('RATE_LIMITED'));
      }

      // V06: one active peer_met_in_person and one active same_owner per (issuerDid, subjectDid)
      const repo = ctx.tx.repo(attestationRepo);
      if (input.kind === 'peer_met_in_person' || input.kind === 'same_owner') {
        const existing = repo.query({ where: { issuerDid }, limit: 200 });
        if (
          existing.ok &&
          existing.value.items.some(
            a => a.data.kind === input.kind && a.data.subjectDid === input.subjectDid && a.data.status === 'active',
          )
        ) {
          return err(appError('CONFLICT_STATE'));
        }
      }

      // V11: federation_publish consent for public self_claim
      const targetRelays = input.targetRelays ?? [];
      const consentedRelays: string[] = [];
      if (input.audience === 'public') {
        for (const relayId of targetRelays) {
          const granted = options.consent ? await options.consent.isGranted('federation_publish', relayId) : true;
          if (granted) consentedRelays.push(relayId);
        }
        if (targetRelays.length > 0 && consentedRelays.length === 0) {
          return err(appError('PRECONDITION_FAILED'));
        }
      }

      // V04: validity clamped to kind maximum
      const maxDays = ATTESTATION_MAX_VALIDITY_DAYS[input.kind];
      const days = Math.min(input.validityDays ?? maxDays, maxDays);
      const expiresIso = new Date(nowMs + days * 86_400_000).toISOString();

      // V10: public statements carry ONLY blindedRef, never rawId
      const contextRef: AttestationContextRef | undefined = input.contextRef
        ? {
            type: input.contextRef.type,
            blindedRef: blindedContextRef(input.contextRef.id, issuerDid, input.subjectDid),
            localEvidence: input.contextRef.localEvidence ?? true,
            ...(input.audience === 'subject_only' ? { rawId: input.contextRef.id } : {}),
          }
        : undefined;

      const payload: AttestationPayload = {
        kind: input.kind,
        subject: input.subjectDid,
        issuer: issuerDid,
        claimKey: input.claimKey,
        label: validLabel.value,
        ...(contextRef ? { contextRef } : {}),
        audience: input.audience,
        claimedIssuedAt: nowIso,
        claimedExpiresAt: expiresIso,
      };

      let cid: string;
      let statement: unknown;
      let signerKey: string;
      let sig: string;

      if (options.statementPublisher) {
        const pub = await options.statementPublisher.publish({
          type: ATTESTATION_SCHEMA,
          audience: input.audience === 'public' ? 'public' : 'participants',
          payload,
          ...(consentedRelays.length > 0 ? { destinationRelays: consentedRelays } : {}),
        });
        if (!pub.ok) return pub;
        cid = pub.value.cid;
        statement = pub.value.envelope;
        const envObj = pub.value.envelope as { ext?: { signerKey?: string }; sig?: string };
        signerKey = envObj.ext?.signerKey ?? 'A'.repeat(43);
        sig = envObj.sig ?? 'A'.repeat(86);
      } else {
        const signer = options.deviceSigner?.();
        if (!signer) return err(appError('FORBIDDEN'));
        const env = await signAttestationEnvelope({
          authorDid: issuerDid,
          signerKeyPublic: signer.publicKey,
          sign: signer.sign,
          createdAt: nowIso,
          seq: 1,
          prev: null,
          payload,
        });
        if (encoder.encode(JSON.stringify(env)).length > MAX_ATTESTATION_BYTES) {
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

      const parsedEnv = attestationEnvelopeSchema.safeParse(statement);
      const attestationId = ctx.ids.next();
      const saved = repo.put(
        attestationId,
        {
          kind: input.kind,
          subjectDid: input.subjectDid,
          issuerDid,
          signerKey,
          claimKey: input.claimKey,
          label: validLabel.value,
          ...(contextRef ? { contextRef } : {}),
          audience: input.audience,
          claimedIssuedAt: nowIso,
          claimedExpiresAt: expiresIso,
          effectiveExpiresAt: expiresIso,
          firstSeenAt: nowIso,
          origin: 'issued',
          cid,
          sig,
          ...(parsedEnv.success ? { statement: parsedEnv.data } : {}),
          visibility: input.kind === 'self_claim' ? 'public' : 'private',
          syncState: 'local_committed',
          status: 'active',
          createdAt: nowIso,
          updatedAt: nowIso,
        },
        { expectedRevision: 0 },
      );
      if (!saved.ok) return saved;

      recent.push(nowMs);
      issuedByDid24h.set(issuerDid, recent);

      ctx.emit(attestationAddedEvent, {
        aggregate: { type: 'identity.attestation', id: attestationId },
        revision: saved.value.revision,
        payload: {
          attestationId,
          kind: input.kind,
          subjectDid: input.subjectDid,
          issuerDid,
          effectiveExpiresAt: expiresIso,
          displayable: input.kind === 'self_claim',
          origin: 'issued',
        },
      });

      return ok({
        attestationId,
        cid,
        statement,
        syncState: 'local_committed' as const,
      });
    },
  });

  const receiveAttestation = defineCommand({
    name: 'identity.attestation.receive',
    module: EVIDENCE_MODULE,
    capability: 'identity.attestation.receive',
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
    async handler(ctx, input): Promise<Result<{ readonly attestationId: string; readonly status: 'active' | 'revoked' | 'expired'; readonly displayable: boolean; readonly effectiveExpiresAt: string }, AppError>> {
      const ownDid = options.localDid?.();
      const rawObj = input.statement && typeof input.statement === 'object' ? (input.statement as Record<string, unknown>) : undefined;
      const rawAuthor = typeof rawObj?.author === 'string' ? rawObj.author : undefined;
      const rawType = typeof rawObj?.type === 'string' ? rawObj.type : undefined;

      // Silent drop for blocked issuers
      if (rawAuthor && ownDid && options.blockPort?.isBlockedEither(ownDid, rawAuthor)) {
        return ok({ attestationId: '', status: 'revoked', displayable: false, effectiveExpiresAt: ctx.clock.iso() });
      }

      if (encoder.encode(JSON.stringify(input.statement)).length > MAX_ATTESTATION_BYTES) {
        return err(evidenceErrors.make('IDENTITY_ATTESTATION_SIGNATURE_INVALID'));
      }

      const nowIso = ctx.clock.iso();
      const repo = ctx.tx.repo(attestationRepo);

      // Branch A: Endorsement / cosignature intake
      if (rawType === ATTESTATION_ENDORSEMENT_SCHEMA) {
        const parsed = attestationEndorsementEnvelopeSchema.safeParse(input.statement);
        if (!parsed.success || !verifyEnvelopeCryptographicSignature(parsed.data)) {
          return err(evidenceErrors.make('IDENTITY_ATTESTATION_SIGNATURE_INVALID'));
        }
        const env = parsed.data;
        if (env.author !== env.payload.subject) {
          return err(evidenceErrors.make('IDENTITY_ATTESTATION_SIGNATURE_INVALID'));
        }
        if (options.keyStatus) {
          const active = await options.keyStatus.isActive(env.author, env.ext.signerKey, nowIso);
          if (!active) return err(evidenceErrors.make('IDENTITY_ATTESTATION_SIGNATURE_INVALID'));
        }
        const pub = decodeBase64url(env.ext.signerKey, 32);
        const endSig = decodeBase64url(env.payload.endorsementSig, 64);
        if (!ed25519VerifyStrict(endSig, endorsementBytes(env.payload.attestationCid), pub)) {
          return err(evidenceErrors.make('IDENTITY_ATTESTATION_SIGNATURE_INVALID'));
        }
        const targetPage = repo.query({ where: { cid: env.payload.attestationCid }, limit: 1 });
        if (!targetPage.ok || targetPage.value.items.length === 0) return err(appError('NOT_FOUND'));
        const target = targetPage.value.items[0]!;
        if (target.data.subjectDid !== env.author) {
          return err(evidenceErrors.make('IDENTITY_ATTESTATION_SIGNATURE_INVALID'));
        }
        if (env.payload.cosignature && !verifyAttestationCosignature(target.data.cid, target.data.subjectDid, env.payload.cosignature)) {
          return err(evidenceErrors.make('IDENTITY_ATTESTATION_SIGNATURE_INVALID'));
        }
        const saved = repo.put(
          target.id,
          {
            ...target.data,
            endorsement: { statementCid: env.cid, keyId: env.ext.signerKey, envelope: env },
            ...(env.payload.cosignature ? { cosignature: env.payload.cosignature } : {}),
            updatedAt: nowIso,
          },
          { expectedRevision: target.revision },
        );
        if (!saved.ok) return saved;
        return ok({
          attestationId: target.id,
          status: saved.value.data.status,
          displayable: isDisplayableAttestation(saved.value.data),
          effectiveExpiresAt: saved.value.data.effectiveExpiresAt,
        });
      }

      // Branch B: Issuer revocation intake
      if (rawType === ATTESTATION_REVOCATION_SCHEMA) {
        const parsed = attestationRevocationEnvelopeSchema.safeParse(input.statement);
        if (!parsed.success || !verifyEnvelopeCryptographicSignature(parsed.data)) {
          return err(evidenceErrors.make('IDENTITY_ATTESTATION_SIGNATURE_INVALID'));
        }
        const env = parsed.data;
        const targetPage = repo.query({ where: { cid: env.payload.attestationCid }, limit: 1 });
        if (!targetPage.ok || targetPage.value.items.length === 0) return err(appError('NOT_FOUND'));
        const target = targetPage.value.items[0]!;
        if (env.author !== target.data.issuerDid) {
          return err(evidenceErrors.make('IDENTITY_ATTESTATION_SIGNATURE_INVALID'));
        }
        if (target.data.kind !== 'relay_email_check' && options.keyStatus) {
          const active = await options.keyStatus.isActive(env.author, env.ext.signerKey, nowIso);
          if (!active) return err(evidenceErrors.make('IDENTITY_ATTESTATION_SIGNATURE_INVALID'));
        }
        const saved = repo.put(
          target.id,
          {
            ...target.data,
            status: 'revoked',
            revocation: {
              statementCid: env.cid,
              reason: env.payload.reason,
              receivedAt: nowIso,
              envelope: env,
            },
            updatedAt: nowIso,
          },
          { expectedRevision: target.revision },
        );
        if (!saved.ok) return saved;
        ctx.emit(attestationRevokedEvent, {
          aggregate: { type: 'identity.attestation', id: target.id },
          revision: saved.value.revision,
          federated: { author: env.author, sig: env.sig },
          payload: {
            attestationId: target.id,
            kind: target.data.kind,
            subjectDid: target.data.subjectDid,
            issuerDid: target.data.issuerDid,
            reason: env.payload.reason,
          },
        });
        return ok({
          attestationId: target.id,
          status: 'revoked',
          displayable: false,
          effectiveExpiresAt: target.data.effectiveExpiresAt,
        });
      }

      // Branch C: Attestation intake
      const parsed = attestationEnvelopeSchema.safeParse(input.statement);
      if (!parsed.success) return err(evidenceErrors.make('IDENTITY_ATTESTATION_SIGNATURE_INVALID'));
      const env = parsed.data;
      const p = env.payload;

      if (env.author !== p.issuer || !verifyEnvelopeCryptographicSignature(env)) {
        return err(evidenceErrors.make('IDENTITY_ATTESTATION_SIGNATURE_INVALID'));
      }

      // Idempotency by cid
      const dup = repo.query({ where: { cid: env.cid }, limit: 1 });
      if (dup.ok && dup.value.items.length > 0) {
        const hit = dup.value.items[0]!;
        return ok({
          attestationId: hit.id,
          status: hit.data.status,
          displayable: isDisplayableAttestation(hit.data),
          effectiveExpiresAt: hit.data.effectiveExpiresAt,
        });
      }

      // V02: kind rules & relay key set check
      if (p.kind === 'self_claim' && p.issuer !== p.subject) {
        return err(evidenceErrors.make('IDENTITY_ATTESTATION_KIND_INVALID'));
      }
      if (p.kind !== 'self_claim' && p.issuer === p.subject) {
        return err(evidenceErrors.make('IDENTITY_ATTESTATION_KIND_INVALID'));
      }

      let relayKeyCheck: { readonly result: RelayKeyCheckResult; readonly checkedAt: string } | undefined;
      if (p.kind === 'relay_email_check') {
        if (!p.issuerRelayOrigin || !isValidHttpsOrigin(p.issuerRelayOrigin)) {
          return err(evidenceErrors.make('IDENTITY_ATTESTATION_KIND_INVALID'));
        }
        if (options.relayKeySet) {
          const check = await options.relayKeySet.checkKey(p.issuerRelayOrigin, env.ext.signerKey);
          if (check === 'not_listed') {
            return err(evidenceErrors.make('IDENTITY_ATTESTATION_KIND_INVALID'));
          }
          relayKeyCheck = { result: check, checkedAt: nowIso };
        }
      } else if (options.keyStatus) {
        // V01: verify signer key active at receipt time
        const active = await options.keyStatus.isActive(env.author, env.ext.signerKey, nowIso);
        if (!active) return err(evidenceErrors.make('IDENTITY_ATTESTATION_SIGNATURE_INVALID'));
      }

      // V02: same_owner requires valid subject cosignature unless arriving subject_only directly to the subject for cosigning
      if (p.kind === 'same_owner') {
        if (p.cosignature) {
          if (!verifyAttestationCosignature(env.cid, p.subject, p.cosignature)) {
            return err(evidenceErrors.make('IDENTITY_ATTESTATION_SIGNATURE_INVALID'));
          }
        } else {
          const isSubjectInboxRequest = p.audience === 'subject_only' && ownDid !== undefined && p.subject === ownDid;
          if (!isSubjectInboxRequest) {
            return err(evidenceErrors.make('IDENTITY_ATTESTATION_KIND_INVALID'));
          }
        }
      }

      // V03: label validation
      const labelOk = validateAttestationLabel(p.kind, p.label);
      if (!labelOk.ok) return labelOk;

      // V04: expiry sanity
      if (Date.parse(p.claimedExpiresAt) <= Date.parse(p.claimedIssuedAt)) {
        return err(appError('VALIDATION_FAILED'));
      }

      // V10: public statements must not leak raw context id
      if (p.audience === 'public' && p.contextRef?.rawId !== undefined) {
        return err(appError('VALIDATION_FAILED'));
      }

      const effectiveExpiresAt = clampEffectiveExpiry(p.kind, p.claimedExpiresAt, nowIso);
      const retired = relayKeyCheck?.result === 'retired';
      const status: 'active' | 'revoked' | 'expired' = retired
        ? 'revoked'
        : ctx.clock.now() >= Date.parse(effectiveExpiresAt)
          ? 'expired'
          : 'active';

      const attestationId = ctx.ids.next();
      const recordData: TrustAttestationData = {
        kind: p.kind,
        subjectDid: p.subject,
        issuerDid: p.issuer,
        ...(p.issuerRelayOrigin ? { issuerRelayOrigin: p.issuerRelayOrigin } : {}),
        signerKey: env.ext.signerKey,
        claimKey: p.claimKey,
        label: labelOk.value,
        ...(p.contextRef ? { contextRef: p.contextRef } : {}),
        ...(p.cosignature ? { cosignature: p.cosignature } : {}),
        audience: p.audience,
        claimedIssuedAt: p.claimedIssuedAt,
        claimedExpiresAt: p.claimedExpiresAt,
        effectiveExpiresAt,
        firstSeenAt: nowIso,
        origin: 'received',
        provenance: {
          ...(input.provenance.originRelay ? { originRelay: input.provenance.originRelay } : {}),
          via: [...input.provenance.via],
          receivedAt: input.provenance.receivedAt,
          verifiedAt: nowIso,
        },
        ...(relayKeyCheck ? { relayKeyCheck } : {}),
        cid: env.cid,
        sig: env.sig,
        statement: env,
        visibility: p.kind === 'self_claim' ? 'public' : 'private',
        status,
        ...(retired ? { revocation: { statementCid: env.cid, reason: 'key_retired' as const, receivedAt: nowIso } } : {}),
        createdAt: nowIso,
        updatedAt: nowIso,
      };

      const saved = repo.put(attestationId, recordData, { expectedRevision: 0 });
      if (!saved.ok) return saved;

      const displayable = isDisplayableAttestation(recordData);
      ctx.emit(attestationAddedEvent, {
        aggregate: { type: 'identity.attestation', id: attestationId },
        revision: saved.value.revision,
        federated: { author: env.author, sig: env.sig },
        payload: {
          attestationId,
          kind: p.kind,
          subjectDid: p.subject,
          issuerDid: p.issuer,
          effectiveExpiresAt,
          displayable,
          origin: 'received',
        },
      });

      return ok({ attestationId, status, displayable, effectiveExpiresAt });
    },
  });

  const endorseAttestation = defineCommand({
    name: 'identity.attestation.endorse',
    module: EVIDENCE_MODULE,
    capability: 'identity.attestation.endorse',
    idempotent: true,
    surface: 'vault',
    auth: 'required',
    deliveryEligible: true,
    input: z.strictObject({
      attestationId: uuidv7String(),
      publish: z.boolean(),
      targetRelays: z.array(z.string().min(1).max(255)).max(16).optional(),
      expectedRevision: z.int().min(1),
    }),
    async handler(ctx, input) {
      if (ctx.actor.kind === 'anonymous') return err(appError('UNAUTHENTICATED'));
      const ownDid = options.localDid?.() ?? ctx.actor.id;
      const repo = ctx.tx.repo(attestationRepo);
      const rec = repo.get(input.attestationId);
      if (!rec || rec.data.subjectDid !== ownDid) return err(appError('NOT_FOUND'));
      if (rec.revision !== input.expectedRevision) {
        return err(appError('CONFLICT_REVISION', { params: { currentRevision: rec.revision } }));
      }
      if (rec.data.status !== 'active') return err(appError('CONFLICT_STATE'));

      // V11: federation_publish consent per relay when publishing
      const targetRelays = input.targetRelays ?? [];
      const consentedRelays: string[] = [];
      if (input.publish) {
        for (const relayId of targetRelays) {
          const granted = options.consent ? await options.consent.isGranted('federation_publish', relayId) : true;
          if (granted) consentedRelays.push(relayId);
        }
        if (targetRelays.length > 0 && consentedRelays.length === 0) {
          return err(appError('PRECONDITION_FAILED'));
        }
      }

      const nowIso = ctx.clock.iso();
      const signer = options.deviceSigner?.();
      let endorsementEnv: AttestationEndorsementEnvelope | undefined;
      let endorsementCid: string;
      let endorsementKeyId: string;
      let cosignature: AttestationCosignature | undefined = rec.data.cosignature;

      if (signer) {
        endorsementEnv = await signAttestationEndorsementEnvelope({
          subjectDid: ownDid,
          signerKeyPublic: signer.publicKey,
          sign: signer.sign,
          createdAt: nowIso,
          seq: 1,
          prev: null,
          attestationCid: rec.data.cid,
          publish: input.publish,
          includeCosignature: rec.data.kind === 'same_owner',
        });
        endorsementCid = endorsementEnv.cid;
        endorsementKeyId = signer.publicKey;
        cosignature = endorsementEnv.payload.cosignature ?? cosignature;
      } else {
        return err(appError('FORBIDDEN'));
      }

      let returnedEndorsement: unknown = endorsementEnv;
      if (options.statementPublisher) {
        const pub = await options.statementPublisher.publish({
          type: ATTESTATION_ENDORSEMENT_SCHEMA,
          audience: input.publish ? 'public' : 'participants',
          payload: endorsementEnv.payload,
          ...(consentedRelays.length > 0 ? { destinationRelays: consentedRelays } : {}),
        });
        if (!pub.ok) return pub;
        endorsementCid = pub.value.cid;
        returnedEndorsement = pub.value.envelope;
      } else {
        for (const relayId of consentedRelays) {
          ctx.tx.sync.enqueue(relayId, endorsementEnv);
        }
      }

      const saved = repo.put(
        rec.id,
        {
          ...rec.data,
          endorsement: { statementCid: endorsementCid, keyId: endorsementKeyId, envelope: endorsementEnv },
          ...(cosignature ? { cosignature } : {}),
          visibility: input.publish ? 'public' : rec.data.visibility,
          syncState: 'local_committed',
          updatedAt: nowIso,
        },
        { expectedRevision: input.expectedRevision },
      );
      if (!saved.ok) return saved;

      return ok({
        attestationId: rec.id,
        revision: saved.value.revision,
        endorsement: returnedEndorsement,
        syncState: 'local_committed' as const,
      });
    },
  });

  const revokeAttestation = defineCommand({
    name: 'identity.attestation.revoke',
    module: EVIDENCE_MODULE,
    capability: 'identity.attestation.revoke',
    idempotent: true,
    surface: 'vault',
    auth: 'required',
    deliveryEligible: true,
    input: z.strictObject({
      attestationId: uuidv7String(),
      expectedRevision: z.int().min(1),
    }),
    async handler(ctx, input) {
      if (ctx.actor.kind === 'anonymous') return err(appError('UNAUTHENTICATED'));
      const ownDid = options.localDid?.() ?? ctx.actor.id;
      const repo = ctx.tx.repo(attestationRepo);
      const rec = repo.get(input.attestationId);
      if (!rec || rec.data.issuerDid !== ownDid) return err(appError('NOT_FOUND'));
      if (rec.revision !== input.expectedRevision) {
        return err(appError('CONFLICT_REVISION', { params: { currentRevision: rec.revision } }));
      }
      if (rec.data.status !== 'active') return err(appError('CONFLICT_STATE'));

      const nowIso = ctx.clock.iso();
      let revocation: unknown;
      let revCid: string;
      let revEnv: AttestationRevocationEnvelope | undefined;

      if (options.statementPublisher) {
        const pub = await options.statementPublisher.publish({
          type: ATTESTATION_REVOCATION_SCHEMA,
          audience: 'public',
          payload: { attestationCid: rec.data.cid, reason: 'issuer_revoked', revokedAt: nowIso },
        });
        if (!pub.ok) return pub;
        revocation = pub.value.envelope;
        revCid = pub.value.cid;
        const parsedRev = attestationRevocationEnvelopeSchema.safeParse(pub.value.envelope);
        if (parsedRev.success) revEnv = parsedRev.data;
      } else {
        const signer = options.deviceSigner?.();
        if (!signer) return err(appError('FORBIDDEN'));
        revEnv = await signAttestationRevocationEnvelope({
          issuerDid: ownDid,
          signerKeyPublic: signer.publicKey,
          sign: signer.sign,
          createdAt: nowIso,
          seq: 1,
          prev: null,
          attestationCid: rec.data.cid,
          reason: 'issuer_revoked',
        });
        revocation = revEnv;
        revCid = revEnv.cid;
      }

      const saved = repo.put(
        rec.id,
        {
          ...rec.data,
          status: 'revoked',
          revocation: {
            statementCid: revCid,
            reason: 'issuer_revoked',
            receivedAt: nowIso,
            ...(revEnv ? { envelope: revEnv } : {}),
          },
          updatedAt: nowIso,
        },
        { expectedRevision: input.expectedRevision },
      );
      if (!saved.ok) return saved;

      ctx.emit(attestationRevokedEvent, {
        aggregate: { type: 'identity.attestation', id: rec.id },
        revision: saved.value.revision,
        payload: {
          attestationId: rec.id,
          kind: rec.data.kind,
          subjectDid: rec.data.subjectDid,
          issuerDid: rec.data.issuerDid,
          reason: 'issuer_revoked',
        },
      });

      return ok({
        attestationId: rec.id,
        revision: saved.value.revision,
        revocation,
      });
    },
  });

  const setAttestationVisibility = defineCommand({
    name: 'identity.attestation.set_visibility',
    module: EVIDENCE_MODULE,
    capability: 'identity.attestation.set_visibility',
    idempotent: true,
    surface: 'vault',
    auth: 'required',
    input: z.strictObject({
      attestationId: uuidv7String(),
      visibility: z.enum(['public', 'contacts', 'private']),
      expectedRevision: z.int().min(1),
    }),
    handler(ctx, input) {
      if (ctx.actor.kind === 'anonymous') return err(appError('UNAUTHENTICATED'));
      const ownDid = options.localDid?.() ?? ctx.actor.id;
      const repo = ctx.tx.repo(attestationRepo);
      const rec = repo.get(input.attestationId);
      if (!rec || rec.data.subjectDid !== ownDid) return err(appError('NOT_FOUND'));
      if (rec.revision !== input.expectedRevision) {
        return err(appError('CONFLICT_REVISION', { params: { currentRevision: rec.revision } }));
      }
      if (rec.data.status !== 'active') return err(appError('CONFLICT_STATE'));

      // Local visibility change NEVER modifies the signed statement
      const saved = repo.put(
        rec.id,
        { ...rec.data, visibility: input.visibility, updatedAt: ctx.clock.iso() },
        { expectedRevision: input.expectedRevision },
      );
      if (!saved.ok) return saved;

      return ok({ attestationId: rec.id, revision: saved.value.revision });
    },
  });

  const issueRelayAttestation = defineCommand({
    name: 'identity.attestation.issue_relay',
    module: EVIDENCE_MODULE,
    capability: 'identity.attestation.issue_relay',
    idempotent: true,
    surface: 'relay',
    auth: 'required',
    input: z.strictObject({
      subjectDid: decodableDid(),
      kind: z.literal('relay_email_check'),
      validityDays: z.int().min(1).max(365).optional(),
      checkNote: boundedString({ min: 0, max: MAX_CHECK_NOTE_CODE_POINTS }).optional(),
    }),
    async handler(ctx, input) {
      if (options.isOperator && !options.isOperator(ctx.actor)) {
        return err(appError('FORBIDDEN'));
      }
      if (!options.isOperator && ctx.actor.kind !== 'operator') {
        return err(appError('FORBIDDEN'));
      }
      const relaySigner = options.relaySigner?.();
      const relayOrigin = options.relayOrigin;
      if (!relaySigner || !relayOrigin || !isValidHttpsOrigin(relayOrigin)) {
        return err(appError('FORBIDDEN'));
      }

      // Privacy T09: NEVER store email addresses — reject checkNote containing an email-like string!
      if (input.checkNote !== undefined && containsEmailLikeString(input.checkNote)) {
        return err(appError('VALIDATION_FAILED'));
      }

      const nowMs = ctx.clock.now();
      const nowIso = ctx.clock.iso();
      // Relay limit: 100/day
      while (relayIssued24h.length > 0 && nowMs - relayIssued24h[0]! >= 86_400_000) {
        relayIssued24h.shift();
      }
      if (relayIssued24h.length >= MAX_RELAY_ISSUED_PER_24H) {
        return err(appError('RATE_LIMITED'));
      }

      const days = input.validityDays ?? 365;
      const expiresIso = new Date(nowMs + days * 86_400_000).toISOString();
      const host = new URL(relayOrigin).host;
      const label = `Email check claimed by relay ${host}`;

      const payload: AttestationPayload = {
        kind: 'relay_email_check',
        subject: input.subjectDid,
        issuer: relaySigner.did,
        issuerRelayOrigin: relayOrigin,
        claimKey: 'relay_email_check',
        label,
        audience: 'subject_only',
        claimedIssuedAt: nowIso,
        claimedExpiresAt: expiresIso,
      };

      const env = await signAttestationEnvelope({
        authorDid: relaySigner.did,
        signerKeyPublic: relaySigner.publicKey,
        sign: relaySigner.sign,
        createdAt: nowIso,
        seq: 1,
        prev: null,
        payload,
      });

      const attestationId = ctx.ids.next();
      const saved = ctx.tx.repo(attestationRepo).put(
        attestationId,
        {
          kind: 'relay_email_check',
          subjectDid: input.subjectDid,
          issuerDid: relaySigner.did,
          issuerRelayOrigin: relayOrigin,
          signerKey: relaySigner.publicKey,
          claimKey: 'relay_email_check',
          label,
          audience: 'subject_only',
          claimedIssuedAt: nowIso,
          claimedExpiresAt: expiresIso,
          effectiveExpiresAt: expiresIso,
          firstSeenAt: nowIso,
          origin: 'issued',
          relayKeyCheck: { result: 'listed', checkedAt: nowIso },
          cid: env.cid,
          sig: env.sig,
          statement: env,
          visibility: 'private',
          status: 'active',
          createdAt: nowIso,
          updatedAt: nowIso,
        },
        { expectedRevision: 0 },
      );
      if (!saved.ok) return saved;

      relayIssued24h.push(nowMs);
      ctx.emit(attestationAddedEvent, {
        aggregate: { type: 'identity.attestation', id: attestationId },
        revision: saved.value.revision,
        payload: {
          attestationId,
          kind: 'relay_email_check',
          subjectDid: input.subjectDid,
          issuerDid: relaySigner.did,
          effectiveExpiresAt: expiresIso,
          displayable: false,
          origin: 'issued',
        },
      });

      return ok({ attestationId, cid: env.cid, statement: env });
    },
  });

  const listForSubject = defineQuery({
    name: 'identity.attestation.list_for_subject',
    module: EVIDENCE_MODULE,
    capability: 'identity.attestation.read_view',
    surface: 'both',
    auth: 'public',
    input: z.strictObject({
      subjectDid: decodableDid(),
      includeInactive: z.boolean().optional(),
      cursor: z.string().max(256).optional(),
      limit: z.int().min(1).max(50).optional(),
    }),
    handler(ctx, input) {
      const ownDid = options.localDid?.();
      const callerDid = ctx.actor.kind === 'anonymous' ? undefined : ctx.actor.id;
      const isSubject = (ownDid ?? callerDid) === input.subjectDid;

      const page = ctx.tx.repo(attestationRepo).query({ where: { subjectDid: input.subjectDid }, limit: 200 });
      if (!page.ok) return page;
      if (page.value.items.length === 0) return err(appError('NOT_FOUND'));

      const nowMs = ctx.clock.now();
      const filtered = page.value.items
        .filter(rec => {
          const isExpired = rec.data.status === 'active' && nowMs >= Date.parse(rec.data.effectiveExpiresAt);
          if (!input.includeInactive && (rec.data.status !== 'active' || isExpired)) return false;
          if (!isSubject) {
            if (rec.data.visibility === 'private') return false;
            if (!isDisplayableAttestation(rec.data)) return false;
          }
          return true;
        })
        .sort((a, b) => Date.parse(b.data.firstSeenAt) - Date.parse(a.data.firstSeenAt));

      // Cap displayed active attestations at 20 newest when includeInactive is false
      const maxItems = input.includeInactive ? (input.limit ?? 50) : Math.min(input.limit ?? 50, MAX_DISPLAYED_PER_SUBJECT);
      const items = filtered.slice(0, maxItems).map(rec => {
        const displayBadge =
          rec.data.kind === 'relay_email_check'
            ? rec.data.relayKeyCheck?.result === 'listed' && rec.data.issuerRelayOrigin
              ? `Email check claimed by relay ${new URL(rec.data.issuerRelayOrigin).host}`
              : 'Signed claim'
            : rec.data.kind === 'self_claim'
              ? 'Self-declared'
              : rec.data.kind === 'peer_met_in_person'
                ? 'Met in person - claimed by signer'
                : rec.data.kind === 'same_owner'
                  ? 'Same owner - both signed'
                  : 'Signed claim';

        return {
          id: rec.id,
          revision: rec.revision,
          ...rec.data,
          signerPseudonym: options.pseudonymOf?.(rec.data.issuerDid),
          signerFingerprint: formatFingerprint(fingerprintOf(rec.data.issuerDid)),
          displayBadge,
          assertionNote: ASSERTION_HONESTY_NOTE,
          endorsed: rec.data.endorsement !== undefined || rec.data.cosignature !== undefined,
          lastCheckedAt: rec.data.relayKeyCheck?.checkedAt ?? rec.data.updatedAt,
        };
      });

      return ok({ items });
    },
  });

  const listIssued = defineQuery({
    name: 'identity.attestation.list_issued',
    module: EVIDENCE_MODULE,
    capability: 'identity.attestation.read_issued',
    surface: 'vault',
    auth: 'required',
    input: z.strictObject({
      status: z.enum(['active', 'all']).optional(),
      cursor: z.string().max(256).optional(),
      limit: z.int().min(1).max(50).optional(),
    }),
    handler(ctx, input) {
      if (ctx.actor.kind === 'anonymous') return err(appError('UNAUTHENTICATED'));
      const ownDid = options.localDid?.() ?? ctx.actor.id;
      const page = ctx.tx.repo(attestationRepo).query({ where: { issuerDid: ownDid }, limit: 200 });
      if (!page.ok) return page;
      const onlyActive = (input.status ?? 'active') === 'active';
      const items = page.value.items
        .filter(r => !onlyActive || r.data.status === 'active')
        .slice(0, input.limit ?? 50)
        .map(r => ({ id: r.id, revision: r.revision, ...r.data }));
      return ok({ items });
    },
  });

  // In-process only (surface: 'vault')
  const listLinkage = defineQuery({
    name: 'identity.attestation.list_linkage',
    module: EVIDENCE_MODULE,
    capability: 'identity.attestation.read_linkage',
    surface: 'vault',
    auth: 'required',
    input: z.strictObject({
      did: decodableDid(),
      includeInactive: z.boolean().optional(),
    }),
    handler(ctx, input) {
      if (options.allowLinkageRead && !options.allowLinkageRead(ctx.actor)) {
        return err(appError('FORBIDDEN'));
      }
      const all = listAll(ctx.tx.repo(attestationRepo));
      const items: Array<{
        readonly otherDid: string;
        readonly attestationCid: string;
        readonly status: 'active' | 'revoked' | 'expired';
      }> = [];

      for (const rec of all) {
        if (rec.data.kind !== 'same_owner') continue;
        // Must be dual-signed (issuer + verified subject cosignature)
        if (!rec.data.cosignature || !verifyAttestationCosignature(rec.data.cid, rec.data.subjectDid, rec.data.cosignature)) {
          continue;
        }
        if (!input.includeInactive && rec.data.status !== 'active') continue;
        if (rec.data.issuerDid === input.did) {
          items.push({ otherDid: rec.data.subjectDid, attestationCid: rec.data.cid, status: rec.data.status });
        } else if (rec.data.subjectDid === input.did) {
          items.push({ otherDid: rec.data.issuerDid, attestationCid: rec.data.cid, status: rec.data.status });
        }
      }
      return ok({ items });
    },
  });

  /** Implements SameOwnerLinkPort for F07.S02.M01 KeyLinkagePort. */
  function sameOwnerLinkPort(txProvider: () => ReadScope): SameOwnerLinkPort {
    return {
      linked(didA, didB) {
        if (didA === didB) return true;
        const all = listAll(txProvider().repo(attestationRepo));
        return all.some(
          rec =>
            rec.data.kind === 'same_owner' &&
            rec.data.status === 'active' &&
            rec.data.cosignature !== undefined &&
            verifyAttestationCosignature(rec.data.cid, rec.data.subjectDid, rec.data.cosignature) &&
            ((rec.data.issuerDid === didA && rec.data.subjectDid === didB) ||
              (rec.data.issuerDid === didB && rec.data.subjectDid === didA)),
        );
      },
    };
  }

  return {
    issueAttestation,
    receiveAttestation,
    endorseAttestation,
    revokeAttestation,
    setAttestationVisibility,
    issueRelayAttestation,
    listForSubject,
    listIssued,
    listLinkage,
    sameOwnerLinkPort,
    all: [
      issueAttestation,
      receiveAttestation,
      endorseAttestation,
      revokeAttestation,
      setAttestationVisibility,
      issueRelayAttestation,
      listForSubject,
      listIssued,
      listLinkage,
    ] as const,
  };
}
