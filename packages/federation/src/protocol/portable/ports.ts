import { appError, err, ok, type AppError, type Logger, type MetricsRegistry, type Result } from '@classrup/kernel';
import { metadata } from '@classrup/privacy';
import type { ProtocolEnvelope } from '../signatures/index.ts';
import { portableErr, precisionForbiddenErr } from './errors.ts';

export const MAX_PORTABLE_ENVELOPE_BYTES = 65_536;
export const MAX_PARTICIPANTS_PAYLOAD_BYTES = 12_288;
export const MAX_INBOUND_STRING_CODE_POINTS = 10_000;

const CELL_RE = /^[0123456789bcdefghjkmnpqrstuvwxyz]+$/;
const UTC_ISO_END_RE = /Z$/;

export type PublicCellPort = (cell: string) => Result<string, AppError>;
export type CoarseTimePort = (iso: string) => Result<string, AppError>;

export interface MediaCheckInput {
  readonly bytes?: Uint8Array;
  readonly clean?: boolean;
  readonly gps?: boolean;
  readonly hasGps?: boolean;
  readonly gpsPresent?: boolean;
  readonly exifPresent?: boolean;
  readonly exifStripped?: boolean;
}

export type ImageCleanPort = (input: MediaCheckInput) => Result<void, AppError>;

/**
 * Matches @classrup/discovery's L2 public cell enforcement (N8) without importing Layer 2:
 * accepts empty L0 or lowercase geohash length 4 or 5.
 */
export function assertPublicCell(cell: string): Result<string, AppError> {
  if (typeof cell !== 'string' || (cell.length > 0 && !CELL_RE.test(cell))) {
    return err(appError('VALIDATION_FAILED', { fields: [{ path: 'cell', code: 'invalid_geohash' }] }));
  }
  if (cell.length === 0 || cell.length === 4 || cell.length === 5) {
    return ok(cell);
  }
  return precisionForbiddenErr('cell');
}

export function snapToPublicCell(rawCell: string): string {
  if (typeof rawCell !== 'string') return '';
  const trimmed = rawCell.trim().toLowerCase();
  if (trimmed.length === 0) return '';
  if (!CELL_RE.test(trimmed)) return trimmed;
  if (trimmed.length >= 5) return trimmed.slice(0, 5);
  return trimmed;
}

export function floorToPublicHour(iso: string, field = 'timestamp'): Result<string, AppError> {
  if (typeof iso !== 'string') {
    return portableErr('FEDERATION_PAYLOAD_INVALID', { field, reason: 'invalid_timestamp' });
  }
  const floored = metadata.publicTime(iso);
  if (!floored.ok) {
    return portableErr('FEDERATION_PAYLOAD_INVALID', { field, reason: 'invalid_timestamp' });
  }
  return ok(floored.value);
}

export function ceilToPublicHour(iso: string, field = 'timestamp'): Result<string, AppError> {
  if (typeof iso !== 'string') {
    return portableErr('FEDERATION_PAYLOAD_INVALID', { field, reason: 'invalid_timestamp' });
  }
  const parsedMs = Date.parse(iso);
  const floored = metadata.publicTime(iso);
  if (!floored.ok || Number.isNaN(parsedMs)) {
    return portableErr('FEDERATION_PAYLOAD_INVALID', { field, reason: 'invalid_timestamp' });
  }
  const flooredMs = Date.parse(floored.value);
  if (parsedMs === flooredMs) {
    return ok(floored.value);
  }
  const nextHourIso = new Date(flooredMs + 3_600_000).toISOString();
  const nextFloored = metadata.publicTime(nextHourIso);
  if (!nextFloored.ok) {
    return portableErr('FEDERATION_PAYLOAD_INVALID', { field, reason: 'invalid_timestamp' });
  }
  return ok(nextFloored.value);
}

