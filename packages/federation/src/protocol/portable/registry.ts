import { err, ok, type AppError, type Counter, type MetricsRegistry, type Result } from '@classrup/kernel';
import {
  type AcknowledgerKind,
  type AuthorityListRecord,
  type PrivacyClass,
  type RelayKeyHistoryEntry,
  type ResolvedSignerRole,
  type RoleResolutionContext,
  type RoleResolutionMode,
  type RoleResolutionResolvers,
  type RoleResolverPort,
  type StatementAudience,
} from './ports.ts';
import { portableErr } from './errors.ts';

const DAY_MS = 86_400_000;
const FOURTEEN_DAYS_MS = 14 * DAY_MS;

export interface StatementRegistryEntry {
  readonly type: string;
  readonly owner: string;
  readonly audience: StatementAudience;
  readonly signerRole: string;
  readonly roleResolution: RoleResolutionMode;
  readonly keyClass: 'principal' | 'relay' | 'principal_or_relay';
  readonly privacyClass: PrivacyClass;
  readonly acknowledger: AcknowledgerKind;
  readonly maxAgeDays: number | null;
  readonly maxAgeMs: number | null;
  readonly payloadSchema: string;
  readonly subjectKey?: string;
  readonly versionField?: string;
  readonly statementClass?: string;
  readonly commitment?: boolean;
  readonly aliasOf?: string;
}

interface RawRowSpec {
  readonly type: string;
  readonly owner: string;
  readonly audience: StatementAudience;
  readonly signerRole: string;
  readonly roleResolution?: RoleResolutionMode;
  readonly privacyClass?: PrivacyClass;
  readonly acknowledger?: AcknowledgerKind;
  readonly maxAgeDays: number | null;
  readonly subjectKey?: string;
  readonly versionField?: string;
  readonly statementClass?: string;
  readonly commitment?: boolean;
}

function defaultAcknowledger(audience: StatementAudience): AcknowledgerKind {
  if (audience === 'participants') return 'counterparty';
  if (audience === 'relay' || audience === 'community') return 'destination_relay';
  if (audience === 'as_target') return 'as_target';
  return 'none';
}

function defaultPrivacyClass(audience: StatementAudience): PrivacyClass {
  if (audience === 'participants') return 'P2';
  if (audience === 'relay' || audience === 'community') return 'P1';
  return 'P0';
}

function inferKeyClass(mode: RoleResolutionMode): 'principal' | 'relay' | 'principal_or_relay' {
  if (mode === 'relay' || mode === 'relay_identity' || mode === 'named_relay' || mode === 'subscribed') return 'relay';
  if (mode === 'principal_or_relay' || mode === 'curator_or_relay' || mode === 'principal_or_named_relay') {
    return 'principal_or_relay';
  }
  return 'principal';
}

function buildEntry(spec: RawRowSpec): StatementRegistryEntry {
  const mode = spec.roleResolution ?? 'principal';
  return Object.freeze({
    type: spec.type,
    owner: spec.owner,
    audience: spec.audience,
    signerRole: spec.signerRole,
    roleResolution: mode,
    keyClass: inferKeyClass(mode),
    privacyClass: spec.privacyClass ?? defaultPrivacyClass(spec.audience),
    acknowledger: spec.acknowledger ?? defaultAcknowledger(spec.audience),
    maxAgeDays: spec.maxAgeDays,
    maxAgeMs: spec.maxAgeDays === null ? null : spec.maxAgeDays * DAY_MS,
    payloadSchema: spec.type,
    subjectKey: spec.subjectKey ?? 'recordKey:author',
    versionField: spec.versionField ?? 'seq',
    statementClass: spec.statementClass ?? (spec.commitment ? 'commitment' : spec.audience === 'public' ? 'public' : 'statement'),
    ...(spec.commitment ? { commitment: true } : {}),
  });
}

function buildAlias(
  type: string,
  owner: string,
  target: StatementRegistryEntry,
  signerRole: string,
): StatementRegistryEntry {
  return Object.freeze({
    type,
    owner,
    audience: target.audience,
    signerRole,
    roleResolution: target.roleResolution,
    keyClass: target.keyClass,
    privacyClass: target.privacyClass,
    acknowledger: target.acknowledger,
    maxAgeDays: target.maxAgeDays,
    maxAgeMs: target.maxAgeMs,
    payloadSchema: target.payloadSchema,
    ...(target.subjectKey !== undefined ? { subjectKey: target.subjectKey } : {}),
    ...(target.versionField !== undefined ? { versionField: target.versionField } : {}),
    ...(target.statementClass !== undefined ? { statementClass: target.statementClass } : {}),
    ...(target.commitment ? { commitment: true } : {}),
    aliasOf: target.type,
  });
}

