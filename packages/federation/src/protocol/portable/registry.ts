import { err, ok, type AppError, type Result } from '@classrup/kernel';
import {
  type AcknowledgerKind,
  type PrivacyClass,
  type ResolvedSignerRole,
  type RoleResolutionContext,
  type RoleResolutionMode,
  type RoleResolutionResolvers,
  type RoleResolverPort,
  type StatementAudience,
} from './ports.ts';
import { portableErr } from './errors.ts';

const DAY_MS = 86_400_000;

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
  readonly commitment?: boolean;
}

function defaultAcknowledger(audience: StatementAudience): AcknowledgerKind {
  if (audience === 'participants') return 'counterparty';
  if (audience === 'relay' || audience === 'community') return 'destination_relay';
  return 'none';
}

function defaultPrivacyClass(audience: StatementAudience): PrivacyClass {
  if (audience === 'participants') return 'P2';
  if (audience === 'relay' || audience === 'community') return 'P1';
  return 'P0';
}

function inferKeyClass(mode: RoleResolutionMode): 'principal' | 'relay' | 'principal_or_relay' {
  if (mode === 'named_relay' || mode === 'subscribed') return 'relay';
  if (mode === 'principal_or_relay' || mode === 'curator_or_relay') return 'principal_or_relay';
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
    ...(spec.commitment ? { commitment: true } : {}),
  });
}

function buildAlias(type: string, owner: string, aliasOf: string, signerRole: string): StatementRegistryEntry {
  return Object.freeze({
    type,
    owner,
    audience: 'participants',
    signerRole,
    roleResolution: 'principal',
    keyClass: 'principal',
    privacyClass: 'P2',
    acknowledger: 'counterparty',
    maxAgeDays: null,
    maxAgeMs: null,
    payloadSchema: aliasOf,
    aliasOf,
  });
}