export function assertCoarseTime(iso: string): Result<string, AppError> {
  if (typeof iso !== 'string' || !UTC_ISO_END_RE.test(iso)) {
    return portableErr('FEDERATION_EXPORT_FORBIDDEN_FIELD', { reason: 'fine_grained_timestamp' });
  }
  const parsedMs = Date.parse(iso);
  const floored = metadata.publicTime(iso);
  if (Number.isNaN(parsedMs) || !floored.ok || Date.parse(floored.value) !== parsedMs) {
    return portableErr('FEDERATION_EXPORT_FORBIDDEN_FIELD', { reason: 'fine_grained_timestamp' });
  }
  return ok(floored.value);
}

export function assertImageCleanForExport(input: MediaCheckInput): Result<void, AppError> {
  if (
    input.clean === false ||
    input.gps === true ||
    input.hasGps === true ||
    input.gpsPresent === true ||
    input.exifPresent === true ||
    input.exifStripped === false
  ) {
    return portableErr('FEDERATION_EXPORT_FORBIDDEN_FIELD', {
      field: 'media',
      reason: 'media_metadata_forbidden',
    });
  }
  if (input.bytes !== undefined) {
    const res = metadata.verifyImageClean(input.bytes);
    if (!res.clean) {
      return portableErr('FEDERATION_EXPORT_FORBIDDEN_FIELD', {
        field: 'media',
        reason: 'media_metadata_forbidden',
      });
    }
  }
  return ok(undefined);
}

export type StatementAudience =
  | 'public'
  | 'participants'
  | 'relay'
  | 'relay_local'
  | 'community'
  | 'relay_to_relay'
  | 'as_target';

export type AcknowledgerKind = 'none' | 'counterparty' | 'destination_relay' | 'as_target';
export type PrivacyClass = 'P0' | 'P1' | 'P2';
export type RoleResolutionMode =
  | 'principal'
  | 'relay'
  | 'relay_identity'
  | 'named_relay'
  | 'principal_or_named_relay'
  | 'delegated_authority_list'
  | 'delegated_canonicalizer'
  | 'relay_operator'
  | 'subscribed'
  | 'curator_or_relay'
  | 'principal_or_relay';

export interface RecipientMailbox {
  readonly did: string;
  readonly relayId: string;
  readonly mailboxId: string;
}

export interface StatementPublishInput {
  readonly type: string;
  readonly audience: StatementAudience;
  readonly payload: unknown;
  readonly recipients?: readonly RecipientMailbox[];
  readonly stream?: string;
  readonly sourceRecordId?: string;
  readonly destinationRelays?: readonly string[];
  readonly keyClass?: 'principal' | 'relay';
  readonly signingKeyId?: string;
}

export interface PublishedStatement {
  readonly cid: string;
  readonly seq: number;
  readonly prev: string | null;
  readonly stream: string;
  readonly envelope: ProtocolEnvelope;
  readonly syncState: 'prepared' | 'transport_acknowledged' | 'peer_accepted';
}

export interface TombstoneIssueInput {
  readonly targetCid?: string;
  readonly targetRecordKey?: string;
  readonly reason: string;
  readonly audience?: StatementAudience;
  readonly sourceRecordId?: string;
  readonly destinationRelays?: readonly string[];
}

export interface StatementPublisherPort {
  publish(input: StatementPublishInput): Promise<Result<PublishedStatement, AppError>> | Result<PublishedStatement, AppError>;
  issueTombstone(
    input: TombstoneIssueInput,
  ): Promise<Result<PublishedStatement, AppError>> | Result<PublishedStatement, AppError>;
}

export interface SubjectCanonicalizerPort {
  canonicalBytes(subjectRef: string, revision: number): Promise<Uint8Array | string> | Uint8Array | string;
  currentRevision(subjectRef: string): Promise<{ revisionNo: number; revisionHash: string }> | { revisionNo: number; revisionHash: string };
  partyRole(subjectRef: string, did: string, statementKey?: string, extra?: unknown): string | 'none';
  isCommitted?(subjectRef: string): boolean;
}

export interface AuthorityListEntry {
  readonly key: string;
  readonly role: 'decider' | 'cosigner';
  readonly firstListedReceiptAt: string;
}

export interface AuthorityListRecord {
  readonly publisherId: string;
  readonly version: number;
  readonly entries: readonly AuthorityListEntry[];
  readonly anchoredAt: string;
}