const CANONICAL_ROWS: readonly RawRowSpec[] = [
  // Portable P0 projections + F11 protocol statements (exact mod_portable table)
  {
    type: 'classrup.bazaar.listing/v1',
    owner: 'F01.S01.M03',
    audience: 'public',
    signerRole: 'listing author',
    maxAgeDays: 120,
    subjectKey: 'recordKey:payload.listingId',
    versionField: 'listingRevision',
    statementClass: 'public_projection',
  },
  {
    type: 'classrup.identity.profile/v1',
    owner: 'F07.S02.M02',
    audience: 'public',
    signerRole: 'profile owner',
    maxAgeDays: 400,
    subjectKey: 'recordKey:payload.did',
    statementClass: 'public_projection',
  },
  {
    type: 'classrup.services.offering/v1',
    owner: 'F03.S01.M01',
    audience: 'public',
    signerRole: 'provider',
    maxAgeDays: 400,
    subjectKey: 'recordKey:payload.offeringId',
    versionField: 'seq',
    statementClass: 'public_projection',
  },
  {
    type: 'classrup.rentals.offering/v1',
    owner: 'F05.S01.M01',
    audience: 'public',
    signerRole: 'owner',
    maxAgeDays: 400,
    subjectKey: 'recordKey:payload.offeringId',
    versionField: 'revision',
    statementClass: 'public_projection',
  },
  {
    type: 'classrup.rentals.busy_blocks/v1',
    owner: 'F05.S01.M01',
    audience: 'public',
    signerRole: 'owner of the offering',
    maxAgeDays: 1,
    subjectKey: 'busy:payload.offeringId',
    statementClass: 'public_projection',
  },
  {
    type: 'classrup.federation.tombstone/v1',
    owner: 'F11.S01.M02',
    audience: 'as_target',
    signerRole: 'target author',
    acknowledger: 'as_target',
    privacyClass: 'P0',
    maxAgeDays: null,
    subjectKey: 'target',
    statementClass: 'control',
  },
  {
    type: 'classrup.federation.relay_removal/v1',
    owner: 'F11.S01.M02',
    audience: 'public',
    signerRole: 'hosting relay',
    roleResolution: 'relay',
    maxAgeDays: null,
    subjectKey: 'target',
    statementClass: 'advisory',
  },
  {
    type: 'classrup.federation.ack/v1',
    owner: 'F11.S01.M02',
    audience: 'participants',
    signerRole: 'recipient principal or addressed relay',
    roleResolution: 'principal_or_named_relay',
    acknowledger: 'none',
    privacyClass: 'P2',
    maxAgeDays: 60,
    subjectKey: 'ackedCid',
    statementClass: 'control',
  },
  {
    type: 'classrup.federation.peer_offer/v1',
    owner: 'F11.S03.M01',
    audience: 'relay_to_relay',
    signerRole: 'proposing relay',
    roleResolution: 'relay',
    maxAgeDays: 14,
    statementClass: 'control',
  },
  {
    type: 'classrup.federation.peer_accept/v1',
    owner: 'F11.S03.M01',
    audience: 'relay_to_relay',
    signerRole: 'accepting relay',
    roleResolution: 'relay',
    maxAgeDays: null,
    statementClass: 'control',
  },
  {
    type: 'classrup.federation.key_rotation/v1',
    owner: 'F11.S03.M01',
    audience: 'public',
    signerRole: 'current pinned relay key',
    roleResolution: 'relay',
    maxAgeDays: null,
    statementClass: 'control',
  },
  {
    type: 'classrup.federation.relay_identity/v1',
    owner: 'F11.S03.M01',
    audience: 'public',
    signerRole: 'relay key named in payload',
    roleResolution: 'relay_identity',
    maxAgeDays: 30,
    statementClass: 'control',
  },
  {
    type: 'classrup.federation.blocklist/v1',
    owner: 'F11.S03.M02',
    audience: 'public',
    signerRole: 'any publisher',
    roleResolution: 'principal_or_relay',
    maxAgeDays: 180,
    statementClass: 'advisory',
  },
  {
    type: 'classrup.federation.move/v1',
    owner: 'F11.S03.M03',
    audience: 'public',
    signerRole: 'subject device key or pinned relay key',
    roleResolution: 'principal_or_relay',
    maxAgeDays: 210,
    subjectKey: 'move:subject',
    statementClass: 'commitment',
    commitment: true,
  },
  {
    type: 'classrup.federation.move_cancel/v1',
    owner: 'F11.S03.M03',
    audience: 'public',
    signerRole: 'subject non-move key',
    maxAgeDays: 210,
    subjectKey: 'move:subject',
    statementClass: 'control',
  },

  // F01 LocalBazaar contributed rows
  { type: 'classrup.bazaar.promotion/v1', owner: 'F01.S01.M03', audience: 'public', signerRole: 'relay operator key', roleResolution: 'named_relay', maxAgeDays: null },
  { type: 'classrup.bazaar.offer/v1', owner: 'F01.S04.M01', audience: 'participants', signerRole: 'buyer', maxAgeDays: null },
  { type: 'classrup.bazaar.offer_withdrawal/v1', owner: 'F01.S04.M01', audience: 'participants', signerRole: 'buyer', maxAgeDays: null },
  { type: 'classrup.bazaar.offer_decision/v1', owner: 'F01.S04.M01', audience: 'participants', signerRole: 'listing author', maxAgeDays: null },
  { type: 'classrup.bazaar.negotiation_round/v1', owner: 'F01.S04.M02', audience: 'participants', signerRole: 'proposer', maxAgeDays: null },
  { type: 'classrup.bazaar.negotiation_close/v1', owner: 'F01.S04.M02', audience: 'participants', signerRole: 'closing party', maxAgeDays: null },
  { type: 'classrup.bazaar.negotiation_confirm/v1', owner: 'F01.S04.M02', audience: 'participants', signerRole: 'seller', maxAgeDays: null },
  { type: 'classrup.bazaar.giveaway_request/v1', owner: 'F01.S02.M03', audience: 'participants', signerRole: 'requester', maxAgeDays: null },
  { type: 'classrup.bazaar.giveaway_withdrawal/v1', owner: 'F01.S02.M03', audience: 'participants', signerRole: 'requester', maxAgeDays: null },
  { type: 'classrup.bazaar.giveaway_selection/v1', owner: 'F01.S02.M03', audience: 'participants', signerRole: 'listing author', maxAgeDays: null },
  { type: 'classrup.bazaar.giveaway_decision/v1', owner: 'F01.S02.M03', audience: 'participants', signerRole: 'listing author', maxAgeDays: null },
  { type: 'classrup.bazaar.reservation/v1', owner: 'F01.S03.M01', audience: 'participants', signerRole: 'listing author', maxAgeDays: null, subjectKey: 'reservation:<listingId>:<variantId|_>', commitment: true },
  { type: 'classrup.bazaar.reservation_release/v1', owner: 'F01.S03.M01', audience: 'participants', signerRole: 'signer of the released reservation', maxAgeDays: null },

  // F02 LocalMutiny contributed rows
  { type: 'classrup.mutiny.proposal_revision/v1', owner: 'F02.S01.M04', audience: 'participants', signerRole: 'party of the subject or cycle coordinator', maxAgeDays: null },
  { type: 'classrup.mutiny.proposal_response/v1', owner: 'F02.S01.M01', audience: 'participants', signerRole: 'head author', maxAgeDays: null },
  { type: 'classrup.mutiny.cycle_withdrawal/v1', owner: 'F02.S03.M03', audience: 'participants', signerRole: 'withdrawing participant', maxAgeDays: null },
  { type: 'classrup.mutiny.handover_attestation/v1', owner: 'F02.S03.M04', audience: 'participants', signerRole: 'leg party', maxAgeDays: null },
  { type: 'classrup.mutiny.recovery_action/v1', owner: 'F02.S03.M04', audience: 'participants', signerRole: 'cycle participant', maxAgeDays: null },
  { type: 'classrup.mutiny.matching_profile/v1', owner: 'F02.S02.M04', audience: 'public', signerRole: 'subject did', maxAgeDays: null },
  { type: 'classrup.mutiny.cycle_suggestion/v1', owner: 'F02.S02.M03', audience: 'participants', signerRole: 'computing relay', roleResolution: 'relay', acknowledger: 'none', maxAgeDays: null },
  { type: 'classrup.mutiny.item_valuation_projection/v1', owner: 'F02.S04.M03', audience: 'public', signerRole: 'item owner', maxAgeDays: null },
  { type: 'classrup.mutiny.valuation_flag/v1', owner: 'F02.S04.M03', audience: 'participants', signerRole: 'participant or item owner', maxAgeDays: null },

  // F03 Services contributed rows
  { type: 'classrup.services.availability_summary/v1', owner: 'F03.S01.M02', audience: 'public', signerRole: 'provider', maxAgeDays: null },
  { type: 'classrup.services.quote_request/v1', owner: 'F03.S02.M01', audience: 'participants', signerRole: 'client', maxAgeDays: null },
  { type: 'classrup.services.quote/v1', owner: 'F03.S02.M01', audience: 'participants', signerRole: 'provider', maxAgeDays: null },
  { type: 'classrup.services.quote_acceptance/v1', owner: 'F03.S02.M01', audience: 'participants', signerRole: 'client', maxAgeDays: null },
  { type: 'classrup.services.quote_decline/v1', owner: 'F03.S02.M01', audience: 'participants', signerRole: 'client or provider', maxAgeDays: null },
  { type: 'classrup.services.booking_confirmation/v1', owner: 'F03.S02.M01', audience: 'participants', signerRole: 'provider', maxAgeDays: null },
  { type: 'classrup.services.booking_cancellation/v1', owner: 'F03.S02.M01', audience: 'participants', signerRole: 'client or provider', maxAgeDays: null },
  { type: 'classrup.services.milestone_submission/v1', owner: 'F03.S02.M02', audience: 'participants', signerRole: 'provider', maxAgeDays: null },
  { type: 'classrup.services.milestone_approval/v1', owner: 'F03.S02.M02', audience: 'participants', signerRole: 'client', maxAgeDays: null },
  { type: 'classrup.services.milestone_changes_request/v1', owner: 'F03.S02.M02', audience: 'participants', signerRole: 'client', maxAgeDays: null },
  { type: 'classrup.services.booking_completion/v1', owner: 'F03.S02.M02', audience: 'participants', signerRole: 'client and provider', maxAgeDays: null },
  { type: 'classrup.services.dispute_notice/v1', owner: 'F03.S02.M03', audience: 'participants', signerRole: 'opener', maxAgeDays: null },
  { type: 'classrup.services.dispute_withdrawal/v1', owner: 'F03.S02.M03', audience: 'participants', signerRole: 'notice opener', maxAgeDays: null },

  // F04 Auctions contributed rows (exact mod_portable table)
  { type: 'classrup.auctions.auction/v1', owner: 'F04.S01.M01', audience: 'public', signerRole: 'seller key sellerId', maxAgeDays: null },
  { type: 'classrup.auctions.auction_cancel/v1', owner: 'F04.S01.M01', audience: 'public', signerRole: 'seller key sellerId', maxAgeDays: null },
  { type: 'classrup.auctions.bid/v1', owner: 'F04.S01.M02', audience: 'relay', signerRole: 'bidder key bidderId', maxAgeDays: null },
  { type: 'classrup.auctions.bid_retraction/v1', owner: 'F04.S01.M02', audience: 'relay', signerRole: 'bidder key bidderId', maxAgeDays: null },
  { type: 'classrup.auctions.non_payment_report/v1', owner: 'F04.S01.M03', audience: 'relay', signerRole: 'seller key sellerId', maxAgeDays: null },
  { type: 'classrup.auctions.second_chance_offer/v1', owner: 'F04.S01.M03', audience: 'participants', signerRole: 'seller key sellerId', maxAgeDays: null },
  { type: 'classrup.auctions.second_chance_response/v1', owner: 'F04.S01.M03', audience: 'participants', signerRole: 'nominated candidate key', maxAgeDays: null },
  { type: 'classrup.auctions.host_acceptance/v1', owner: 'F04.S01.M01', audience: 'public', signerRole: 'host key named in terms', roleResolution: 'named_relay', maxAgeDays: null },
  { type: 'classrup.auctions.auction_opened/v1', owner: 'F04.S01.M01', audience: 'public', signerRole: 'host key named in terms', roleResolution: 'named_relay', maxAgeDays: null },
  { type: 'classrup.auctions.host_cancel/v1', owner: 'F04.S01.M01', audience: 'public', signerRole: 'host key named in terms', roleResolution: 'named_relay', maxAgeDays: null },
  { type: 'classrup.auctions.result/v1', owner: 'F04.S01.M03', audience: 'public', signerRole: 'host key named in terms', roleResolution: 'named_relay', maxAgeDays: null },
  { type: 'classrup.auctions.bid_receipt/v1', owner: 'F04.S01.M02', audience: 'participants', signerRole: 'host key named in terms', roleResolution: 'named_relay', acknowledger: 'none', maxAgeDays: null },
  { type: 'classrup.auctions.retraction_receipt/v1', owner: 'F04.S01.M02', audience: 'participants', signerRole: 'host key named in terms', roleResolution: 'named_relay', acknowledger: 'none', maxAgeDays: null },
  { type: 'classrup.auctions.bid_outbid/v1', owner: 'F04.S01.M02', audience: 'participants', signerRole: 'host key named in terms', roleResolution: 'named_relay', acknowledger: 'none', maxAgeDays: null },
  { type: 'classrup.auctions.extension/v1', owner: 'F04.S02.M02', audience: 'participants', signerRole: 'host key named in terms', roleResolution: 'named_relay', acknowledger: 'none', maxAgeDays: null },
  { type: 'classrup.auctions.result_disclosure/v1', owner: 'F04.S01.M03', audience: 'participants', signerRole: 'host key named in terms', roleResolution: 'named_relay', acknowledger: 'none', maxAgeDays: null },
  { type: 'classrup.auctions.second_chance_candidates/v1', owner: 'F04.S01.M03', audience: 'participants', signerRole: 'host key named in terms', roleResolution: 'named_relay', acknowledger: 'none', maxAgeDays: null },
  { type: 'classrup.auctions.void/v1', owner: 'F04.S02.M03', audience: 'participants', signerRole: 'host key named in terms', roleResolution: 'named_relay', acknowledger: 'none', maxAgeDays: null },
  { type: 'classrup.auctions.void_rescission/v1', owner: 'F04.S02.M03', audience: 'participants', signerRole: 'host key named in terms', roleResolution: 'named_relay', acknowledger: 'none', maxAgeDays: null },

  // F05 Rentals contributed rows (offering & busy_blocks are in top table)
  { type: 'classrup.rentals.rental_request/v1', owner: 'F05.S01.M01', audience: 'participants', signerRole: 'renter', maxAgeDays: null },
  { type: 'classrup.rentals.rental_confirmation/v1', owner: 'F05.S01.M01', audience: 'participants', signerRole: 'owner', maxAgeDays: null },
  { type: 'classrup.rentals.rental_cancellation/v1', owner: 'F05.S01.M01', audience: 'participants', signerRole: 'renter or owner', maxAgeDays: null },
  { type: 'classrup.rentals.reservation_frozen/v1', owner: 'F05.S01.M01', audience: 'participants', signerRole: 'owner or renter', maxAgeDays: null },
  { type: 'classrup.rentals.reservation_renegotiation/v1', owner: 'F05.S01.M01', audience: 'participants', signerRole: 'owner and renter', maxAgeDays: null },
  { type: 'classrup.rentals.deposit_terms/v1', owner: 'F05.S01.M02', audience: 'participants', signerRole: 'owner', maxAgeDays: null },
  { type: 'classrup.rentals.deposit_withdrawal/v1', owner: 'F05.S01.M02', audience: 'participants', signerRole: 'owner or renter', maxAgeDays: null },
  { type: 'classrup.rentals.deposit_release_attestation/v1', owner: 'F05.S01.M02', audience: 'participants', signerRole: 'owner', maxAgeDays: null },
  { type: 'classrup.rentals.forfeit_claim/v1', owner: 'F05.S01.M02', audience: 'participants', signerRole: 'owner', maxAgeDays: null },
  { type: 'classrup.rentals.forfeit_response/v1', owner: 'F05.S01.M02', audience: 'participants', signerRole: 'renter', maxAgeDays: null },
  { type: 'classrup.rentals.deposit_dispute_notice/v1', owner: 'F05.S01.M02', audience: 'participants', signerRole: 'designated opener', maxAgeDays: null },
  { type: 'classrup.rentals.deposit_renegotiation/v1', owner: 'F05.S01.M02', audience: 'participants', signerRole: 'owner and renter', maxAgeDays: null },
  { type: 'classrup.rentals.handoff_report/v1', owner: 'F05.S02.M01', audience: 'participants', signerRole: 'owner or renter', maxAgeDays: null },
  { type: 'classrup.rentals.handoff_changes_request/v1', owner: 'F05.S02.M01', audience: 'participants', signerRole: 'non-author party', maxAgeDays: null },
  { type: 'classrup.rentals.handoff_attestation/v1', owner: 'F05.S02.M01', audience: 'participants', signerRole: 'non-author party', maxAgeDays: null },
  { type: 'classrup.rentals.return_report/v1', owner: 'F05.S02.M02', audience: 'participants', signerRole: 'renter', maxAgeDays: null },
  { type: 'classrup.rentals.return_attestation/v1', owner: 'F05.S02.M02', audience: 'participants', signerRole: 'owner', maxAgeDays: null },
  { type: 'classrup.rentals.owner_receipt/v1', owner: 'F05.S02.M02', audience: 'participants', signerRole: 'owner', maxAgeDays: null },
  { type: 'classrup.rentals.late_fee_adjustment/v1', owner: 'F05.S02.M02', audience: 'participants', signerRole: 'owner', maxAgeDays: null },
  { type: 'classrup.rentals.return_waiver/v1', owner: 'F05.S02.M02', audience: 'participants', signerRole: 'owner', maxAgeDays: null },
  { type: 'classrup.rentals.not_returned_declaration/v1', owner: 'F05.S02.M02', audience: 'participants', signerRole: 'owner', maxAgeDays: null },
  { type: 'classrup.rentals.return_renegotiation/v1', owner: 'F05.S02.M02', audience: 'participants', signerRole: 'owner and renter', maxAgeDays: null },
  { type: 'classrup.rentals.rental_completion/v1', owner: 'F05.S02.M02', audience: 'participants', signerRole: 'owner and renter', maxAgeDays: null },
  { type: 'classrup.rentals.damage_claim/v1', owner: 'F05.S02.M03', audience: 'participants', signerRole: 'owner', maxAgeDays: null },
  { type: 'classrup.rentals.damage_response/v1', owner: 'F05.S02.M03', audience: 'participants', signerRole: 'renter', maxAgeDays: null },
  { type: 'classrup.rentals.damage_counter_acceptance/v1', owner: 'F05.S02.M03', audience: 'participants', signerRole: 'owner', maxAgeDays: null },
  { type: 'classrup.rentals.damage_withdrawal/v1', owner: 'F05.S02.M03', audience: 'participants', signerRole: 'owner', maxAgeDays: null },
  { type: 'classrup.rentals.damage_escalation/v1', owner: 'F05.S02.M03', audience: 'participants', signerRole: 'designated opener', maxAgeDays: null },
  { type: 'classrup.rentals.damage_renegotiation/v1', owner: 'F05.S02.M03', audience: 'participants', signerRole: 'owner and renter', maxAgeDays: null },

  // F06 Discovery
  { type: 'classrup.discovery.location_share/v1', owner: 'F06.S02.M02', audience: 'participants', signerRole: 'sharer', maxAgeDays: null },
  { type: 'classrup.discovery.location_share_revoke/v1', owner: 'F06.S02.M02', audience: 'participants', signerRole: 'sharer', maxAgeDays: null },
  { type: 'classrup.discovery.ranking_config/v1', owner: 'F06.S03.M01', audience: 'public', signerRole: 'relay key', roleResolution: 'relay', maxAgeDays: null },

  // F07 Identity
  { type: 'classrup.identity.device_link/v1', owner: 'F07.S01.M01', audience: 'public', signerRole: 'root key plus possession', maxAgeDays: null },
  { type: 'classrup.identity.handle_claim/v1', owner: 'F07.S01.M01', audience: 'public', signerRole: 'active device', maxAgeDays: null },
  { type: 'classrup.identity.handle_release/v1', owner: 'F07.S01.M01', audience: 'public', signerRole: 'active device', maxAgeDays: null },
  { type: 'classrup.identity.recovery_notice/v1', owner: 'F07.S01.M03', audience: 'public', signerRole: 'root key', maxAgeDays: null },
  { type: 'classrup.identity.recovery_dispute/v1', owner: 'F07.S01.M03', audience: 'public', signerRole: 'existing active device', maxAgeDays: null },
  { type: 'classrup.identity.recovery_kit_notice/v1', owner: 'F07.S01.M03', audience: 'participants', signerRole: 'root device', maxAgeDays: null },
  { type: 'classrup.identity.portable_doc/v1', owner: 'F07.S02.M01', audience: 'public', signerRole: 'root key', maxAgeDays: null },
  { type: 'classrup.identity.review/v1', owner: 'F07.S03.M01', audience: 'public', signerRole: 'review author', maxAgeDays: null },
  { type: 'classrup.identity.review_ticket/v1', owner: 'F07.S03.M01', audience: 'participants', signerRole: 'issuing party', maxAgeDays: null },
  { type: 'classrup.identity.attestation/v1', owner: 'F07.S03.M02', audience: 'public', signerRole: 'issuer or relay_email_check', roleResolution: 'principal_or_relay', maxAgeDays: null },
  { type: 'classrup.identity.attestation_revocation/v1', owner: 'F07.S03.M02', audience: 'public', signerRole: 'original issuer', roleResolution: 'principal_or_relay', maxAgeDays: null },
  { type: 'classrup.identity.attestation_endorsement/v1', owner: 'F07.S03.M02', audience: 'public', signerRole: 'subject did', maxAgeDays: null },

  // F08 Communications
  {
    type: 'classrup.comms.consent/v1',
    owner: 'F08.S02.M02',
    audience: 'participants',
    signerRole: 'party returned by SubjectCanonicalizerPort.partyRole',
    roleResolution: 'delegated_canonicalizer',
    maxAgeDays: null,
    subjectKey: 'consent:<subjectType>:<subjectRef>:<statementKey>',
    statementClass: 'commitment',
    commitment: true,
  },
  { type: 'classrup.comms.thread_open/v1', owner: 'F08.S01.M02', audience: 'participants', signerRole: 'createdBy device', maxAgeDays: null },
  { type: 'classrup.comms.message/v1', owner: 'F08.S01.M01', audience: 'participants', signerRole: 'thread participant', acknowledger: 'none', maxAgeDays: null },
  { type: 'classrup.comms.message_delete/v1', owner: 'F08.S01.M01', audience: 'participants', signerRole: 'message author', acknowledger: 'none', maxAgeDays: null },
  { type: 'classrup.comms.message_receipt/v1', owner: 'F08.S01.M01', audience: 'participants', signerRole: 'recipient', acknowledger: 'none', maxAgeDays: null },
  { type: 'classrup.comms.mailbox_close/v1', owner: 'F08.S01.M01', audience: 'relay', signerRole: 'registered mailbox device key', maxAgeDays: null },
  { type: 'classrup.comms.attachment_share/v1', owner: 'F08.S01.M03', audience: 'participants', signerRole: 'uploader', maxAgeDays: null },
  { type: 'classrup.comms.offer_card/v1', owner: 'F08.S02.M01', audience: 'participants', signerRole: 'record party', maxAgeDays: null },
  { type: 'classrup.comms.meetup/v1', owner: 'F08.S03.M03', audience: 'participants', signerRole: 'meetup party', maxAgeDays: null },
  { type: 'classrup.comms.meetup_cancel/v1', owner: 'F08.S03.M03', audience: 'participants', signerRole: 'meetup party', maxAgeDays: null },
  { type: 'classrup.comms.checkin/v1', owner: 'F08.S03.M02', audience: 'participants', signerRole: 'meetup party', maxAgeDays: null },
  { type: 'classrup.comms.no_show_report/v1', owner: 'F08.S03.M02', audience: 'participants', signerRole: 'checked-in party', maxAgeDays: null },
  { type: 'classrup.comms.safe_spot/v1', owner: 'F08.S03.M01', audience: 'public', signerRole: 'curator or relay', roleResolution: 'curator_or_relay', maxAgeDays: null },
  { type: 'classrup.comms.safe_spot_retirement/v1', owner: 'F08.S03.M01', audience: 'public', signerRole: 'curator or relay', roleResolution: 'curator_or_relay', maxAgeDays: null },
  { type: 'classrup.comms.curator_list/v1', owner: 'F08.S03.M01', audience: 'public', signerRole: 'hosting relay', roleResolution: 'relay', maxAgeDays: null },

  // F09 Commerce
  { type: 'classrup.commerce.deal/v1', owner: 'F09.S01.M01', audience: 'participants', signerRole: 'context opener', maxAgeDays: null, subjectKey: 'deal:<dealId>', statementClass: 'commitment', commitment: true },
  { type: 'classrup.commerce.deal_cancel/v1', owner: 'F09.S01.M01', audience: 'participants', signerRole: 'party or context owner', maxAgeDays: null },
  { type: 'classrup.commerce.deal_completion/v1', owner: 'F09.S01.M01', audience: 'participants', signerRole: 'each party', maxAgeDays: null },
  { type: 'classrup.commerce.payment_claim/v1', owner: 'F09.S01.M01', audience: 'participants', signerRole: 'payer', maxAgeDays: null },
  { type: 'classrup.commerce.payment_ack/v1', owner: 'F09.S01.M01', audience: 'participants', signerRole: 'payee', maxAgeDays: null },
  { type: 'classrup.commerce.payment_dispute/v1', owner: 'F09.S01.M01', audience: 'participants', signerRole: 'payee', maxAgeDays: null },
  { type: 'classrup.commerce.cash_terms/v1', owner: 'F09.S01.M02', audience: 'participants', signerRole: 'payee', maxAgeDays: null },
  { type: 'classrup.commerce.cash_terms_accept/v1', owner: 'F09.S01.M02', audience: 'participants', signerRole: 'payer', maxAgeDays: null },
  { type: 'classrup.commerce.cash_terms_decline/v1', owner: 'F09.S01.M02', audience: 'participants', signerRole: 'payer', maxAgeDays: null },
  { type: 'classrup.commerce.crypto_request/v1', owner: 'F09.S01.M03', audience: 'participants', signerRole: 'payee', maxAgeDays: null },
  { type: 'classrup.commerce.crypto_request_cancel/v1', owner: 'F09.S01.M03', audience: 'participants', signerRole: 'payee', maxAgeDays: null },
  { type: 'classrup.commerce.receipt/v1', owner: 'F09.S02.M01', audience: 'participants', signerRole: 'claim payer or payee', maxAgeDays: null },
  { type: 'classrup.commerce.dispute/v1', owner: 'F09.S02.M02', audience: 'participants', signerRole: 'opener', maxAgeDays: null },
  { type: 'classrup.commerce.dispute_evidence/v1', owner: 'F09.S02.M02', audience: 'participants', signerRole: 'authoring party', maxAgeDays: null },
  { type: 'classrup.commerce.dispute_response/v1', owner: 'F09.S02.M02', audience: 'participants', signerRole: 'respondent', maxAgeDays: null },
  { type: 'classrup.commerce.dispute_mediator/v1', owner: 'F09.S02.M02', audience: 'participants', signerRole: 'party', maxAgeDays: null },
  { type: 'classrup.commerce.dispute_mediator_accept/v1', owner: 'F09.S02.M02', audience: 'participants', signerRole: 'each party', maxAgeDays: null },
  { type: 'classrup.commerce.dispute_outcome/v1', owner: 'F09.S02.M02', audience: 'participants', signerRole: 'party or active mediator', maxAgeDays: null },
  { type: 'classrup.commerce.dispute_outcome_accept/v1', owner: 'F09.S02.M02', audience: 'participants', signerRole: 'each party', maxAgeDays: null },
  { type: 'classrup.commerce.dispute_withdraw/v1', owner: 'F09.S02.M02', audience: 'participants', signerRole: 'opener', maxAgeDays: null },
  { type: 'classrup.commerce.fx_quote_revocation/v1', owner: 'F09.S03.M02', audience: 'participants', signerRole: 'manual quote issuer', maxAgeDays: null },

  // F10 Privacy (relay rows follow mod_portable default P1 + destination_relay)
  { type: 'classrup.privacy.consent_statement/v1', owner: 'F10.S01.M01', audience: 'relay', signerRole: 'principal', maxAgeDays: null },
  { type: 'classrup.privacy.consent_withdrawal/v1', owner: 'F10.S01.M01', audience: 'relay', signerRole: 'principal', maxAgeDays: null },
  { type: 'classrup.privacy.deletion_statement/v1', owner: 'F10.S01.M04', audience: 'relay', signerRole: 'principal', maxAgeDays: null },
  { type: 'classrup.privacy.deletion_notice/v1', owner: 'F10.S01.M04', audience: 'participants', signerRole: 'principal', maxAgeDays: null },

  // F12 Moderation
  { type: 'classrup.moderation.report/v1', owner: 'F12.S01.M01', audience: 'relay', signerRole: 'reporter device key', maxAgeDays: null },
  { type: 'classrup.moderation.reportwithdrawal/v1', owner: 'F12.S01.M01', audience: 'relay', signerRole: 'reporter device key', maxAgeDays: null },
  { type: 'classrup.moderation.appeal/v1', owner: 'F12.S01.M03', audience: 'relay', signerRole: 'appellant device key', maxAgeDays: null },
  { type: 'classrup.moderation.appealwithdrawal/v1', owner: 'F12.S01.M03', audience: 'relay', signerRole: 'appellant device key', maxAgeDays: null },
  { type: 'classrup.moderation.reportreceipt/v1', owner: 'F12.S01.M01', audience: 'participants', signerRole: 'addressed relay key', roleResolution: 'named_relay', acknowledger: 'none', maxAgeDays: null },
  { type: 'classrup.moderation.reportlinked/v1', owner: 'F12.S01.M01', audience: 'participants', signerRole: 'addressed relay key', roleResolution: 'named_relay', acknowledger: 'none', maxAgeDays: null },
  { type: 'classrup.moderation.reportoutcome/v1', owner: 'F12.S01.M01', audience: 'participants', signerRole: 'addressed relay key', roleResolution: 'named_relay', acknowledger: 'none', maxAgeDays: null },
  { type: 'classrup.moderation.reasons/v1', owner: 'F12.S02.M01', audience: 'participants', signerRole: 'addressed relay key', roleResolution: 'named_relay', acknowledger: 'none', maxAgeDays: null },
  { type: 'classrup.moderation.reversal/v1', owner: 'F12.S02.M01', audience: 'participants', signerRole: 'addressed relay key', roleResolution: 'named_relay', acknowledger: 'none', maxAgeDays: null },
  { type: 'classrup.moderation.appealreceipt/v1', owner: 'F12.S01.M03', audience: 'participants', signerRole: 'addressed relay key', roleResolution: 'named_relay', acknowledger: 'none', maxAgeDays: null },
  { type: 'classrup.moderation.appealstatus/v1', owner: 'F12.S01.M03', audience: 'participants', signerRole: 'addressed relay key', roleResolution: 'named_relay', acknowledger: 'none', maxAgeDays: null },
  { type: 'classrup.moderation.appealdecision/v1', owner: 'F12.S01.M03', audience: 'participants', signerRole: 'addressed relay key', roleResolution: 'named_relay', acknowledger: 'none', maxAgeDays: null },
  { type: 'classrup.moderation.appealmoot/v1', owner: 'F12.S01.M03', audience: 'participants', signerRole: 'addressed relay key', roleResolution: 'named_relay', acknowledger: 'none', maxAgeDays: null },
  { type: 'classrup.moderation.policy/v1', owner: 'F12.S02.M03', audience: 'public', signerRole: 'addressed relay key', roleResolution: 'relay', maxAgeDays: null },
  { type: 'classrup.moderation.moderation_key/v1', owner: 'F12.S02.M01', audience: 'public', signerRole: 'relay identity key of payload.relayId', roleResolution: 'relay_identity', maxAgeDays: 120 },
  { type: 'classrup.moderation.advisory/v1', owner: 'F12.S02.M01', audience: 'public', signerRole: 'subscribed publisher key', roleResolution: 'subscribed', maxAgeDays: null },
  { type: 'classrup.moderation.advisoryretraction/v1', owner: 'F12.S02.M01', audience: 'public', signerRole: 'subscribed publisher key', roleResolution: 'subscribed', maxAgeDays: null },

  // F13 Notifications (relay rows follow mod_portable default P1 + destination_relay)
  { type: 'classrup.notify.channel_consent_statement/v1', owner: 'F13.S02.M03', audience: 'relay', signerRole: 'principal', maxAgeDays: 400 },
  { type: 'classrup.notify.channel_withdrawal/v1', owner: 'F13.S02.M03', audience: 'relay', signerRole: 'principal', maxAgeDays: 400 },
  { type: 'classrup.notify.quiet_hours_mirror/v1', owner: 'F13.S02.M02', audience: 'relay', signerRole: 'principal', maxAgeDays: 400 },
  { type: 'classrup.notify.preference_mirror/v1', owner: 'F13.S02.M04', audience: 'relay', signerRole: 'principal', maxAgeDays: 400 },
  { type: 'classrup.notify.channel_withdrawal_receipt/v1', owner: 'F13.S02.M03', audience: 'participants', signerRole: 'registered relay key', roleResolution: 'relay_identity', acknowledger: 'none', maxAgeDays: 400 },

  // F15 Platform
  { type: 'classrup.platform.relay_receipt/v1', owner: 'F15.S02.M01', audience: 'participants', signerRole: 'relay identity', roleResolution: 'relay_identity', acknowledger: 'none', maxAgeDays: null },
  { type: 'classrup.platform.relay_rotation/v1', owner: 'F15.S02.M01', audience: 'public', signerRole: 'relay identity', roleResolution: 'relay_identity', maxAgeDays: null },
  { type: 'classrup.platform.relay_key_revocation/v1', owner: 'F15.S02.M01', audience: 'public', signerRole: 'relay identity', roleResolution: 'relay_identity', maxAgeDays: null },
  { type: 'classrup.platform.relay_restore/v1', owner: 'F15.S03.M03', audience: 'public', signerRole: 'relay identity', roleResolution: 'relay_identity', maxAgeDays: null },
  { type: 'classrup.platform.tenant_config/v1', owner: 'F15.S04.M03', audience: 'public', signerRole: 'relay identity', roleResolution: 'relay_identity', maxAgeDays: null },

  // F16 Security
  { type: 'classrup.security.role_statement/v1', owner: 'F16.S01.M01', audience: 'public', signerRole: 'relay current key', roleResolution: 'relay', maxAgeDays: null },
  { type: 'classrup.security.audit_anchor/v1', owner: 'F16.S01.M01', audience: 'public', signerRole: 'relay current key', roleResolution: 'relay', maxAgeDays: null },
  { type: 'classrup.security.role_approval/v1', owner: 'F16.S01.M01', audience: 'relay_local', signerRole: 'active relay admin principal', maxAgeDays: null },
  { type: 'classrup.security.incident_notice/v1', owner: 'F16.S03.M02', audience: 'participants', signerRole: 'relay', roleResolution: 'relay', acknowledger: 'none', maxAgeDays: null },
  { type: 'classrup.security.keyrevocation/v1', owner: 'F16.S02.M02', audience: 'public', signerRole: 'revoked key, root key, active device key, or relay key', roleResolution: 'principal_or_relay', maxAgeDays: null },

  // F18 Governance
  { type: 'classrup.governance.policy_proposal/v1', owner: 'F18.S02.M01', audience: 'public', signerRole: 'publisher', maxAgeDays: null },
  { type: 'classrup.governance.policy_withdrawal/v1', owner: 'F18.S02.M01', audience: 'public', signerRole: 'publisher', maxAgeDays: null },
  { type: 'classrup.governance.authority_list/v1', owner: 'F18.S02.M01', audience: 'public', signerRole: 'publisher', maxAgeDays: null },
  { type: 'classrup.governance.taxonomy_pack/v1', owner: 'F18.S01.M03', audience: 'public', signerRole: 'publisher', maxAgeDays: null },
  { type: 'classrup.governance.rule_pack/v1', owner: 'F18.S01.M02', audience: 'public', signerRole: 'publisher', maxAgeDays: null },
  { type: 'classrup.governance.jurisdiction_profile/v1', owner: 'F18.S01.M01', audience: 'public', signerRole: 'publisher', maxAgeDays: null },
  { type: 'classrup.governance.jurisdiction_profile_retirement/v1', owner: 'F18.S01.M01', audience: 'public', signerRole: 'publisher', maxAgeDays: null },
  { type: 'classrup.governance.policy_decision/v1', owner: 'F18.S02.M01', audience: 'public', signerRole: 'delegated decider', roleResolution: 'delegated_authority_list', maxAgeDays: null },
  { type: 'classrup.governance.policy_cosign/v1', owner: 'F18.S02.M01', audience: 'public', signerRole: 'delegated co-signer', roleResolution: 'delegated_authority_list', maxAgeDays: 60 },
  { type: 'classrup.governance.policy_comment/v1', owner: 'F18.S02.M01', audience: 'community', signerRole: 'comment author', maxAgeDays: 45 },
  { type: 'classrup.governance.transparency_counts/v1', owner: 'F18.S02.M02', audience: 'participants', signerRole: 'relay named in payload.relayId', roleResolution: 'relay_identity', acknowledger: 'none', maxAgeDays: 30 },
  { type: 'classrup.governance.transparency_draft/v1', owner: 'F18.S02.M02', audience: 'participants', signerRole: 'compiler', roleResolution: 'relay_operator', maxAgeDays: 30 },
  { type: 'classrup.governance.transparency_report/v1', owner: 'F18.S02.M02', audience: 'public', signerRole: 'reviewer', roleResolution: 'relay_operator', maxAgeDays: null },
];

