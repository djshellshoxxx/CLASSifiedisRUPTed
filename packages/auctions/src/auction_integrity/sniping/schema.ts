// F04.S02.M02 domain schemas (PS-038-01), repositories, command/query I/O (PS-038-04) and events.
import { defineEvent, defineRepo, isUuidV7, strictObject, timestamp, z } from '@classrup/kernel';
import { jsonWithinBudget } from './bounds.ts';
import {
  EXTENSION_SCHEMA_ID,
  EXTENSION_STATEMENT_TYPE,
  MAX_EXTENSIONS,
  MAX_EXTENSION_ENVELOPE_BYTES,
} from './constants.ts';

const uuidV7String = () => z.string().refine((v): boolean => isUuidV7(v), { params: { code: 'INVALID_UUIDV7' } });
const cidString = () => z.string().regex(/^sha256-[A-Za-z0-9_-]{43}$/, { message: 'INVALID_CID' });
const signatureString = () => z.string().regex(/^[A-Za-z0-9_-]{86}$/, { message: 'INVALID_SIGNATURE' });
/** Safe integers only: bid ledger sequences are integers well below 2^53 (CTR-ID-001 ID-4 style counters). */
const positiveSafeInt = () => z.int().min(1).max(Number.MAX_SAFE_INTEGER);

/** Payload of classrup.auctions.extension/v1; it names no bidder, DID or key (PS-038-01.R02, T16). */
export const extensionPayloadSchema = strictObject({
  auctionId: uuidV7String(),
  termsCid: cidString(),
  seq: z.int().min(1).max(MAX_EXTENSIONS),
  triggerBidSeq: positiveSafeInt(),
  previousEndsAt: timestamp(),
  newEndsAt: timestamp(),
  hostTime: timestamp(),
  rulesVersion: z.string().min(1).max(32),
});
export type ExtensionPayload = z.output<typeof extensionPayloadSchema>;

/**
 * CTR-FED-001 envelope (FED-7) signed directly by the host key; ext.stream chains one auction's extensions (FED-8).
 * `ext` is a loose object: additive members of a later v1.x and the FED-7 members (signerKey, crit) are policed by
 * verifyProtocolEnvelope and covered by the signature; the whole envelope stays within MAX_EXTENSION_ENVELOPE_BYTES.
 */
export const extensionEnvelopeSchema = strictObject({
  v: z.literal(1),
  type: z.literal(EXTENSION_STATEMENT_TYPE),
  cid: cidString(),
  author: z.string().min(8).max(128),
  createdAt: timestamp(),
  seq: z.int().min(1).max(MAX_EXTENSIONS),
  prev: cidString().nullable(),
  payload: extensionPayloadSchema,
  ext: z.looseObject({ stream: z.string().min(1).max(64) }),
  sig: signatureString(),
});
export type ExtensionEnvelope = z.output<typeof extensionEnvelopeSchema>;

/** Stored Extension (classrup.auctions.extension/v1, P0, RET-EVIDENCE): one immutable row per extension. */
export const extensionSchema = strictObject({
  id: uuidV7String(),
  tenantId: uuidV7String(),
  auctionId: uuidV7String(),
  termsCid: cidString(),
  seq: z.int().min(1).max(MAX_EXTENSIONS),
  triggerBidSeq: positiveSafeInt(),
  previousEndsAt: timestamp(),
  newEndsAt: timestamp(),
  hostTime: timestamp(),
  rulesVersion: z.string().min(1).max(32),
  /** Ed25519 host signature (base64url) of the signed envelope. */
  hostSignature: signatureString(),
  statementCid: cidString(),
  envelope: extensionEnvelopeSchema,
});
export type ExtensionData = z.output<typeof extensionSchema>;

export function extensionRecordId(auctionId: string, seq: number): string {
  return `${auctionId}:${String(seq).padStart(2, '0')}`;
}

export function triggerKey(auctionId: string, triggerBidSeq: number): string {
  return `${auctionId}\u0001${triggerBidSeq}`;
}

/** Unique (tenant, auction, seq) comes from the record id; trigger gives the idempotency lookup (PS-038-06.R01). */
export const extensionRepo = defineRepo({
  type: 'auctions.extension',
  schema: extensionSchema,
  indexes: {
    auction: (d) => d.auctionId,
    trigger: (d) => triggerKey(d.auctionId, d.triggerBidSeq),
    hostTime: (d) => d.hostTime,
  },
});