const CANONICAL_ROWS: readonly RawRowSpec[] = [
  // F01 LocalBazaar
  { type: 'classrup.bazaar.listing/v1', owner: 'F01.S01.M03', audience: 'public', signerRole: 'listing_author', maxAgeDays: 90 },
  { type: 'classrup.bazaar.promotion/v1', owner: 'F01.S01.M03', audience: 'public', signerRole: 'relay_operator_key', roleResolution: 'named_relay', maxAgeDays: 90 },
  { type: 'classrup.bazaar.giveaway_request/v1', owner: 'F01.S02.M03', audience: 'participants', signerRole: 'requester', maxAgeDays: 30 },
  { type: 'classrup.bazaar.giveaway_withdrawal/v1', owner: 'F01.S02.M03', audience: 'participants', signerRole: 'requester', maxAgeDays: 30 },
  { type: 'classrup.bazaar.giveaway_selection/v1', owner: 'F01.S02.M03', audience: 'participants', signerRole: 'listing_author', maxAgeDays: 30 },
  { type: 'classrup.bazaar.giveaway_decision/v1', owner: 'F01.S02.M03', audience: 'participants', signerRole: 'listing_author', maxAgeDays: 30 },
  { type: 'classrup.bazaar.reservation/v1', owner: 'F01.S03.M01', audience: 'participants', signerRole: 'listing_author', maxAgeDays: 30, commitment: true },
  { type: 'classrup.bazaar.reservation_release/v1', owner: 'F01.S03.M01', audience: 'participants', signerRole: 'reservation_signer', maxAgeDays: 30 },
  { type: 'classrup.bazaar.offer/v1', owner: 'F01.S04.M01', audience: 'participants', signerRole: 'buyer', maxAgeDays: 30 },
  { type: 'classrup.bazaar.offer_withdrawal/v1', owner: 'F01.S04.M01', audience: 'participants', signerRole: 'buyer', maxAgeDays: 30 },
  { type: 'classrup.bazaar.offer_decision/v1', owner: 'F01.S04.M01', audience: 'participants', signerRole: 'listing_author', maxAgeDays: 30 },
  { type: 'classrup.bazaar.negotiation_round/v1', owner: 'F01.S04.M02', audience: 'participants', signerRole: 'proposer', maxAgeDays: 30 },
  { type: 'classrup.bazaar.negotiation_close/v1', owner: 'F01.S04.M02', audience: 'participants', signerRole: 'closing_party', maxAgeDays: 30 },
  { type: 'classrup.bazaar.negotiation_confirm/v1', owner: 'F01.S04.M02', audience: 'participants', signerRole: 'seller', maxAgeDays: 30 },

  // F02 LocalMutiny
  { type: 'classrup.mutiny.proposal_revision/v1', owner: 'F02.S01.M04', audience: 'participants', signerRole: 'party_or_coordinator', maxAgeDays: 60 },
  { type: 'classrup.mutiny.proposal_response/v1', owner: 'F02.S01.M01', audience: 'participants', signerRole: 'head_author', maxAgeDays: 30 },
  { type: 'classrup.mutiny.cycle_suggestion/v1', owner: 'F02.S02.M03', audience: 'participants', signerRole: 'computing_relay', roleResolution: 'named_relay', acknowledger: 'none', maxAgeDays: 14 },
  { type: 'classrup.mutiny.matching_profile/v1', owner: 'F02.S02.M04', audience: 'public', signerRole: 'subject_did', maxAgeDays: 90 },
  { type: 'classrup.mutiny.cycle_withdrawal/v1', owner: 'F02.S03.M03', audience: 'participants', signerRole: 'withdrawing_participant', maxAgeDays: 60 },
  { type: 'classrup.mutiny.handover_attestation/v1', owner: 'F02.S03.M04', audience: 'participants', signerRole: 'leg_party', maxAgeDays: 180 },
  { type: 'classrup.mutiny.recovery_action/v1', owner: 'F02.S03.M04', audience: 'participants', signerRole: 'cycle_participant', maxAgeDays: 180 },
  { type: 'classrup.mutiny.item_valuation_projection/v1', owner: 'F02.S04.M03', audience: 'participants', signerRole: 'item_owner', maxAgeDays: 60 },
  { type: 'classrup.mutiny.valuation_flag/v1', owner: 'F02.S04.M03', audience: 'participants', signerRole: 'participant_or_owner', maxAgeDays: 60 },

  // F03 Services
  { type: 'classrup.services.offering/v1', owner: 'F03.S01.M01', audience: 'public', signerRole: 'provider', maxAgeDays: 90 },
  { type: 'classrup.services.availability_summary/v1', owner: 'F03.S01.M02', audience: 'public', signerRole: 'provider', maxAgeDays: 14 },
  { type: 'classrup.services.quote_request/v1', owner: 'F03.S02.M01', audience: 'participants', signerRole: 'client', maxAgeDays: 30 },
  { type: 'classrup.services.quote/v1', owner: 'F03.S02.M01', audience: 'participants', signerRole: 'provider', maxAgeDays: 30 },
  { type: 'classrup.services.quote_acceptance/v1', owner: 'F03.S02.M01', audience: 'participants', signerRole: 'client', maxAgeDays: 30 },
  { type: 'classrup.services.quote_decline/v1', owner: 'F03.S02.M01', audience: 'participants', signerRole: 'client_or_provider', maxAgeDays: 30 },
  { type: 'classrup.services.booking_confirmation/v1', owner: 'F03.S02.M01', audience: 'participants', signerRole: 'provider', maxAgeDays: 90 },
  { type: 'classrup.services.booking_cancellation/v1', owner: 'F03.S02.M01', audience: 'participants', signerRole: 'client_or_provider', maxAgeDays: 90 },
  { type: 'classrup.services.milestone_submission/v1', owner: 'F03.S02.M02', audience: 'participants', signerRole: 'provider', maxAgeDays: 90 },
  { type: 'classrup.services.milestone_approval/v1', owner: 'F03.S02.M02', audience: 'participants', signerRole: 'client', maxAgeDays: 90 },
  { type: 'classrup.services.milestone_changes_request/v1', owner: 'F03.S02.M02', audience: 'participants', signerRole: 'client', maxAgeDays: 90 },
  { type: 'classrup.services.booking_completion/v1', owner: 'F03.S02.M02', audience: 'participants', signerRole: 'client_and_provider', maxAgeDays: 180 },
  { type: 'classrup.services.dispute_notice/v1', owner: 'F03.S02.M03', audience: 'participants', signerRole: 'opener', maxAgeDays: 180 },
  { type: 'classrup.services.dispute_withdrawal/v1', owner: 'F03.S02.M03', audience: 'participants', signerRole: 'notice_opener', maxAgeDays: 180 },

  // F04 Auctions
  { type: 'classrup.auctions.auction/v1', owner: 'F04.S01.M01', audience: 'participants', signerRole: 'seller', maxAgeDays: 90 },
  { type: 'classrup.auctions.auction_cancel/v1', owner: 'F04.S01.M01', audience: 'participants', signerRole: 'seller', maxAgeDays: 90 },
  { type: 'classrup.auctions.host_acceptance/v1', owner: 'F04.S01.M01', audience: 'participants', signerRole: 'auction_host', roleResolution: 'named_relay', acknowledger: 'none', maxAgeDays: 90 },
  { type: 'classrup.auctions.auction_opened/v1', owner: 'F04.S01.M01', audience: 'participants', signerRole: 'auction_host', roleResolution: 'named_relay', acknowledger: 'none', maxAgeDays: 90 },
  { type: 'classrup.auctions.host_cancel/v1', owner: 'F04.S01.M01', audience: 'participants', signerRole: 'auction_host', roleResolution: 'named_relay', acknowledger: 'none', maxAgeDays: 90 },
  { type: 'classrup.auctions.bid/v1', owner: 'F04.S01.M02', audience: 'participants', signerRole: 'bidder', maxAgeDays: 30 },
  { type: 'classrup.auctions.bid_retraction/v1', owner: 'F04.S01.M02', audience: 'participants', signerRole: 'bidder', maxAgeDays: 30 },
  { type: 'classrup.auctions.bid_receipt/v1', owner: 'F04.S01.M02', audience: 'participants', signerRole: 'auction_host', roleResolution: 'named_relay', acknowledger: 'none', maxAgeDays: 90 },
  { type: 'classrup.auctions.retraction_receipt/v1', owner: 'F04.S01.M02', audience: 'participants', signerRole: 'auction_host', roleResolution: 'named_relay', acknowledger: 'none', maxAgeDays: 90 },
  { type: 'classrup.auctions.bid_outbid/v1', owner: 'F04.S01.M02', audience: 'participants', signerRole: 'auction_host', roleResolution: 'named_relay', acknowledger: 'none', maxAgeDays: 30 },
  { type: 'classrup.auctions.extension/v1', owner: 'F04.S02.M02', audience: 'participants', signerRole: 'auction_host', roleResolution: 'named_relay', acknowledger: 'none', maxAgeDays: 30 },
  { type: 'classrup.auctions.result/v1', owner: 'F04.S01.M03', audience: 'public', signerRole: 'auction_host', roleResolution: 'named_relay', maxAgeDays: null },
  { type: 'classrup.auctions.result_disclosure/v1', owner: 'F04.S01.M03', audience: 'participants', signerRole: 'auction_host', roleResolution: 'named_relay', acknowledger: 'none', maxAgeDays: 180 },
  { type: 'classrup.auctions.non_payment_report/v1', owner: 'F04.S01.M03', audience: 'participants', signerRole: 'seller', maxAgeDays: 90 },
  { type: 'classrup.auctions.second_chance_candidates/v1', owner: 'F04.S01.M03', audience: 'participants', signerRole: 'auction_host', roleResolution: 'named_relay', acknowledger: 'none', maxAgeDays: 30 },
  { type: 'classrup.auctions.second_chance_offer/v1', owner: 'F04.S01.M03', audience: 'participants', signerRole: 'seller', maxAgeDays: 30 },
  { type: 'classrup.auctions.second_chance_response/v1', owner: 'F04.S01.M03', audience: 'participants', signerRole: 'candidate', maxAgeDays: 30 },
  { type: 'classrup.auctions.void/v1', owner: 'F04.S02.M03', audience: 'participants', signerRole: 'auction_host', roleResolution: 'named_relay', acknowledger: 'none', maxAgeDays: null },
  { type: 'classrup.auctions.void_rescission/v1', owner: 'F04.S02.M03', audience: 'participants', signerRole: 'auction_host', roleResolution: 'named_relay', acknowledger: 'none', maxAgeDays: null },

  // F05 Rentals
  { type: 'classrup.rentals.offering/v1', owner: 'F05.S01.M01', audience: 'public', signerRole: 'owner', maxAgeDays: 90 },
  { type: 'classrup.rentals.busy_blocks/v1', owner: 'F05.S01.M01', audience: 'public', signerRole: 'owner', maxAgeDays: 365 },
  { type: 'classrup.rentals.rental_request/v1', owner: 'F05.S01.M01', audience: 'participants', signerRole: 'renter', maxAgeDays: 90 },
  { type: 'classrup.rentals.rental_confirmation/v1', owner: 'F05.S01.M01', audience: 'participants', signerRole: 'owner', maxAgeDays: 180 },
  { type: 'classrup.rentals.rental_cancellation/v1', owner: 'F05.S01.M01', audience: 'participants', signerRole: 'renter_or_owner', maxAgeDays: 180 },
  { type: 'classrup.rentals.reservation_frozen/v1', owner: 'F05.S01.M01', audience: 'participants', signerRole: 'owner_or_renter', maxAgeDays: 180 },
  { type: 'classrup.rentals.reservation_renegotiation/v1', owner: 'F05.S01.M01', audience: 'participants', signerRole: 'owner_and_renter', maxAgeDays: 180 },
  { type: 'classrup.rentals.deposit_terms/v1', owner: 'F05.S01.M02', audience: 'participants', signerRole: 'owner', maxAgeDays: 180 },
  { type: 'classrup.rentals.deposit_withdrawal/v1', owner: 'F05.S01.M02', audience: 'participants', signerRole: 'owner_or_renter', maxAgeDays: 180 },
  { type: 'classrup.rentals.deposit_release_attestation/v1', owner: 'F05.S01.M02', audience: 'participants', signerRole: 'owner', maxAgeDays: 180 },
  { type: 'classrup.rentals.forfeit_claim/v1', owner: 'F05.S01.M02', audience: 'participants', signerRole: 'owner', maxAgeDays: 180 },
  { type: 'classrup.rentals.forfeit_response/v1', owner: 'F05.S01.M02', audience: 'participants', signerRole: 'renter', maxAgeDays: 180 },
  { type: 'classrup.rentals.deposit_dispute_notice/v1', owner: 'F05.S01.M02', audience: 'participants', signerRole: 'designated_opener', maxAgeDays: 180 },
  { type: 'classrup.rentals.deposit_renegotiation/v1', owner: 'F05.S01.M02', audience: 'participants', signerRole: 'owner_and_renter', maxAgeDays: 180 },
  { type: 'classrup.rentals.handoff_report/v1', owner: 'F05.S02.M01', audience: 'participants', signerRole: 'owner_or_renter', maxAgeDays: 180 },
  { type: 'classrup.rentals.handoff_changes_request/v1', owner: 'F05.S02.M01', audience: 'participants', signerRole: 'non_author_party', maxAgeDays: 180 },
  { type: 'classrup.rentals.handoff_attestation/v1', owner: 'F05.S02.M01', audience: 'participants', signerRole: 'non_author_party', maxAgeDays: 180 },
  { type: 'classrup.rentals.return_report/v1', owner: 'F05.S02.M02', audience: 'participants', signerRole: 'renter', maxAgeDays: 180 },
  { type: 'classrup.rentals.return_attestation/v1', owner: 'F05.S02.M02', audience: 'participants', signerRole: 'owner', maxAgeDays: 180 },
  { type: 'classrup.rentals.owner_receipt/v1', owner: 'F05.S02.M02', audience: 'participants', signerRole: 'owner', maxAgeDays: 180 },
  { type: 'classrup.rentals.late_fee_adjustment/v1', owner: 'F05.S02.M02', audience: 'participants', signerRole: 'owner', maxAgeDays: 180 },
  { type: 'classrup.rentals.return_waiver/v1', owner: 'F05.S02.M02', audience: 'participants', signerRole: 'owner', maxAgeDays: 180 },
  { type: 'classrup.rentals.not_returned_declaration/v1', owner: 'F05.S02.M02', audience: 'participants', signerRole: 'owner', maxAgeDays: 180 },
  { type: 'classrup.rentals.return_renegotiation/v1', owner: 'F05.S02.M02', audience: 'participants', signerRole: 'owner_and_renter', maxAgeDays: 180 },
  { type: 'classrup.rentals.rental_completion/v1', owner: 'F05.S02.M02', audience: 'participants', signerRole: 'owner_and_renter', maxAgeDays: 180 },
  { type: 'classrup.rentals.damage_claim/v1', owner: 'F05.S02.M03', audience: 'participants', signerRole: 'owner', maxAgeDays: 180 },
  { type: 'classrup.rentals.damage_response/v1', owner: 'F05.S02.M03', audience: 'participants', signerRole: 'renter', maxAgeDays: 180 },
  { type: 'classrup.rentals.damage_counter_acceptance/v1', owner: 'F05.S02.M03', audience: 'participants', signerRole: 'owner', maxAgeDays: 180 },
  { type: 'classrup.rentals.damage_withdrawal/v1', owner: 'F05.S02.M03', audience: 'participants', signerRole: 'owner', maxAgeDays: 180 },
  { type: 'classrup.rentals.damage_escalation/v1', owner: 'F05.S02.M03', audience: 'participants', signerRole: 'designated_opener', maxAgeDays: 180 },
  { type: 'classrup.rentals.damage_renegotiation/v1', owner: 'F05.S02.M03', audience: 'participants', signerRole: 'owner_and_renter', maxAgeDays: 180 },

  // F06 Discovery
  { type: 'classrup.discovery.location_share/v1', owner: 'F06.S02.M02', audience: 'participants', signerRole: 'sharer', maxAgeDays: 1 },
  { type: 'classrup.discovery.location_share_revoke/v1', owner: 'F06.S02.M02', audience: 'participants', signerRole: 'sharer', maxAgeDays: 1 },
  { type: 'classrup.discovery.ranking_config/v1', owner: 'F06.S03.M01', audience: 'public', signerRole: 'publishing_relay', roleResolution: 'named_relay', maxAgeDays: null },

  // F07 Identity
  { type: 'classrup.identity.device_link/v1', owner: 'F07.S01.M01', audience: 'public', signerRole: 'root_key_plus_possession', maxAgeDays: null },
  { type: 'classrup.identity.handle_claim/v1', owner: 'F07.S01.M01', audience: 'public', signerRole: 'active_device', maxAgeDays: null },
  { type: 'classrup.identity.handle_release/v1', owner: 'F07.S01.M01', audience: 'public', signerRole: 'active_device', maxAgeDays: null },
  { type: 'classrup.identity.recovery_notice/v1', owner: 'F07.S01.M03', audience: 'public', signerRole: 'root_key', maxAgeDays: 30 },
  { type: 'classrup.identity.recovery_dispute/v1', owner: 'F07.S01.M03', audience: 'public', signerRole: 'existing_active_device', maxAgeDays: 30 },
  { type: 'classrup.identity.recovery_kit_notice/v1', owner: 'F07.S01.M03', audience: 'participants', signerRole: 'root_device', maxAgeDays: 90 },
  { type: 'classrup.identity.portable_doc/v1', owner: 'F07.S02.M01', audience: 'public', signerRole: 'root_key', maxAgeDays: null },
  { type: 'classrup.identity.profile/v1', owner: 'F07.S02.M02', audience: 'public', signerRole: 'owner_device', maxAgeDays: null },
  { type: 'classrup.identity.review/v1', owner: 'F07.S03.M01', audience: 'public', signerRole: 'review_author', maxAgeDays: null },
  { type: 'classrup.identity.review_ticket/v1', owner: 'F07.S03.M01', audience: 'participants', signerRole: 'issuing_party', maxAgeDays: 90 },
  { type: 'classrup.identity.attestation/v1', owner: 'F07.S03.M02', audience: 'public', signerRole: 'issuer_or_relay_email_check', roleResolution: 'principal_or_relay', maxAgeDays: null },
  { type: 'classrup.identity.attestation_revocation/v1', owner: 'F07.S03.M02', audience: 'public', signerRole: 'original_issuer', roleResolution: 'principal_or_relay', maxAgeDays: null },
  { type: 'classrup.identity.attestation_endorsement/v1', owner: 'F07.S03.M02', audience: 'public', signerRole: 'subject_did', maxAgeDays: null },

  // F08 Communications
  { type: 'classrup.comms.message/v1', owner: 'F08.S01.M01', audience: 'participants', signerRole: 'thread_participant', acknowledger: 'none', maxAgeDays: 30 },
  { type: 'classrup.comms.message_delete/v1', owner: 'F08.S01.M01', audience: 'participants', signerRole: 'message_author', acknowledger: 'none', maxAgeDays: 30 },
  { type: 'classrup.comms.message_receipt/v1', owner: 'F08.S01.M01', audience: 'participants', signerRole: 'recipient', acknowledger: 'none', maxAgeDays: 30 },
  { type: 'classrup.comms.mailbox_close/v1', owner: 'F08.S01.M01', audience: 'relay', signerRole: 'mailbox_owner', maxAgeDays: 30 },
  { type: 'classrup.comms.thread_open/v1', owner: 'F08.S01.M02', audience: 'participants', signerRole: 'created_by', maxAgeDays: 30 },
  { type: 'classrup.comms.attachment_share/v1', owner: 'F08.S01.M03', audience: 'participants', signerRole: 'uploader', maxAgeDays: 30 },
  { type: 'classrup.comms.offer_card/v1', owner: 'F08.S02.M01', audience: 'participants', signerRole: 'record_party', maxAgeDays: 30 },
  { type: 'classrup.comms.consent/v1', owner: 'F08.S02.M02', audience: 'participants', signerRole: 'subject_party_role', roleResolution: 'delegated_canonicalizer', maxAgeDays: 180, commitment: true },
  { type: 'classrup.comms.safe_spot/v1', owner: 'F08.S03.M01', audience: 'public', signerRole: 'curator', roleResolution: 'curator_listed', maxAgeDays: null },
  { type: 'classrup.comms.safe_spot_retirement/v1', owner: 'F08.S03.M01', audience: 'public', signerRole: 'curator_or_relay', roleResolution: 'curator_or_relay', maxAgeDays: null },
  { type: 'classrup.comms.curator_list/v1', owner: 'F08.S03.M01', audience: 'public', signerRole: 'hosting_relay', roleResolution: 'named_relay', maxAgeDays: null },
  { type: 'classrup.comms.checkin/v1', owner: 'F08.S03.M02', audience: 'participants', signerRole: 'checkin_party', maxAgeDays: 30 },
  { type: 'classrup.comms.no_show_report/v1', owner: 'F08.S03.M02', audience: 'participants', signerRole: 'checked_in_party', maxAgeDays: 30 },
  { type: 'classrup.comms.meetup/v1', owner: 'F08.S03.M03', audience: 'participants', signerRole: 'thread_party', maxAgeDays: 30 },
  { type: 'classrup.comms.meetup_cancel/v1', owner: 'F08.S03.M03', audience: 'participants', signerRole: 'meetup_party', maxAgeDays: 30 },

  // F09 Commerce
  { type: 'classrup.commerce.deal/v1', owner: 'F09.S01.M01', audience: 'participants', signerRole: 'context_opener', maxAgeDays: 180, commitment: true },
  { type: 'classrup.commerce.deal_cancel/v1', owner: 'F09.S01.M01', audience: 'participants', signerRole: 'party_or_context_owner', maxAgeDays: 180 },
  { type: 'classrup.commerce.deal_completion/v1', owner: 'F09.S01.M01', audience: 'participants', signerRole: 'deal_party', maxAgeDays: 180 },
  { type: 'classrup.commerce.payment_claim/v1', owner: 'F09.S01.M01', audience: 'participants', signerRole: 'obligation_payer', maxAgeDays: 180 },
  { type: 'classrup.commerce.payment_ack/v1', owner: 'F09.S01.M01', audience: 'participants', signerRole: 'obligation_payee', maxAgeDays: 180 },
  { type: 'classrup.commerce.payment_dispute/v1', owner: 'F09.S01.M01', audience: 'participants', signerRole: 'obligation_payee', maxAgeDays: 180 },
  { type: 'classrup.commerce.cash_terms/v1', owner: 'F09.S01.M02', audience: 'participants', signerRole: 'obligation_payee', maxAgeDays: 90 },
  { type: 'classrup.commerce.cash_terms_accept/v1', owner: 'F09.S01.M02', audience: 'participants', signerRole: 'obligation_payer', maxAgeDays: 90 },
  { type: 'classrup.commerce.cash_terms_decline/v1', owner: 'F09.S01.M02', audience: 'participants', signerRole: 'obligation_payer', maxAgeDays: 90 },
  { type: 'classrup.commerce.crypto_request/v1', owner: 'F09.S01.M03', audience: 'participants', signerRole: 'obligation_payee', maxAgeDays: 90 },
  { type: 'classrup.commerce.crypto_request_cancel/v1', owner: 'F09.S01.M03', audience: 'participants', signerRole: 'obligation_payee', maxAgeDays: 90 },
  { type: 'classrup.commerce.receipt/v1', owner: 'F09.S02.M01', audience: 'participants', signerRole: 'claim_party', maxAgeDays: 180 },
  { type: 'classrup.commerce.dispute/v1', owner: 'F09.S02.M02', audience: 'participants', signerRole: 'dispute_opener', maxAgeDays: 180 },
  { type: 'classrup.commerce.dispute_evidence/v1', owner: 'F09.S02.M02', audience: 'participants', signerRole: 'party_or_mediator', maxAgeDays: 180 },
  { type: 'classrup.commerce.dispute_response/v1', owner: 'F09.S02.M02', audience: 'participants', signerRole: 'respondent', maxAgeDays: 180 },
  { type: 'classrup.commerce.dispute_mediator/v1', owner: 'F09.S02.M02', audience: 'participants', signerRole: 'dispute_party', maxAgeDays: 180 },
  { type: 'classrup.commerce.dispute_mediator_accept/v1', owner: 'F09.S02.M02', audience: 'participants', signerRole: 'dispute_party', maxAgeDays: 180 },
  { type: 'classrup.commerce.dispute_outcome/v1', owner: 'F09.S02.M02', audience: 'participants', signerRole: 'party_or_mediator', maxAgeDays: 180 },
  { type: 'classrup.commerce.dispute_outcome_accept/v1', owner: 'F09.S02.M02', audience: 'participants', signerRole: 'dispute_party', maxAgeDays: 180 },
  { type: 'classrup.commerce.dispute_withdraw/v1', owner: 'F09.S02.M02', audience: 'participants', signerRole: 'dispute_opener', maxAgeDays: 180 },
  { type: 'classrup.commerce.fx_quote_revocation/v1', owner: 'F09.S03.M02', audience: 'participants', signerRole: 'quote_issuer', maxAgeDays: 30 },

  // F10 Privacy
  { type: 'classrup.privacy.consent_statement/v1', owner: 'F10.S01.M01', audience: 'relay', signerRole: 'principal', privacyClass: 'P2', maxAgeDays: 365 },
  { type: 'classrup.privacy.consent_withdrawal/v1', owner: 'F10.S01.M01', audience: 'relay', signerRole: 'principal', privacyClass: 'P2', maxAgeDays: 365 },
  { type: 'classrup.privacy.deletion_statement/v1', owner: 'F10.S01.M04', audience: 'relay', signerRole: 'principal', maxAgeDays: 30 },
  { type: 'classrup.privacy.deletion_notice/v1', owner: 'F10.S01.M04', audience: 'participants', signerRole: 'principal', maxAgeDays: 30 },

  // F11 Federation
  { type: 'classrup.federation.tombstone/v1', owner: 'F11.S01.M02', audience: 'public', signerRole: 'target_author', maxAgeDays: null },
  { type: 'classrup.federation.ack/v1', owner: 'F11.S01.M02', audience: 'participants', signerRole: 'recipient', acknowledger: 'none', maxAgeDays: 30 },
  { type: 'classrup.federation.relay_removal/v1', owner: 'F11.S01.M02', audience: 'public', signerRole: 'hosting_relay', roleResolution: 'named_relay', maxAgeDays: null },
  { type: 'classrup.federation.peer_offer/v1', owner: 'F11.S03.M01', audience: 'relay_to_relay', signerRole: 'proposing_relay', roleResolution: 'named_relay', maxAgeDays: 30 },
  { type: 'classrup.federation.peer_accept/v1', owner: 'F11.S03.M01', audience: 'relay_to_relay', signerRole: 'accepting_relay', roleResolution: 'named_relay', maxAgeDays: 30 },
  { type: 'classrup.federation.key_rotation/v1', owner: 'F11.S03.M01', audience: 'relay_to_relay', signerRole: 'rotating_relay', roleResolution: 'named_relay', maxAgeDays: null },
  { type: 'classrup.federation.relay_identity/v1', owner: 'F11.S03.M01', audience: 'public', signerRole: 'relay_self', roleResolution: 'named_relay', maxAgeDays: null },
  { type: 'classrup.federation.blocklist/v1', owner: 'F11.S03.M02', audience: 'relay_to_relay', signerRole: 'publishing_relay', roleResolution: 'named_relay', maxAgeDays: null },
  { type: 'classrup.federation.move/v1', owner: 'F11.S03.M03', audience: 'public', signerRole: 'subject_or_relay', roleResolution: 'principal_or_relay', maxAgeDays: null, commitment: true },
  { type: 'classrup.federation.move_cancel/v1', owner: 'F11.S03.M03', audience: 'public', signerRole: 'subject_non_move_key', maxAgeDays: null },

  // F12 Moderation
  { type: 'classrup.moderation.report/v1', owner: 'F12.S01.M01', audience: 'relay', signerRole: 'reporter', privacyClass: 'P2', maxAgeDays: 90 },
  { type: 'classrup.moderation.reportwithdrawal/v1', owner: 'F12.S01.M01', audience: 'relay', signerRole: 'reporter', privacyClass: 'P2', maxAgeDays: 90 },
  { type: 'classrup.moderation.reportreceipt/v1', owner: 'F12.S01.M01', audience: 'participants', signerRole: 'addressed_relay', roleResolution: 'named_relay', acknowledger: 'none', maxAgeDays: 90 },
  { type: 'classrup.moderation.reportlinked/v1', owner: 'F12.S01.M01', audience: 'participants', signerRole: 'addressed_relay', roleResolution: 'named_relay', acknowledger: 'none', maxAgeDays: 90 },
  { type: 'classrup.moderation.reportoutcome/v1', owner: 'F12.S01.M01', audience: 'participants', signerRole: 'addressed_relay', roleResolution: 'named_relay', acknowledger: 'none', maxAgeDays: 90 },
  { type: 'classrup.moderation.appeal/v1', owner: 'F12.S01.M03', audience: 'relay', signerRole: 'appellant', privacyClass: 'P2', maxAgeDays: 90 },
  { type: 'classrup.moderation.appealwithdrawal/v1', owner: 'F12.S01.M03', audience: 'relay', signerRole: 'appellant', privacyClass: 'P2', maxAgeDays: 90 },
  { type: 'classrup.moderation.appealreceipt/v1', owner: 'F12.S01.M03', audience: 'participants', signerRole: 'issuing_relay', roleResolution: 'named_relay', acknowledger: 'none', maxAgeDays: 90 },
  { type: 'classrup.moderation.appealstatus/v1', owner: 'F12.S01.M03', audience: 'participants', signerRole: 'issuing_relay', roleResolution: 'named_relay', acknowledger: 'none', maxAgeDays: 90 },
  { type: 'classrup.moderation.appealdecision/v1', owner: 'F12.S01.M03', audience: 'participants', signerRole: 'issuing_relay', roleResolution: 'named_relay', acknowledger: 'none', maxAgeDays: 180 },
  { type: 'classrup.moderation.appealmoot/v1', owner: 'F12.S01.M03', audience: 'participants', signerRole: 'issuing_relay', roleResolution: 'named_relay', acknowledger: 'none', maxAgeDays: 90 },
  { type: 'classrup.moderation.reasons/v1', owner: 'F12.S02.M01', audience: 'participants', signerRole: 'issuing_relay', roleResolution: 'named_relay', acknowledger: 'none', maxAgeDays: 180 },
  { type: 'classrup.moderation.reversal/v1', owner: 'F12.S02.M01', audience: 'participants', signerRole: 'issuing_relay', roleResolution: 'named_relay', acknowledger: 'none', maxAgeDays: 180 },
  { type: 'classrup.moderation.moderation_key/v1', owner: 'F12.S02.M01', audience: 'public', signerRole: 'relay_identity', roleResolution: 'named_relay', maxAgeDays: 365 },
  { type: 'classrup.moderation.advisory/v1', owner: 'F12.S02.M01', audience: 'public', signerRole: 'subscribed_publisher', roleResolution: 'subscribed', maxAgeDays: 90 },
  { type: 'classrup.moderation.advisoryretraction/v1', owner: 'F12.S02.M01', audience: 'public', signerRole: 'subscribed_publisher', roleResolution: 'subscribed', maxAgeDays: 90 },
  { type: 'classrup.moderation.policy/v1', owner: 'F12.S02.M03', audience: 'public', signerRole: 'publishing_relay', roleResolution: 'named_relay', maxAgeDays: null },

  // F13 Notifications
  { type: 'classrup.notify.quiet_hours_mirror/v1', owner: 'F13.S02.M02', audience: 'relay', signerRole: 'principal', maxAgeDays: 400 },
  { type: 'classrup.notify.preference_mirror/v1', owner: 'F13.S02.M04', audience: 'relay', signerRole: 'principal', maxAgeDays: 400 },
  { type: 'classrup.notify.channel_consent_statement/v1', owner: 'F13.S02.M03', audience: 'relay', signerRole: 'principal', privacyClass: 'P2', maxAgeDays: 400 },
  { type: 'classrup.notify.channel_withdrawal/v1', owner: 'F13.S02.M03', audience: 'relay', signerRole: 'principal', privacyClass: 'P2', maxAgeDays: 400 },
  { type: 'classrup.notify.channel_withdrawal_receipt/v1', owner: 'F13.S02.M03', audience: 'participants', signerRole: 'relay_identity', roleResolution: 'named_relay', acknowledger: 'none', maxAgeDays: 400 },

  // F15 Platform
  { type: 'classrup.platform.relay_receipt/v1', owner: 'F15.S02.M01', audience: 'participants', signerRole: 'relay_identity', roleResolution: 'named_relay', acknowledger: 'none', maxAgeDays: 30 },
  { type: 'classrup.platform.relay_rotation/v1', owner: 'F15.S02.M01', audience: 'public', signerRole: 'relay_identity', roleResolution: 'named_relay', maxAgeDays: null },
  { type: 'classrup.platform.relay_key_revocation/v1', owner: 'F15.S02.M01', audience: 'public', signerRole: 'relay_identity', roleResolution: 'named_relay', maxAgeDays: null },
  { type: 'classrup.platform.relay_restore/v1', owner: 'F15.S03.M03', audience: 'public', signerRole: 'relay_identity', roleResolution: 'named_relay', maxAgeDays: null },
  { type: 'classrup.platform.tenant_config/v1', owner: 'F15.S04.M03', audience: 'public', signerRole: 'relay_identity', roleResolution: 'named_relay', maxAgeDays: null },

  // F16 Security
  { type: 'classrup.security.role_statement/v1', owner: 'F16.S01.M01', audience: 'public', signerRole: 'relay', roleResolution: 'named_relay', maxAgeDays: null },
  { type: 'classrup.security.role_approval/v1', owner: 'F16.S01.M01', audience: 'relay_local', signerRole: 'relay_admin', maxAgeDays: 30 },
  { type: 'classrup.security.audit_anchor/v1', owner: 'F16.S01.M01', audience: 'public', signerRole: 'relay', roleResolution: 'named_relay', maxAgeDays: null },
  { type: 'classrup.security.keyrevocation/v1', owner: 'F16.S02.M02', audience: 'public', signerRole: 'key_revoker', roleResolution: 'principal_or_relay', maxAgeDays: null },
  { type: 'classrup.security.incident_notice/v1', owner: 'F16.S03.M02', audience: 'participants', signerRole: 'relay', roleResolution: 'named_relay', acknowledger: 'none', maxAgeDays: 180 },

  // F18 Governance
  { type: 'classrup.governance.jurisdiction_profile/v1', owner: 'F18.S01.M01', audience: 'public', signerRole: 'publisher', maxAgeDays: null },
  { type: 'classrup.governance.jurisdiction_profile_retirement/v1', owner: 'F18.S01.M01', audience: 'public', signerRole: 'publisher', maxAgeDays: null },
  { type: 'classrup.governance.rule_pack/v1', owner: 'F18.S01.M02', audience: 'public', signerRole: 'publisher', maxAgeDays: null },
  { type: 'classrup.governance.taxonomy_pack/v1', owner: 'F18.S01.M03', audience: 'public', signerRole: 'publisher', maxAgeDays: null },
  { type: 'classrup.governance.policy_proposal/v1', owner: 'F18.S02.M01', audience: 'public', signerRole: 'publisher', maxAgeDays: null },
  { type: 'classrup.governance.policy_decision/v1', owner: 'F18.S02.M01', audience: 'public', signerRole: 'delegated_decider', roleResolution: 'delegated_authority_list', maxAgeDays: null },
  { type: 'classrup.governance.policy_withdrawal/v1', owner: 'F18.S02.M01', audience: 'public', signerRole: 'publisher', maxAgeDays: null },
  { type: 'classrup.governance.policy_cosign/v1', owner: 'F18.S02.M01', audience: 'public', signerRole: 'delegated_cosigner', roleResolution: 'delegated_authority_list', maxAgeDays: 60 },
  { type: 'classrup.governance.authority_list/v1', owner: 'F18.S02.M01', audience: 'public', signerRole: 'publisher', maxAgeDays: null },
  { type: 'classrup.governance.policy_comment/v1', owner: 'F18.S02.M01', audience: 'community', signerRole: 'comment_author', maxAgeDays: 45 },
  { type: 'classrup.governance.transparency_counts/v1', owner: 'F18.S02.M02', audience: 'participants', signerRole: 'relay', roleResolution: 'named_relay', acknowledger: 'none', maxAgeDays: 30 },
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
  'classrup.comms.consent/v1',
  'accepting_party',
);
REGISTRY_RECORD['classrup.mutiny.reservation_release/v1'] = buildAlias(
  'classrup.mutiny.reservation_release/v1',
  'F02.S03.M02',
  'classrup.bazaar.reservation_release/v1',
  'reservation_signer',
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
  envelope: { readonly author: string; readonly payload: Readonly<Record<string, unknown>> },
): string | undefined {
  const resolved = entryFor(type, { followAlias: true });
  if (!resolved) return undefined;
  const canonicalType = resolved.type;
  const p = envelope.payload;

  if (canonicalType === 'classrup.federation.move/v1') {
    const subject = typeof p['subjectDid'] === 'string' && p['subjectDid'].length > 0 ? p['subjectDid'] : envelope.author;
    return `move:${subject}`;
  }
  if (canonicalType === 'classrup.comms.consent/v1') {
    return `consent:${envelope.author}:${String(p['subjectType'] ?? '')}:${String(p['subjectRef'] ?? '')}:${String(p['statementKey'] ?? '')}`;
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
    const subA = typeof pa['subjectDid'] === 'string' ? pa['subjectDid'] : a.author;
    const subB = typeof pb['subjectDid'] === 'string' ? pb['subjectDid'] : b.author;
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

function lookupMapOrFn<T>(source: ReadonlyMap<string, T> | ((key: string) => T | undefined) | undefined, key: string): T | undefined {
  if (!source) return undefined;
  return typeof source === 'function' ? source(key) : source.get(key);
}

const FOURTEEN_DAYS_MS = 14 * DAY_MS;

export function roleFor(
  type: string,
  context: RoleResolutionContext,
  resolvers: RoleResolutionResolvers = {},
): Result<ResolvedSignerRole, AppError> {
  // Ignore context.expectedRole completely per F16.S01.M01 RoleResolverPort invariant
  const resolvedEntry = entryFor(type, { followAlias: true });
  if (!resolvedEntry) {
    return portableErr('FEDERATION_SIGNER_ROLE_INVALID', { type, reason: 'unregistered_statement_type' });
  }

  const { envelope } = context;
  const author = envelope.author;
  if (typeof author !== 'string' || author.length === 0) {
    return portableErr('FEDERATION_SIGNER_ROLE_INVALID', { type, reason: 'missing_author' });
  }
  const signerKey =
    typeof envelope.ext?.['signerKey'] === 'string' && envelope.ext['signerKey'].length > 0
      ? envelope.ext['signerKey']
      : author;

  const p = envelope.payload;
  const keyClassFromResolver = resolvers.keyClassResolver?.(signerKey) ?? resolvers.keyClassResolver?.(author);

  // Determine effective required keyClass for principal_or_relay types
  let effectiveClass: 'principal' | 'relay' = resolvedEntry.keyClass === 'relay' ? 'relay' : 'principal';
  if (resolvedEntry.type === 'classrup.identity.attestation/v1' && p['kind'] === 'relay_email_check') {
    effectiveClass = 'relay';
  } else if (
    resolvedEntry.type === 'classrup.federation.move/v1' &&
    p['issuerKind'] === 'relay'
  ) {
    effectiveClass = 'relay';
  } else if (
    resolvedEntry.type === 'classrup.security.keyrevocation/v1' &&
    (p['reason'] === 'administrative' || p['keyScope'] === 'relay_owned')
  ) {
    effectiveClass = 'relay';
  }

  // V10: Strict separation between principal and relay key classes
  if (keyClassFromResolver && keyClassFromResolver !== 'unknown' && keyClassFromResolver !== effectiveClass) {
    return portableErr('FEDERATION_SIGNER_ROLE_INVALID', { type: resolvedEntry.type, reason: 'key_class_mismatch' });
  }

  if (effectiveClass === 'principal' && resolvers.portableDocs) {
    const doc = lookupMapOrFn(resolvers.portableDocs, author);
    if (!doc) {
      return portableErr('FEDERATION_SIGNER_ROLE_INVALID', { type: resolvedEntry.type, reason: 'portable_doc_missing' });
    }
    if (doc.revokedKeys?.includes(signerKey) || !doc.activeKeys.includes(signerKey)) {
      return portableErr('FEDERATION_SIGNER_ROLE_INVALID', { type: resolvedEntry.type, reason: 'signer_key_not_active' });
    }
  }

  const mode = resolvedEntry.roleResolution;

  if (mode === 'named_relay' || (resolvedEntry.keyClass === 'principal_or_relay' && effectiveClass === 'relay')) {
    const relayId = String(p['relayId'] ?? p['hostRelayId'] ?? context.targetRelayId ?? author);
    if (resolvers.pinnedRelayKeys) {
      const pinned = lookupMapOrFn(resolvers.pinnedRelayKeys, relayId);
      if (!pinned || (!pinned.includes(signerKey) && !pinned.includes(author))) {
        return portableErr('FEDERATION_SIGNER_ROLE_INVALID', { type: resolvedEntry.type, reason: 'relay_key_unpinned' });
      }
    } else if (keyClassFromResolver !== 'relay' || (relayId.startsWith('relay:') && relayId !== author)) {
      return portableErr('FEDERATION_SIGNER_ROLE_INVALID', { type: resolvedEntry.type, reason: 'relay_pin_required' });
    }
    if (author === 'did:key:anonymous') {
      return portableErr('FEDERATION_SIGNER_ROLE_INVALID', { type: resolvedEntry.type, reason: 'relay_key_required' });
    }
    return ok({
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
    if (!publisherId) {
      return portableErr('FEDERATION_SIGNER_ROLE_INVALID', { type: resolvedEntry.type, reason: 'publisher_id_missing' });
    }
    // V13: Decider/cosigner must differ from publisher
    if (author === publisherId) {
      return portableErr('FEDERATION_SIGNER_ROLE_INVALID', { type: resolvedEntry.type, reason: 'self_decision_forbidden' });
    }
    const lists = lookupMapOrFn(resolvers.authorityLists, publisherId);
    if (!lists || lists.length === 0) {
      return portableErr('FEDERATION_SIGNER_ROLE_INVALID', { type: resolvedEntry.type, reason: 'authority_list_missing' });
    }
    const decidedAtStr = typeof p['decidedAt'] === 'string' ? p['decidedAt'] : envelope.createdAt;
    const decidedAtMs = decidedAtStr ? Date.parse(decidedAtStr) : Number.POSITIVE_INFINITY;
    const refReceiptStr = context.receiptAt ?? (typeof p['proposalReceiptAt'] === 'string' ? p['proposalReceiptAt'] : decidedAtStr);
    const refReceiptMs = refReceiptStr ? Date.parse(refReceiptStr) : NaN;
    if (Number.isNaN(refReceiptMs)) {
      return portableErr('FEDERATION_SIGNER_ROLE_INVALID', { type: resolvedEntry.type, reason: 'receipt_time_missing' });
    }

    const requiredRoles =
      resolvedEntry.type === 'classrup.governance.policy_decision/v1' ? new Set(['decider']) : new Set(['decider', 'cosigner']);

    let matched = false;
    for (const list of lists) {
      const anchoredMs = Date.parse(list.anchoredAt);
      if (Number.isNaN(anchoredMs) || (!Number.isNaN(decidedAtMs) && anchoredMs > decidedAtMs)) {
        continue;
      }
      for (const entry of list.entries) {
        if ((entry.key === author || entry.key === signerKey) && requiredRoles.has(entry.role)) {
          const listedMs = Date.parse(entry.firstListedReceiptAt);
          if (!Number.isNaN(listedMs) && refReceiptMs - listedMs >= FOURTEEN_DAYS_MS) {
            matched = true;
            break;
          }
        }
      }
      if (matched) break;
    }

    if (!matched) {
      return portableErr('FEDERATION_SIGNER_ROLE_INVALID', {
        type: resolvedEntry.type,
        reason: 'delegated_authority_not_anchored_14d',
      });
    }

    return ok({
      type: resolvedEntry.type,
      role: resolvedEntry.signerRole,
      keyClass: 'principal',
      signerKey,
      author,
      verifiedBy: mode,
    });
  }

  if (mode === 'relay_operator') {
    const relayId = String(p['relayId'] ?? context.targetRelayId ?? '');
    if (!relayId) {
      return portableErr('FEDERATION_SIGNER_ROLE_INVALID', { type: resolvedEntry.type, reason: 'relay_id_missing' });
    }
    const opKeys = lookupMapOrFn(resolvers.operatorKeys, relayId);
    if (!opKeys || (!opKeys.includes(author) && !opKeys.includes(signerKey))) {
      return portableErr('FEDERATION_SIGNER_ROLE_INVALID', { type: resolvedEntry.type, reason: 'operator_key_unauthorized' });
    }

    if (resolvedEntry.type === 'classrup.governance.transparency_report/v1') {
      const draftObj = typeof p['draft'] === 'object' && p['draft'] !== null ? (p['draft'] as Record<string, unknown>) : undefined;
      const draftCid = typeof p['draftCid'] === 'string' ? p['draftCid'] : undefined;
      const compiler =
        context.draftAuthor ??
        (typeof p['compilerDid'] === 'string' ? p['compilerDid'] : undefined) ??
        (typeof draftObj?.['author'] === 'string' ? draftObj['author'] : undefined) ??
        (draftCid ? resolvers.compilerResolver?.(draftCid) : undefined);

      if (!compiler || compiler === author) {
        return portableErr('FEDERATION_SIGNER_ROLE_INVALID', {
          type: resolvedEntry.type,
          reason: 'transparency_self_review_forbidden',
        });
      }
    }

    return ok({
      type: resolvedEntry.type,
      role: resolvedEntry.signerRole,
      keyClass: 'principal',
      signerKey,
      author,
      verifiedBy: mode,
    });
  }

  if (mode === 'delegated_canonicalizer') {
    const subjectType = typeof p['subjectType'] === 'string' ? p['subjectType'] : '';
    const subjectRef = typeof p['subjectRef'] === 'string' ? p['subjectRef'] : '';
    const statementKey = typeof p['statementKey'] === 'string' ? p['statementKey'] : undefined;
    const canonicalizer = lookupMapOrFn(resolvers.subjectCanonicalizers, subjectType);
    if (!canonicalizer) {
      return portableErr('FEDERATION_SIGNER_ROLE_INVALID', {
        type: resolvedEntry.type,
        reason: 'subject_canonicalizer_missing',
      });
    }
    const resolvedParty = canonicalizer.partyRole(subjectRef, author, statementKey);
    if (!resolvedParty || resolvedParty === 'none') {
      return portableErr('FEDERATION_SIGNER_ROLE_INVALID', {
        type: resolvedEntry.type,
        reason: 'party_not_authorized',
      });
    }
    return ok({
      type: resolvedEntry.type,
      role: resolvedParty,
      keyClass: 'principal',
      signerKey,
      author,
      verifiedBy: mode,
    });
  }

  if (mode === 'curator_listed' || mode === 'curator_or_relay') {
    const relayId = String(p['relayId'] ?? context.targetRelayId ?? '');
    const curators = relayId ? lookupMapOrFn(resolvers.curatorLists, relayId) : undefined;
    const pinned = relayId ? lookupMapOrFn(resolvers.pinnedRelayKeys, relayId) : undefined;
    const isCurator = Boolean(curators && (curators.includes(author) || curators.includes(signerKey)));
    const isRelay = mode === 'curator_or_relay' && Boolean(pinned && (pinned.includes(author) || pinned.includes(signerKey)));
    if ((resolvers.curatorLists || resolvers.pinnedRelayKeys) && !isCurator && !isRelay) {
      return portableErr('FEDERATION_SIGNER_ROLE_INVALID', { type: resolvedEntry.type, reason: 'curator_or_relay_unauthorized' });
    }
    return ok({
      type: resolvedEntry.type,
      role: resolvedEntry.signerRole,
      keyClass: isRelay ? 'relay' : 'principal',
      signerKey,
      author,
      verifiedBy: mode,
    });
  }

  if (mode === 'subscribed') {
    if (resolvers.subscriptions) {
      const subs = lookupMapOrFn(resolvers.subscriptions, context.targetRelayId ?? 'default') ?? [];
      if (!subs.includes(author) && !subs.includes(signerKey)) {
        return portableErr('FEDERATION_SIGNER_ROLE_INVALID', { type: resolvedEntry.type, reason: 'publisher_not_subscribed' });
      }
    }
    return ok({
      type: resolvedEntry.type,
      role: resolvedEntry.signerRole,
      keyClass: 'relay',
      signerKey,
      author,
      verifiedBy: mode,
    });
  }

  // Default: 'principal' (plus reservation cycle giver & explicit owner checks)
  if (resolvedEntry.type === 'classrup.bazaar.reservation/v1') {
    const holder = typeof p['holder'] === 'object' && p['holder'] !== null ? (p['holder'] as Record<string, unknown>) : undefined;
    if (holder?.['type'] === 'cycle' && context.cycleGivers && !context.cycleGivers.includes(author)) {
      return portableErr('FEDERATION_SIGNER_ROLE_INVALID', {
        type: resolvedEntry.type,
        reason: 'cycle_reservation_requires_giver',
      });
    }
  }

  const ownerCheckFields = ['publisherId', 'providerId', 'ownerId', 'did', 'sellerId', 'sharerDid'] as const;
  for (const field of ownerCheckFields) {
    const expectedDid = p[field];
    if (typeof expectedDid === 'string' && expectedDid.length > 0 && expectedDid !== author) {
      return portableErr('FEDERATION_SIGNER_ROLE_INVALID', {
        type: resolvedEntry.type,
        reason: 'author_payload_mismatch',
      });
    }
  }

  return ok({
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

export function clearRoleCaches(): void {
  // Registry is stateless & immutable; explicit no-op hook for test symmetry
}

export function isOkResult<T>(r: Result<T, AppError>): r is { readonly ok: true; readonly value: T } {
  return r.ok;
}

export function noopErrResult<T>(e: AppError): Result<T, AppError> {
  return err(e);
}