const REGISTRY_RECORD: Record<string, StatementRegistryEntry> = {};
for (const row of CANONICAL_ROWS) {
  REGISTRY_RECORD[row.type] = buildEntry(row);
}
REGISTRY_RECORD['classrup.bazaar.negotiation_accept/v1'] = buildAlias(
  'classrup.bazaar.negotiation_accept/v1',
  'F01.S04.M02',
  REGISTRY_RECORD['classrup.comms.consent/v1']!,
  'accepting party',
);
REGISTRY_RECORD['classrup.mutiny.reservation_release/v1'] = buildAlias(
  'classrup.mutiny.reservation_release/v1',
  'F02.S03.M02',
  REGISTRY_RECORD['classrup.bazaar.reservation_release/v1']!,
  'signer of the released reservation',
);

export const STATEMENT_REGISTRY: Readonly<Record<string, StatementRegistryEntry>> = Object.freeze(REGISTRY_RECORD);

export function entryFor(type: string, options: { readonly followAlias?: boolean } = {}): StatementRegistryEntry | undefined {
  const first = STATEMENT_REGISTRY[type];
  if (!first) return undefined;
  if (options.followAlias && first.aliasOf) {
    return STATEMENT_REGISTRY[first.aliasOf] ?? first;
  }
  return first;
}