/** Per-auction bookkeeping for the history cache: final mark (after auctions.auction.closed) and import state. */
export const extensionMetaSchema = strictObject({
  auctionId: uuidV7String(),
  final: z.boolean(),
  finalizedAt: timestamp().optional(),
  /** Import of an open auction stays read-only until a live host statement is accepted (PS-038-10). */
  readOnlyImport: z.boolean(),
  extensionCount: z.int().min(0).max(MAX_EXTENSIONS),
  /** Retention anchor: last extension host time, the finalization time when later, or the receipt of retained evidence. */
  anchorAt: timestamp(),
  /** Host only: newest bid sequence this module decided (with or without an extension); a trigger is never decided twice. */
  lastTriggerBidSeq: positiveSafeInt().optional(),
});
export type ExtensionMeta = z.output<typeof extensionMetaSchema>;

export const extensionMetaRepo = defineRepo({
  type: 'auctions.extension_meta',
  schema: extensionMetaSchema,
  indexes: { anchorAt: (d) => d.anchorAt },
});

/** Host-signed envelopes that are ahead of the verified chain; re-evaluated when the gap closes. */
export const quarantineSchema = strictObject({
  auctionId: uuidV7String(),
  statementCid: cidString(),
  seq: z.int().min(1).max(MAX_EXTENSIONS),
  reason: z.string().min(1).max(64),
  receivedAt: timestamp(),
  envelope: extensionEnvelopeSchema,
});
export type QuarantineData = z.output<typeof quarantineSchema>;

export const extensionQuarantineRepo = defineRepo({
  type: 'auctions.extension_quarantine',
  schema: quarantineSchema,
  indexes: { auction: (d) => d.auctionId, seq: (d) => `${d.auctionId}\u0001${String(d.seq).padStart(2, '0')}` },
});

export function quarantineRecordId(auctionId: string, cid: string): string {
  return `${auctionId}:${cid}`;
}

// ------------------------------------------------------------------ commands and queries (PS-038-04)

export const TRIGGER_KINDS = ['manual', 'proxy', 'auto', 'retraction'] as const;
export type TriggerKind = (typeof TRIGGER_KINDS)[number];

/** Internal command called inside the host bid transaction; carries host-side data only (PS-038-02.R01). */
export const applyExtensionInput = strictObject({
  auctionId: uuidV7String(),
  triggerBidSeq: positiveSafeInt(),
  triggerKind: z.enum(TRIGGER_KINDS),
  hasVisibleAmount: z.boolean(),
  hostTime: timestamp(),
  fenceToken: z.int().min(0).max(Number.MAX_SAFE_INTEGER),
});
export type ApplyExtensionInput = z.input<typeof applyExtensionInput>;

export const applyExtensionOutput = strictObject({
  extended: z.boolean(),
  seq: z.int().min(1).max(MAX_EXTENSIONS).optional(),
  newEndsAt: timestamp().optional(),
  extensionsLeft: z.int().min(0).max(MAX_EXTENSIONS),
  extension: extensionEnvelopeSchema.optional(),
});
export type ApplyExtensionOutput = z.output<typeof applyExtensionOutput>;

export const RECEIVE_VIA = ['receipt', 'history'] as const;

/** `envelope` is an object (from a bid receipt) or its JSON text (from the history); both are re-parsed strictly. */
export const receiveExtensionInput = strictObject({
  envelope: z.union([
    z.string().max(MAX_EXTENSION_ENVELOPE_BYTES * 4),
    // size, depth and node budget are checked by a bounded walk BEFORE anything is serialized (cyclic or huge input costs O(budget))
    z.record(z.string(), z.unknown()).refine((o) => jsonWithinBudget(o, MAX_EXTENSION_ENVELOPE_BYTES), { params: { code: 'ENVELOPE_TOO_LARGE' } }),
  ]),
  via: z.enum(RECEIVE_VIA).optional(),
});
export type ReceiveExtensionInput = z.input<typeof receiveExtensionInput>;