export interface DelegatedRoleRecord {
  readonly role: 'decider' | 'cosigner';
  readonly firstListedReceiptAt: string;
  readonly anchoredAt: string;
  readonly listVersion: number;
}

export interface DelegationsPort {
  listed(publisherId: string, key: string): DelegatedRoleRecord | undefined;
}

export interface OperatorKeysPort {
  of(relayId: string): readonly string[] | undefined;
}

export interface PortableDocKeys {
  readonly did: string;
  readonly activeKeys: readonly string[];
  readonly revokedKeys?: readonly string[];
}

export interface RelayKeyHistoryEntry {
  readonly key: string;
  readonly status: 'active' | 'retired' | 'revoked';
  readonly validFrom?: string;
  readonly retiredAt?: string;
  readonly overlapUntil?: string;
  readonly revokedAt?: string;
}

export interface RoleResolutionResolvers {
  readonly pinnedRelayKey?:
    | ReadonlyMap<string, readonly string[] | string>
    | ((relayId: string) => readonly string[] | string | undefined);
  readonly pinnedRelayKeys?: ReadonlyMap<string, readonly string[]> | ((relayId: string) => readonly string[] | undefined);
  readonly relayKeyHistory?:
    | ReadonlyMap<string, readonly RelayKeyHistoryEntry[]>
    | ((relayId: string) => readonly RelayKeyHistoryEntry[] | undefined);
  readonly portableDoc?: ReadonlyMap<string, PortableDocKeys> | ((did: string) => PortableDocKeys | undefined);
  readonly portableDocs?: ReadonlyMap<string, PortableDocKeys> | ((did: string) => PortableDocKeys | undefined);
  readonly delegations?: DelegationsPort | ((publisherId: string, key: string) => DelegatedRoleRecord | undefined);
  readonly authorityLists?: ReadonlyMap<string, readonly AuthorityListRecord[]> | ((publisherId: string) => readonly AuthorityListRecord[] | undefined);
  readonly operatorKeys?:
    | OperatorKeysPort
    | ReadonlyMap<string, readonly string[]>
    | ((relayId: string) => readonly string[] | undefined);
  readonly curatorLists?: ReadonlyMap<string, readonly string[]> | ((relayId: string) => readonly string[] | undefined);
  readonly subjectCanonicalizers?: ReadonlyMap<string, SubjectCanonicalizerPort> | ((subjectType: string) => SubjectCanonicalizerPort | undefined);
  readonly subscriptions?: ReadonlyMap<string, readonly string[]> | ((subscriberId?: string) => readonly string[] | undefined);
  readonly keyClassResolver?: (keyOrDid: string) => 'principal' | 'relay' | 'unknown';
  readonly compilerResolver?: (draftCid: string) => string | undefined;
}

export interface RoleResolutionContext {
  readonly envelope: {
    readonly type?: string;
    readonly author: string;
    readonly createdAt?: string;
    readonly payload: Readonly<Record<string, unknown>>;
    readonly ext?: Readonly<Record<string, unknown>>;
    readonly cid?: string;
  };
  readonly receiptAt?: string;
  readonly firstSeenAt?: string;
  readonly targetRelayId?: string;
  readonly draftAuthor?: string;
  readonly coSignerId?: string;
  readonly listingAuthor?: string;
  readonly buyerId?: string;
  readonly hostKeyId?: string;
  readonly moveSigner?: string;
  readonly targetAuthor?: string;
  readonly expectedAuthorDid?: string;
  readonly subjectParties?: readonly string[];
  readonly cycleGivers?: readonly string[];
  readonly expectedRole?: string;
  readonly metrics?: MetricsRegistry;
  readonly logger?: Logger;
}

export interface ResolvedSignerRole {
  readonly type: string;
  readonly role: string;
  readonly keyClass: 'principal' | 'relay';
  readonly signerKey: string;
  readonly author: string;
  readonly verifiedBy: RoleResolutionMode;
}

export interface RoleResolverPort {
  roleFor(
    type: string,
    context: RoleResolutionContext,
    resolvers?: RoleResolutionResolvers,
  ): Result<ResolvedSignerRole, AppError>;
}