export const registryEntry = entryFor;

export function allTypes(): readonly string[] {
  return Object.freeze(Object.keys(STATEMENT_REGISTRY).sort());
}

export function exportRegistry(): {
  readonly version: 1;
  readonly generatedFrom: 'F11.S01.M01';
  readonly entries: readonly StatementRegistryEntry[];
} {
  const entries = allTypes().map((t) => STATEMENT_REGISTRY[t]!);
  return Object.freeze({
    version: 1,
    generatedFrom: 'F11.S01.M01',
    entries: Object.freeze(entries),
  });
}

export function maxAgeOf(type: string): number | null | undefined {
  const entry = entryFor(type, { followAlias: true });
  if (!entry) return undefined;
  return entry.maxAgeMs;
}

export interface StatementComparable {
  readonly type: string;
  readonly author: string;
  readonly cid?: string;
  readonly payload: Readonly<Record<string, unknown>>;
}

export function subjectKeyOf(
  type: string,
  input:
    | Readonly<Record<string, unknown>>
    | { readonly author: string; readonly payload: Readonly<Record<string, unknown>> },
): string | undefined {
  const resolved = entryFor(type, { followAlias: true });
  if (!resolved) return undefined;
  const canonicalType = resolved.type;

  const isEnvelopeLike =
    typeof input === 'object' &&
    input !== null &&
    'payload' in input &&
    typeof input['payload'] === 'object' &&
    input['payload'] !== null &&
    'author' in input;
  const p = isEnvelopeLike
    ? (input['payload'] as Readonly<Record<string, unknown>>)
    : (input as Readonly<Record<string, unknown>>);
  const author = isEnvelopeLike && typeof input['author'] === 'string' ? input['author'] : '';

  if (canonicalType === 'classrup.federation.move/v1' || canonicalType === 'classrup.federation.move_cancel/v1') {
    const subject =
      typeof p['subject'] === 'string' && p['subject'].length > 0
        ? p['subject']
        : typeof p['subjectDid'] === 'string' && p['subjectDid'].length > 0
          ? p['subjectDid']
          : author;
    return subject ? `move:${subject}` : undefined;
  }
  if (canonicalType === 'classrup.comms.consent/v1') {
    return `consent:${String(p['subjectType'] ?? '')}:${String(p['subjectRef'] ?? '')}:${String(p['statementKey'] ?? '')}`;
  }
  if (canonicalType === 'classrup.bazaar.reservation/v1') {
    const items = Array.isArray(p['items']) ? (p['items'] as ReadonlyArray<Readonly<Record<string, unknown>>>) : undefined;
    const first = items?.[0];
    const listingId = first?.['listingId'] ?? p['listingId'];
    const variantId = first?.['variantId'] ?? p['variantId'] ?? '_';
    if (typeof listingId === 'string') {
      return `reservation:${listingId}:${String(variantId || '_')}`;
    }
    return undefined;
  }
  if (canonicalType === 'classrup.commerce.deal/v1') {
    if (typeof p['dealId'] === 'string') return `deal:${p['dealId']}`;
    return undefined;
  }
  if (canonicalType === 'classrup.federation.tombstone/v1') {
    const target = p['target'] ?? p['targetCid'] ?? p['targetRecordKey'];
    return typeof target === 'string' && target.length > 0 ? target : undefined;
  }
  if (canonicalType === 'classrup.federation.relay_removal/v1') {
    return typeof p['target'] === 'string' ? p['target'] : undefined;
  }
  if (canonicalType === 'classrup.federation.ack/v1') {
    return typeof p['ackedCid'] === 'string' ? p['ackedCid'] : undefined;
  }
  if (canonicalType === 'classrup.bazaar.listing/v1') {
    return typeof p['listingId'] === 'string' ? p['listingId'] : undefined;
  }
  if (canonicalType === 'classrup.identity.profile/v1') {
    return typeof p['did'] === 'string' ? p['did'] : undefined;
  }
  if (canonicalType === 'classrup.services.offering/v1' || canonicalType === 'classrup.rentals.offering/v1') {
    return typeof p['offeringId'] === 'string' ? p['offeringId'] : undefined;
  }
  if (canonicalType === 'classrup.rentals.busy_blocks/v1') {
    return typeof p['offeringId'] === 'string' ? `busy:${p['offeringId']}` : undefined;
  }
  return undefined;
}