export const receiveExtensionOutput = strictObject({
  accepted: z.boolean(),
  quarantined: z.boolean().optional(),
  code: z.string().optional(),
  currentEndsAt: timestamp(),
});
export type ReceiveExtensionOutput = z.output<typeof receiveExtensionOutput>;

export const extensionViewSchema = extensionSchema.extend({ revision: z.int().min(1) });
export type ExtensionView = z.output<typeof extensionViewSchema>;

export const listExtensionsInput = strictObject({ auctionId: uuidV7String() });
export const listExtensionsOutput = strictObject({
  items: z.array(extensionViewSchema).max(MAX_EXTENSIONS),
  extensionsLeft: z.int().min(0).max(MAX_EXTENSIONS),
  rulesVersion: z.string().min(1).max(32),
  final: z.boolean(),
  readOnly: z.boolean(),
});
export type ListExtensionsOutput = z.output<typeof listExtensionsOutput>;

export const previewExtensionInput = strictObject({ auctionId: uuidV7String(), hostTime: timestamp().optional() });
export const previewExtensionOutput = strictObject({
  inFinalWindow: z.boolean(),
  remainingMs: z.int().min(0),
  wouldExtendTo: timestamp().optional(),
  extensionsLeft: z.int().min(0).max(MAX_EXTENSIONS),
});
export type PreviewExtensionOutput = z.output<typeof previewExtensionOutput>;

// ------------------------------------------------------------------ events

/** auctions.auction.extended (P0): derived on the host by apply and in a vault when a verified statement arrives. */
export const extendedPayloadSchema = strictObject({
  auctionId: uuidV7String(),
  seq: z.int().min(1).max(MAX_EXTENSIONS),
  triggerBidSeq: positiveSafeInt(),
  previousEndsAt: timestamp(),
  newEndsAt: timestamp(),
  extensionsLeft: z.int().min(0).max(MAX_EXTENSIONS),
  hostTime: timestamp(),
});
export type ExtendedPayload = z.output<typeof extendedPayloadSchema>;
export const auctionExtendedEvent = defineEvent('auctions.auction.extended', 1, 'P0', extendedPayloadSchema);

/**
 * auctions.extension.cap_reached (P0, relay-local, implementation-specific): a qualifying bid was refused an extension
 * because the cap was reached. It only carries the post-commit signal for classrup_auctions_extension_cap_reached_total
 * so that a rolled back bid never leaves a count behind; it is not part of the public event catalogue of the spec.
 */
export const extensionCapReachedPayloadSchema = strictObject({ auctionId: uuidV7String(), triggerBidSeq: positiveSafeInt() });
export const extensionCapReachedEvent = defineEvent('auctions.extension.cap_reached', 1, 'P0', extensionCapReachedPayloadSchema);

/** Consumed events: local views of events owned by F04.S01.M03 and F10.S01.M04 (only the fields read here). */
export const auctionClosedView = defineEvent('auctions.auction.closed', 1, 'P0', z.object({ auctionId: uuidV7String() }));
export const deletionCompletedView = defineEvent('privacy.deletion.completed', 1, 'P1', z.object({ requestId: z.string().optional() }));

// ------------------------------------------------------------------ field classification (F10.S02.M02, PS-038-07.R04)

export interface ExtensionFieldClassification {
  readonly class: 'P0' | 'P1' | 'P2' | 'P3' | 'P4';
  readonly level?: 'L0' | 'L1' | 'L2' | 'L3' | 'L4';
  readonly redact?: 'drop' | 'hash' | 'truncate' | 'snap';
}

export type ExtensionClassificationMap = Readonly<Record<string, ExtensionFieldClassification>>;

/** Every Extension field is P0 public and signed by the host (no DID, key, alias or bidder reference). */
export const EXTENSION_CLASSIFICATION: ExtensionClassificationMap = Object.freeze(
  Object.fromEntries(
    [
      'id', 'tenantId', 'auctionId', 'termsCid', 'seq', 'triggerBidSeq', 'previousEndsAt', 'newEndsAt',
      'hostTime', 'rulesVersion', 'hostSignature', 'statementCid', 'envelope',
    ].map((k) => [k, { class: 'P0' as const }]),
  ),
);

export { EXTENSION_SCHEMA_ID };
