// F04.S02.M02 Anti-sniping soft close: rules version softclose-v1 and module-wide constants (PS-038-01.R03).

export const SNIPING_MODULE_ID = 'F04.S02.M02';

/** Statement type and storage schema of one immutable extension (CTR-FED-001 envelope, signer role host key). */
export const EXTENSION_SCHEMA_ID = 'classrup.auctions.extension/v1';
export const EXTENSION_STATEMENT_TYPE = EXTENSION_SCHEMA_ID;

/** Rules version signed by the seller as softCloseRulesVersion in the auction terms and echoed in host_acceptance. */
export const SOFT_CLOSE_RULES_VERSION = 'softclose-v1';

/** A bid with at most this much time left (inclusive, host time) and strictly before the end extends the auction. */
export const SOFT_CLOSE_WINDOW_MS = 120_000;
/** Each qualifying bid moves the end this far into the future. */
export const SOFT_CLOSE_EXTENSION_MS = 120_000;
/** Hard cap: every auction ends at its scheduled end plus at most 30 extensions. */
export const MAX_EXTENSIONS = 30;
/** MAX_EXTENSIONS times SOFT_CLOSE_EXTENSION_MS, the largest total shift of the end (60 minutes). */
export const MAX_TOTAL_EXTENSION_MS = 3_600_000;
/** A host alert fires for every extension numbered at or above this value (PS-038-07, abuse controls). */
export const EXTENSION_ALERT_THRESHOLD = 25;

export interface SoftCloseRules {
  readonly version: string;
  readonly windowMs: number;
  readonly extensionMs: number;
  readonly maxExtensions: number;
  readonly maxTotalMs: number;
}

/** Frozen constants of rules version softclose-v1; they never change during a running auction (PS-038-01.R03). */
export const SOFTCLOSE_V1: SoftCloseRules = Object.freeze({
  version: SOFT_CLOSE_RULES_VERSION,
  windowMs: SOFT_CLOSE_WINDOW_MS,
  extensionMs: SOFT_CLOSE_EXTENSION_MS,
  maxExtensions: MAX_EXTENSIONS,
  maxTotalMs: MAX_TOTAL_EXTENSION_MS,
});

/** Looks a rules version up; unknown versions are refused (fail closed), never defaulted. */
export function rulesFor(version: string): SoftCloseRules | undefined {
  return version === SOFT_CLOSE_RULES_VERSION ? SOFTCLOSE_V1 : undefined;
}

/**
 * A signed extension statement is about 800 bytes; this bound keeps vault ingestion and the quarantine
 * (which only ever holds already host-signed envelopes) cheap and bounded (PS-038-07).
 */
export const MAX_EXTENSION_ENVELOPE_BYTES = 4096;
/** At most this many host-signed but not yet applicable (ahead of the chain) envelopes are retained per auction. */
export const QUARANTINE_CAP_PER_AUCTION = 64;

/**
 * Retention (PS-038-07): vault caches keep extensions RET-EVIDENCE; hosts default to 90 days after close. The host default is
 * applied through the same RetentionPurgePort with olderThan = hostRetentionCutoffIso(now): the retention anchor of a closed
 * auction is its finalization time, so a purge older than now minus 90 days removes it exactly 90 days after close.
 */
export const HOST_RETENTION_AFTER_CLOSE_DAYS = 90;
export const EXTENSION_RETENTION_CLASS = 'RET-EVIDENCE' as const;

/** Export section name registered with F10.S01.M03 (PS-038-07.R04, PS-038-10.R01). */
export const EXTENSION_EXPORT_SECTION = 'auctions.extensions';

/**
 * Content-free push template for a host-side extension (N17); the notification carries no bid data. The key follows the
 * F13 registry shape notify.tpl.<category>.<name> (13_Notifications mod_inapp domain_schema); registering the key itself
 * is a handoff to F13 (it lists auctions.outbid, won, unsold, closed and voided, not extended).
 */
export const EXTENSION_PUSH_TEMPLATE_KEY = 'notify.tpl.auctions.extended';
export const EXTENSION_PUSH_CATEGORY = 'auctions';
/** ref.type of the F13 reference registry for an auction (ref is { type, id }, never a bare string). */
export const EXTENSION_PUSH_REF_TYPE = 'auction';

/** Registry entry for F11.S01.M01 (N2): the signer role of this statement type is the host key named in the terms. */
export const EXTENSION_STATEMENT_REGISTRATION = Object.freeze({
  type: EXTENSION_STATEMENT_TYPE,
  version: 1,
  privacy: 'P0',
  signerRole: 'host_key',
  moduleId: SNIPING_MODULE_ID,
  retention: EXTENSION_RETENTION_CLASS,
} as const);

/** Envelope stream that chains the extensions of one auction (CTR-FED-001 FED-8: per author, signer and ext.stream). */
export function extensionStreamOf(auctionId: string): string {
  return `auction:${auctionId}`;
}