export function conflictsWith(
  a: StatementComparable,
  b: StatementComparable,
  options: { readonly nowMs?: number } = {},
): boolean {
  const ea = entryFor(a.type, { followAlias: true });
  const eb = entryFor(b.type, { followAlias: true });
  if (!ea || !eb || ea.type !== eb.type) return false;
  if (a.cid && b.cid && a.cid === b.cid) return false;

  const t = ea.type;
  const pa = a.payload;
  const pb = b.payload;

  if (t === 'classrup.federation.move/v1') {
    const subA = typeof pa['subject'] === 'string' ? pa['subject'] : typeof pa['subjectDid'] === 'string' ? pa['subjectDid'] : a.author;
    const subB = typeof pb['subject'] === 'string' ? pb['subject'] : typeof pb['subjectDid'] === 'string' ? pb['subjectDid'] : b.author;
    if (subA !== subB) return false;
    const openA = pa['status'] === undefined || pa['status'] === 'open';
    const openB = pb['status'] === undefined || pb['status'] === 'open';
    if (!openA || !openB) return false;
    return String(pa['toRelay'] ?? '') !== String(pb['toRelay'] ?? '');
  }

  if (t === 'classrup.comms.consent/v1') {
    if (a.author !== b.author) return false;
    if (pa['subjectType'] !== pb['subjectType']) return false;
    if (pa['subjectRef'] !== pb['subjectRef']) return false;
    if (pa['statementKey'] !== pb['statementKey']) return false;
    if (pa['subjectRevision'] !== pb['subjectRevision']) return false;
    const hashA = String(pa['subjectRevisionHash'] ?? '');
    const hashB = String(pb['subjectRevisionHash'] ?? '');
    if (hashA !== hashB) return true;
    const kindA = String(pa['kind'] ?? 'consent');
    const kindB = String(pb['kind'] ?? 'consent');
    return (kindA === 'consent' && kindB === 'decline') || (kindA === 'decline' && kindB === 'consent');
  }

  if (t === 'classrup.bazaar.reservation/v1') {
    if (a.author !== b.author) return false;
    if (pa['released'] === true || pb['released'] === true) return false;

    const nowMs = options.nowMs;
    if (nowMs !== undefined) {
      const expA = typeof pa['expiresAt'] === 'string' ? Date.parse(pa['expiresAt']) : NaN;
      const expB = typeof pb['expiresAt'] === 'string' ? Date.parse(pb['expiresAt']) : NaN;
      if ((!Number.isNaN(expA) && nowMs >= expA) || (!Number.isNaN(expB) && nowMs >= expB)) {
        return false;
      }
    }

    const holderA = JSON.stringify(pa['holder'] ?? null);
    const holderB = JSON.stringify(pb['holder'] ?? null);
    if (holderA === holderB) return false;

    const itemsA = Array.isArray(pa['items']) ? (pa['items'] as ReadonlyArray<Readonly<Record<string, unknown>>>) : [];
    const itemsB = Array.isArray(pb['items']) ? (pb['items'] as ReadonlyArray<Readonly<Record<string, unknown>>>) : [];
    const slotsA = new Set(
      itemsA.map((i) => `${String(i['listingId'] ?? '')}:${String(i['variantId'] ?? '_')}:${String(i['allocationSeq'] ?? '')}`),
    );
    for (const item of itemsB) {
      const slot = `${String(item['listingId'] ?? '')}:${String(item['variantId'] ?? '_')}:${String(item['allocationSeq'] ?? '')}`;
      if (slotsA.has(slot)) return true;
    }
    return false;
  }

  if (t === 'classrup.commerce.deal/v1') {
    if (a.author !== b.author) return false;
    if (typeof pa['dealId'] !== 'string' || pa['dealId'] !== pb['dealId']) return false;
    const digA = String(pa['obligationDigest'] ?? JSON.stringify(pa['obligations'] ?? ''));
    const digB = String(pb['obligationDigest'] ?? JSON.stringify(pb['obligations'] ?? ''));
    return digA !== digB;
  }

  return false;
}

const ROLE_METRIC_CACHE = new WeakMap<MetricsRegistry, Counter>();

function countRoleOutcome(metrics: MetricsRegistry | undefined, outcome: 'ok' | 'unregistered' | 'role_invalid'): void {
  if (!metrics) return;
  let c = ROLE_METRIC_CACHE.get(metrics);
  if (!c) {
    c = metrics.counter({
      name: 'classrup_federation_role_resolution_total',
      help: 'Role resolution outcomes per statement check',
      labels: ['outcome'],
    });
    ROLE_METRIC_CACHE.set(metrics, c);
  }
  c.inc({ outcome });
}

function lookupMapOrFn<T>(source: ReadonlyMap<string, T> | ((key: string) => T | undefined) | undefined, key: string): T | undefined {
  if (!source) return undefined;
  return typeof source === 'function' ? source(key) : source.get(key);
}

function getPinnedKeysForRelay(resolvers: RoleResolutionResolvers, relayId: string): readonly string[] | undefined {
  const plural = lookupMapOrFn(resolvers.pinnedRelayKeys, relayId);
  if (plural && plural.length > 0) return plural;
  if (!resolvers.pinnedRelayKey) return undefined;
  const singleOrList =
    typeof resolvers.pinnedRelayKey === 'function'
      ? resolvers.pinnedRelayKey(relayId)
      : resolvers.pinnedRelayKey.get(relayId);
  if (!singleOrList) return undefined;
  return typeof singleOrList === 'string' ? [singleOrList] : singleOrList;
}

function getPortableDocFor(resolvers: RoleResolutionResolvers, did: string) {
  return lookupMapOrFn(resolvers.portableDocs, did) ?? lookupMapOrFn(resolvers.portableDoc, did);
}

function hasPinnedRelayKeyResolver(resolvers: RoleResolutionResolvers): boolean {
  return Boolean(resolvers.pinnedRelayKeys || resolvers.pinnedRelayKey);
}

function hasPortableDocResolver(resolvers: RoleResolutionResolvers): boolean {
  return Boolean(resolvers.portableDocs || resolvers.portableDoc);
}

function isKeyInPinnedSet(resolvers: RoleResolutionResolvers, candidate: string, relayIdHint?: string): boolean {
  if (relayIdHint) {
    const pinned = getPinnedKeysForRelay(resolvers, relayIdHint);
    if (pinned?.includes(candidate)) return true;
  }
  if (resolvers.pinnedRelayKeys instanceof Map) {
    for (const keys of resolvers.pinnedRelayKeys.values()) {
      if (keys.includes(candidate)) return true;
    }
  }
  if (resolvers.pinnedRelayKey instanceof Map) {
    for (const v of resolvers.pinnedRelayKey.values()) {
      if (typeof v === 'string' ? v === candidate : v.includes(candidate)) return true;
    }
  }
  if (resolvers.relayKeyHistory instanceof Map) {
    for (const entries of resolvers.relayKeyHistory.values() as IterableIterator<readonly RelayKeyHistoryEntry[]>) {
      if (entries.some((e: RelayKeyHistoryEntry) => e.key === candidate)) return true;
    }
  }
  return false;
}

function getOperatorKeys(resolvers: RoleResolutionResolvers, relayId: string): readonly string[] | undefined {
  const okResolver = resolvers.operatorKeys;
  if (!okResolver) return undefined;
  if (typeof okResolver === 'function') return okResolver(relayId);
  if (okResolver instanceof Map) return okResolver.get(relayId);
  if ('of' in okResolver && typeof okResolver.of === 'function') return okResolver.of(relayId);
  return undefined;
}

function verifyPrincipalKey(
  resolvers: RoleResolutionResolvers,
  author: string,
  signerKey: string,
  type: string,
): Result<void, AppError> {
  if (
    resolvers.keyClassResolver?.(signerKey) === 'relay' ||
    resolvers.keyClassResolver?.(author) === 'relay' ||
    isKeyInPinnedSet(resolvers, author) ||
    isKeyInPinnedSet(resolvers, signerKey)
  ) {
    return portableErr('FEDERATION_SIGNER_ROLE_INVALID', { type, reason: 'relay_key_cannot_hold_principal_role' });
  }
  if (!hasPortableDocResolver(resolvers)) {
    return portableErr('FEDERATION_SIGNER_ROLE_INVALID', { type, reason: 'portable_doc_resolver_missing' });
  }
  const doc = getPortableDocFor(resolvers, author);
  if (!doc) {
    return portableErr('FEDERATION_SIGNER_ROLE_INVALID', { type, reason: 'portable_doc_missing' });
  }
  if (doc.revokedKeys?.includes(signerKey) || !doc.activeKeys.includes(signerKey)) {
    return portableErr('FEDERATION_SIGNER_ROLE_INVALID', { type, reason: 'signer_key_not_active' });
  }
  return ok(undefined);
}

function verifyRelayHistory(
  resolvers: RoleResolutionResolvers,
  relayId: string,
  author: string,
  signerKey: string,
  receiptIso: string | undefined,
  requireOverlapForRetired: boolean,
  type: string,
): Result<void, AppError> {
  if (!resolvers.relayKeyHistory) {
    return portableErr('FEDERATION_SIGNER_ROLE_INVALID', { type, reason: 'relay_key_history_resolver_missing' });
  }
  if (!relayId) {
    return portableErr('FEDERATION_SIGNER_ROLE_INVALID', { type, reason: 'relay_id_missing' });
  }
  const history = lookupMapOrFn(resolvers.relayKeyHistory, relayId);
  if (!history || history.length === 0) {
    return portableErr('FEDERATION_SIGNER_ROLE_INVALID', { type, reason: 'relay_key_history_empty' });
  }
  const match = history.find((h: RelayKeyHistoryEntry) => h.key === signerKey || h.key === author);
  if (!match) {
    return portableErr('FEDERATION_SIGNER_ROLE_INVALID', { type, reason: 'relay_key_not_in_history' });
  }
  if (match.status === 'revoked') {
    return portableErr('FEDERATION_SIGNER_ROLE_INVALID', { type, reason: 'relay_key_revoked' });
  }
  if (match.revokedAt && receiptIso) {
    const recMs = Date.parse(receiptIso);
    const revMs = Date.parse(match.revokedAt);
    if (!Number.isNaN(recMs) && !Number.isNaN(revMs) && recMs >= revMs) {
      return portableErr('FEDERATION_SIGNER_ROLE_INVALID', { type, reason: 'relay_key_revoked_at_receipt' });
    }
  }
  if (match.status === 'retired' && requireOverlapForRetired) {
    const recMs = receiptIso ? Date.parse(receiptIso) : NaN;
    if (match.overlapUntil) {
      const ovMs = Date.parse(match.overlapUntil);
      if (Number.isNaN(recMs) || Number.isNaN(ovMs) || recMs > ovMs) {
        return portableErr('FEDERATION_SIGNER_ROLE_INVALID', { type, reason: 'relay_key_overlap_expired' });
      }
    } else if (match.retiredAt) {
      const retMs = Date.parse(match.retiredAt);
      if (Number.isNaN(recMs) || Number.isNaN(retMs) || recMs - retMs > 7 * DAY_MS) {
        return portableErr('FEDERATION_SIGNER_ROLE_INVALID', { type, reason: 'relay_key_overlap_expired' });
      }
    } else {
      return portableErr('FEDERATION_SIGNER_ROLE_INVALID', { type, reason: 'relay_key_retired_without_overlap' });
    }
  }
  return ok(undefined);
}

const HISTORY_NAMED_RELAY_TYPES = new Set([
  'classrup.moderation.moderation_key/v1',
  'classrup.governance.transparency_counts/v1',
  'classrup.notify.channel_withdrawal_receipt/v1',
]);

export function roleFor(
  type: string,
  context: RoleResolutionContext,
  resolvers: RoleResolutionResolvers = {},
): Result<ResolvedSignerRole, AppError> {
  // Ignore context.expectedRole strictly per F16.S01.M01 RoleResolverPort contract
  const resolvedEntry = entryFor(type, { followAlias: true });
  if (!resolvedEntry) {
    countRoleOutcome(context.metrics, 'unregistered');
    return portableErr('FEDERATION_SIGNER_ROLE_INVALID', { type, reason: 'unregistered_statement_type' });
  }

  const fail = (reason: string): Result<ResolvedSignerRole, AppError> => {
    countRoleOutcome(context.metrics, 'role_invalid');
    return portableErr('FEDERATION_SIGNER_ROLE_INVALID', { type: resolvedEntry.type, reason });
  };
  const succeed = (res: ResolvedSignerRole): Result<ResolvedSignerRole, AppError> => {
    countRoleOutcome(context.metrics, 'ok');
    return ok(res);
  };

  const { envelope } = context;
  const author = envelope.author;
  if (typeof author !== 'string' || author.length === 0) {
    return fail('missing_author');
  }
  const signerKey =
    typeof envelope.ext?.['signerKey'] === 'string' && envelope.ext['signerKey'].length > 0
      ? envelope.ext['signerKey']
      : author;
  const p = envelope.payload;

  // Determine effective required keyClass for dual-class types
  let effectiveClass: 'principal' | 'relay' = resolvedEntry.keyClass === 'relay' ? 'relay' : 'principal';
  if (resolvedEntry.type === 'classrup.identity.attestation/v1' && p['kind'] === 'relay_email_check') {
    effectiveClass = 'relay';
  } else if (resolvedEntry.type === 'classrup.federation.move/v1' && p['kind'] === 'relay') {
    effectiveClass = 'relay';
  } else if (
    resolvedEntry.type === 'classrup.security.keyrevocation/v1' &&
    (p['reason'] === 'administrative' || p['keyScope'] === 'relay_owned')
  ) {
    effectiveClass = 'relay';
  } else if (resolvedEntry.roleResolution === 'principal_or_named_relay') {
    const explicitRelayKey =
      resolvers.keyClassResolver?.(signerKey) === 'relay' ||
      resolvers.keyClassResolver?.(author) === 'relay' ||
      isKeyInPinnedSet(resolvers, signerKey) ||
      isKeyInPinnedSet(resolvers, author);
    const knownPrincipal =
      !explicitRelayKey &&
      hasPortableDocResolver(resolvers) &&
      getPortableDocFor(resolvers, author) !== undefined;
    const hasRelayTarget = Boolean(p['relayId']) || (Boolean(context.targetRelayId) && !knownPrincipal);
    if (explicitRelayKey || hasRelayTarget) {
      effectiveClass = 'relay';
    }
  } else if (resolvedEntry.roleResolution === 'curator_or_relay') {
    const relayId = String(p['relayId'] ?? context.targetRelayId ?? '');
    const pinned = relayId ? getPinnedKeysForRelay(resolvers, relayId) : undefined;
    if (
      resolvers.keyClassResolver?.(signerKey) === 'relay' ||
      (pinned && (pinned.includes(signerKey) || pinned.includes(author)))
    ) {
      effectiveClass = 'relay';
    }
  } else if (resolvedEntry.type === 'classrup.federation.blocklist/v1') {
    if (
      resolvers.keyClassResolver?.(signerKey) === 'relay' ||
      resolvers.keyClassResolver?.(author) === 'relay' ||
      isKeyInPinnedSet(resolvers, signerKey) ||
      isKeyInPinnedSet(resolvers, author)
    ) {
      effectiveClass = 'relay';
    }
  }

  // V10: Strict separation between principal and relay key classes
  const resolverClass = resolvers.keyClassResolver?.(signerKey) ?? resolvers.keyClassResolver?.(author);
  if (resolverClass && resolverClass !== 'unknown' && resolverClass !== effectiveClass) {
    return fail('key_class_mismatch');
  }

  if (effectiveClass === 'principal') {
    const pCheck = verifyPrincipalKey(resolvers, author, signerKey, resolvedEntry.type);
    if (!pCheck.ok) {
      countRoleOutcome(context.metrics, 'role_invalid');
      return pCheck;
    }
  } else if (hasPortableDocResolver(resolvers) && getPortableDocFor(resolvers, author)) {
    // Relay role cannot be satisfied by a user principal key
    return fail('principal_key_cannot_hold_relay_role');
  }

  const mode = resolvedEntry.roleResolution;

  if (
    mode === 'relay_identity' ||
    ((mode === 'named_relay' || mode === 'relay') && HISTORY_NAMED_RELAY_TYPES.has(resolvedEntry.type))
  ) {
    const relayId = String(p['relayId'] ?? context.targetRelayId ?? '');
    const requireOverlap = mode === 'relay_identity' || HISTORY_NAMED_RELAY_TYPES.has(resolvedEntry.type);
    const hRes = verifyRelayHistory(
      resolvers,
      relayId,
      author,
      signerKey,
      context.receiptAt ?? envelope.createdAt,
      requireOverlap,
      resolvedEntry.type,
    );
    if (!hRes.ok) {
      countRoleOutcome(context.metrics, 'role_invalid');
      return hRes;
    }
    return succeed({
      type: resolvedEntry.type,
      role: resolvedEntry.signerRole,
      keyClass: 'relay',
      signerKey,
      author,
      verifiedBy: mode,
    });
  }

  if (
    mode === 'relay' ||
    mode === 'named_relay' ||
    ((mode === 'principal_or_relay' || mode === 'principal_or_named_relay') && effectiveClass === 'relay')
  ) {
    if (!hasPinnedRelayKeyResolver(resolvers)) {
      return fail('pinned_relay_resolver_missing');
    }
    const relayId = String(p['relayId'] ?? p['hostRelayId'] ?? context.targetRelayId ?? '');
    const hostKeyId = typeof p['hostKeyId'] === 'string' ? p['hostKeyId'] : context.hostKeyId;

    if (hostKeyId && signerKey !== hostKeyId && author !== hostKeyId) {
      return fail('host_key_mismatch');
    }

    if (mode === 'named_relay' || mode === 'principal_or_named_relay') {
      if (!relayId && !hostKeyId) {
        return fail('named_relay_context_missing');
      }
      if (relayId) {
        const pinned = getPinnedKeysForRelay(resolvers, relayId);
        if (!pinned || (!pinned.includes(signerKey) && !pinned.includes(author))) {
          return fail('relay_key_unpinned');
        }
      } else if (!isKeyInPinnedSet(resolvers, signerKey) && !isKeyInPinnedSet(resolvers, author)) {
        return fail('relay_key_unpinned');
      }
    } else if (relayId) {
      const pinned = getPinnedKeysForRelay(resolvers, relayId);
      if (!pinned || (!pinned.includes(signerKey) && !pinned.includes(author))) {
        return fail('relay_key_unpinned');
      }
    } else if (!isKeyInPinnedSet(resolvers, signerKey) && !isKeyInPinnedSet(resolvers, author)) {
      return fail('relay_key_unpinned');
    }

    return succeed({
      type: resolvedEntry.type,
      role: resolvedEntry.signerRole,
      keyClass: 'relay',
      signerKey,
      author,
      verifiedBy: mode,
    });
  }

  if (mode === 'delegated_authority_list') {
    const publisherId = typeof p['publisherId'] === 'string' ? p['publisherId'] : '';
    if (!publisherId) return fail('publisher_id_missing');
    // V13: Decider / cosigner must differ from publisher
    if (author === publisherId) return fail('self_decision_forbidden');

    if (resolvedEntry.type === 'classrup.governance.policy_cosign/v1') {
      const expectedCoSigner =
        typeof context.coSignerId === 'string' && context.coSignerId.length > 0
          ? context.coSignerId
          : typeof p['coSignerId'] === 'string' && p['coSignerId'].length > 0
            ? p['coSignerId']
            : '';
      if (!expectedCoSigner || author !== expectedCoSigner) {
        return fail('cosigner_id_mismatch');
      }
    }

    const decidedAtStr = typeof p['decidedAt'] === 'string' ? p['decidedAt'] : envelope.createdAt;
    const decidedAtMs = decidedAtStr ? Date.parse(decidedAtStr) : NaN;
    if (resolvedEntry.type === 'classrup.governance.policy_decision/v1' && Number.isNaN(decidedAtMs)) {
      return fail('decided_at_missing');
    }

    const receiptRaw = p['proposalReceipt'];
    const proposalReceiptStr =
      typeof receiptRaw === 'string'
        ? receiptRaw
        : typeof receiptRaw === 'object' && receiptRaw !== null
          ? String(
              (receiptRaw as Record<string, unknown>)['issuedAt'] ??
                (receiptRaw as Record<string, unknown>)['receivedAt'] ??
                '',
            )
          : context.receiptAt;
    const proposalReceiptMs = proposalReceiptStr ? Date.parse(proposalReceiptStr) : NaN;

    const requiredRoles =
      resolvedEntry.type === 'classrup.governance.policy_decision/v1' ? new Set(['decider']) : new Set(['decider', 'cosigner']);

    let matchedRole: string | undefined;
    let firstListedMs = NaN;

    if (resolvers.delegations) {
      const rec =
        typeof resolvers.delegations === 'function'
          ? resolvers.delegations(publisherId, author)
          : resolvers.delegations.listed(publisherId, author);
      if (rec && requiredRoles.has(rec.role)) {
        const anchMs = Date.parse(rec.anchoredAt);
        if (!Number.isNaN(anchMs) && (Number.isNaN(decidedAtMs) || anchMs <= decidedAtMs)) {
          matchedRole = rec.role;
          firstListedMs = Date.parse(rec.firstListedReceiptAt);
        }
      }
    } else if (resolvers.authorityLists) {
      const lists = lookupMapOrFn(resolvers.authorityLists, publisherId);
      if (!lists || lists.length === 0) return fail('authority_list_missing');
      const eligible = lists
        .filter((l: AuthorityListRecord) => {
          const anchMs = Date.parse(l.anchoredAt);
          if (Number.isNaN(anchMs)) return false;
          return Number.isNaN(decidedAtMs) ? true : anchMs <= decidedAtMs;
        })
        .sort((a, b) => {
          if (b.version !== a.version) return b.version - a.version;
          return Date.parse(b.anchoredAt) - Date.parse(a.anchoredAt);
        });
      const latest = eligible[0];
      if (!latest) return fail('no_anchored_authority_list');
      const entry = latest.entries.find((e) => (e.key === author || e.key === signerKey) && requiredRoles.has(e.role));
      if (entry) {
        matchedRole = entry.role;
        firstListedMs = Date.parse(entry.firstListedReceiptAt);
      }
    } else {
      return fail('delegations_resolver_missing');
    }

    if (!matchedRole) return fail('delegated_role_not_listed');

    if (resolvedEntry.type === 'classrup.governance.policy_decision/v1') {
      if (Number.isNaN(proposalReceiptMs) || Number.isNaN(firstListedMs) || proposalReceiptMs - firstListedMs < FOURTEEN_DAYS_MS) {
        return fail('delegated_authority_not_anchored_14d');
      }
    }

    return succeed({
      type: resolvedEntry.type,
      role: resolvedEntry.signerRole,
      keyClass: 'principal',
      signerKey,
      author,
      verifiedBy: mode,
    });
  }

  if (mode === 'relay_operator') {
    const draftObj = typeof p['draft'] === 'object' && p['draft'] !== null ? (p['draft'] as Record<string, unknown>) : undefined;
    const draftPayload =
      typeof draftObj?.['payload'] === 'object' && draftObj['payload'] !== null
        ? (draftObj['payload'] as Record<string, unknown>)
        : undefined;
    const relayId = String(p['relayId'] ?? draftPayload?.['relayId'] ?? context.targetRelayId ?? '');
    if (!relayId) return fail('relay_id_missing');
    if (!resolvers.operatorKeys) return fail('operator_keys_resolver_missing');
    const opKeys = getOperatorKeys(resolvers, relayId);
    if (!opKeys || (!opKeys.includes(author) && !opKeys.includes(signerKey))) {
      return fail('operator_key_unauthorized');
    }

    if (resolvedEntry.type === 'classrup.governance.transparency_report/v1') {
      const draftCid = typeof p['draftCid'] === 'string' ? p['draftCid'] : undefined;
      const compiler =
        context.draftAuthor ??
        (typeof draftObj?.['author'] === 'string' ? draftObj['author'] : undefined) ??
        (typeof p['compilerDid'] === 'string' ? p['compilerDid'] : undefined) ??
        (draftCid ? resolvers.compilerResolver?.(draftCid) : undefined);
      if (!compiler || compiler === author) {
        return fail('transparency_self_review_forbidden');
      }
    }

    return succeed({
      type: resolvedEntry.type,
      role: resolvedEntry.signerRole,
      keyClass: 'principal',
      signerKey,
      author,
      verifiedBy: mode,
    });
  }

  if (mode === 'delegated_canonicalizer') {
    if (!resolvers.subjectCanonicalizers) return fail('subject_canonicalizer_resolver_missing');
    const subjectType = typeof p['subjectType'] === 'string' ? p['subjectType'] : '';
    const subjectRef = typeof p['subjectRef'] === 'string' ? p['subjectRef'] : '';
    const statementKey = typeof p['statementKey'] === 'string' ? p['statementKey'] : undefined;
    const canonicalizer = lookupMapOrFn(resolvers.subjectCanonicalizers, subjectType);
    if (!canonicalizer) return fail('subject_canonicalizer_missing');
    const resolvedParty = canonicalizer.partyRole(subjectRef, author, statementKey);
    if (!resolvedParty || resolvedParty === 'none') return fail('party_not_authorized');

    return succeed({
      type: resolvedEntry.type,
      role: resolvedParty,
      keyClass: 'principal',
      signerKey,
      author,
      verifiedBy: mode,
    });
  }

  if (mode === 'curator_or_relay') {
    const relayId = String(p['relayId'] ?? context.targetRelayId ?? '');
    if (!relayId) return fail('relay_id_missing');
    if (effectiveClass === 'relay') {
      if (resolvedEntry.type !== 'classrup.comms.safe_spot_retirement/v1') {
        return fail('relay_cannot_author_safe_spot');
      }
      if (!hasPinnedRelayKeyResolver(resolvers)) return fail('pinned_relay_resolver_missing');
      const pinned = getPinnedKeysForRelay(resolvers, relayId);
      if (!pinned || (!pinned.includes(signerKey) && !pinned.includes(author))) {
        return fail('relay_key_unpinned');
      }
      return succeed({
        type: resolvedEntry.type,
        role: resolvedEntry.signerRole,
        keyClass: 'relay',
        signerKey,
        author,
        verifiedBy: mode,
      });
    }
    if (!resolvers.curatorLists) return fail('curator_list_resolver_missing');
    const curators = lookupMapOrFn(resolvers.curatorLists, relayId);
    if (!curators || (!curators.includes(author) && !curators.includes(signerKey))) {
      return fail('curator_unauthorized');
    }
    return succeed({
      type: resolvedEntry.type,
      role: resolvedEntry.signerRole,
      keyClass: 'principal',
      signerKey,
      author,
      verifiedBy: mode,
    });
  }

  if (mode === 'subscribed') {
    if (!resolvers.subscriptions) return fail('subscriptions_resolver_missing');
    const subs = lookupMapOrFn(resolvers.subscriptions, context.targetRelayId ?? 'default') ?? [];
    if (!subs.includes(author) && !subs.includes(signerKey)) {
      return fail('publisher_not_subscribed');
    }
    return succeed({
      type: resolvedEntry.type,
      role: resolvedEntry.signerRole,
      keyClass: 'relay',
      signerKey,
      author,
      verifiedBy: mode,
    });
  }

  // Principal context role checks (V10 + cycle givers + payload author bindings)
  if (resolvedEntry.type === 'classrup.bazaar.reservation/v1') {
    const holder = typeof p['holder'] === 'object' && p['holder'] !== null ? (p['holder'] as Record<string, unknown>) : undefined;
    if (holder?.['type'] === 'cycle') {
      if (!context.cycleGivers || !context.cycleGivers.includes(author)) {
        return fail('cycle_reservation_requires_giver');
      }
    }
  }

  if (resolvedEntry.type === 'classrup.federation.move_cancel/v1') {
    const moveSigner = context.moveSigner ?? (typeof p['moveSigner'] === 'string' ? p['moveSigner'] : undefined);
    if (moveSigner && (signerKey === moveSigner || (author === moveSigner && !envelope.ext?.['signerKey']))) {
      return fail('veto_must_differ_from_move_signer');
    }
  }

  if (resolvedEntry.type === 'classrup.federation.tombstone/v1' && context.targetAuthor && context.targetAuthor !== author) {
    return fail('tombstone_target_author_mismatch');
  }

  if (context.expectedAuthorDid && context.expectedAuthorDid !== author) {
    return fail('expected_author_mismatch');
  }
  if (
    (resolvedEntry.type === 'classrup.bazaar.offer_decision/v1' ||
      resolvedEntry.type === 'classrup.bazaar.giveaway_selection/v1' ||
      resolvedEntry.type === 'classrup.bazaar.giveaway_decision/v1') &&
    (context.listingAuthor ?? p['listingAuthor']) &&
    (context.listingAuthor ?? p['listingAuthor']) !== author
  ) {
    return fail('listing_author_mismatch');
  }
  if (
    (resolvedEntry.type === 'classrup.bazaar.offer/v1' || resolvedEntry.type === 'classrup.bazaar.offer_withdrawal/v1') &&
    (context.buyerId ?? p['buyerId']) &&
    (context.buyerId ?? p['buyerId']) !== author
  ) {
    return fail('buyer_mismatch');
  }

  const ownerCheckFields = ['publisherId', 'providerId', 'ownerId', 'did', 'sellerId', 'bidderId', 'sharerDid', 'createdBy'] as const;
  for (const field of ownerCheckFields) {
    const expectedDid = p[field];
    if (typeof expectedDid === 'string' && expectedDid.length > 0 && expectedDid !== author) {
      return fail('author_payload_mismatch');
    }
  }

  return succeed({
    type: resolvedEntry.type,
    role: resolvedEntry.signerRole,
    keyClass: 'principal',
    signerKey,
    author,
    verifiedBy: mode,
  });
}

export function createRoleResolverPort(): RoleResolverPort {
  return { roleFor };
}
