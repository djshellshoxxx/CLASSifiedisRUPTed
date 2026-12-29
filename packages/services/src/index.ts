// @classrup/services — Feature F03 Services Marketplace (Layer 3, ADR-0009 strictly noncustodial).
// Exports all 5 modules (41/41 commands & queries + 40 event subscribers), all repos, error catalogs, and export sections.
import type { AnyDefinition } from '@classrup/kernel';
import {
  skillsDefinitions,
  type SkillsOptions,
} from './service_catalog/skills/index.ts';
import {
  availabilityDefinitions,
  type AvailabilityOptions,
} from './service_catalog/availability/index.ts';
import {
  quotesDefinitions,
  type QuotesOptions,
} from './service_booking/quotes/index.ts';
import {
  milestonesDefinitions,
  type MilestonesOptions,
} from './service_booking/milestones/index.ts';
import {
  disputesDefinitions,
  type ServicesDisputesOptions,
} from './service_booking/disputes/index.ts';

export * as skills from './service_catalog/skills/index.ts';
export * as availability from './service_catalog/availability/index.ts';
export * as quotes from './service_booking/quotes/index.ts';
export * as milestones from './service_booking/milestones/index.ts';
export * as disputes from './service_booking/disputes/index.ts';

export * from './shared.ts';
export { servicesExportSections } from './export.ts';

// Re-export all module builders, repos, error catalogs, and key helpers at the package root.
export {
  buildOfferingProjection,
  ingestForeignOfferingProjection,
  offeringProjectionRepo,
  offeringPublishedEvent,
  offeringQuarantineRepo,
  offeringRateRepo,
  offeringRepo,
  offeringRevisedEvent,
  offeringWithdrawnEvent,
  recordOfferingRelayRefusal,
  resolveBookableOffering,
  skillsDefinitions,
  skillsErrors,
  sweepExpiredDraftOfferings,
  type ServiceListingPort,
  type ServiceListingView,
  type ServiceOffering,
  type SkillsOptions,
  type SkillTaxonomyPort,
  type PublicOfferingProjection,
} from './service_catalog/skills/index.ts';

export {
  availabilityChangedEvent,
  availabilityDefinitions,
  availabilityErrors,
  availabilityQuarantineRepo,
  availabilitySummaryRepo,
  calendarRepo,
  commitHoldInTx,
  expandSlotsForRange,
  extendHoldInTx,
  findCalendarForProvider,
  flagAffectedHoldsInTx,
  generateSummaryWindows,
  holdSlotInTx,
  ingestAvailabilitySummary,
  intervalsOverlapWithBuffers,
  isCanonicalIanaTimeZone,
  isGeneratedSlot,
  isHoldActiveAt,
  releaseHoldInTx,
  slotCommittedEvent,
  slotHeldEvent,
  slotHoldRepo,
  slotReleasedEvent,
  sweepExpiredHolds,
  type AvailabilityCalendar,
  type AvailabilityOptions,
  type SlotHold,
} from './service_catalog/availability/index.ts';

export {
  bookingCancelledEvent,
  bookingConfirmedEvent,
  bookingInboxRateRepo,
  bookingQuarantineRepo,
  bookingRepo,
  bookingRevisionHash,
  bookingStatementRepo,
  evaluateCancellationFee,
  evaluateLateFeeDeliveryEvidence,
  materializeBookedMilestones,
  milestonePlansEqual,
  quoteAcceptedEvent,
  quoteDeclinedEvent,
  quoteExpiredEvent,
  quoteIssuedEvent,
  quoteRequestRepo,
  quoteRequestedEvent,
  quotesDefinitions,
  quotesErrors,
  serviceQuoteRepo,
  sweepBookingTimeouts,
  validateMilestonePlan,
  type Booking,
  type BookingConsentPort,
  type QuoteAttachmentPort,
  type QuoteRequest,
  type QuotesOptions,
  type ServiceQuote,
} from './service_booking/quotes/index.ts';

export {
  bookingCompletedEvent,
  computeBookingCompletionSummary,
  milestoneApprovedEvent,
  milestoneChangesRequestedEvent,
  milestoneInboxRateRepo,
  milestoneQuarantineRepo,
  milestoneRepo,
  milestonesDefinitions,
  milestonesErrors,
  milestoneSettledEvent,
  milestoneStatementRepo,
  milestoneSubmittedEvent,
  validateDeliverables,
  type Deliverable,
  type Milestone,
  type MilestonesOptions,
} from './service_booking/milestones/index.ts';

export {
  assembleEvidencePack,
  buildScopeKey,
  computeDisputeWindowEndsAt,
  disputeLinkRepo,
  disputeQuarantineRepo,
  disputeRateRepo,
  disputesDefinitions,
  disputeStatementRepo,
  resolveDisputeOutcomeMapping,
  retryPendingDisputeLink,
  SCOPE_TO_COMMERCE_REASON,
  servicesDisputeClosedEvent,
  servicesDisputeOpenedEvent,
  servicesDisputesErrors,
  sweepStaleCounterpartyDisputeLinks,
  type CommerceDisputePort,
  type DisputeAttachmentCheckPort,
  type ServiceDisputeLink,
  type ServicesDisputesOptions,
} from './service_booking/disputes/index.ts';

export interface ServicesMarketplaceOptions {
  localPrincipal(): string;
  readonly skills?: Omit<SkillsOptions, 'localPrincipal'>;
  readonly availability?: Omit<AvailabilityOptions, 'localPrincipal'>;
  readonly quotes?: Omit<QuotesOptions, 'localPrincipal'>;
  readonly milestones?: Omit<MilestonesOptions, 'localPrincipal'>;
  readonly disputes?: Omit<ServicesDisputesOptions, 'localPrincipal'>;
}

/**
 * Combined F03 Services Marketplace definitions:
 * - F03.S01.M01 Service skills catalog (6 ops + 4 subscribers)
 * - F03.S01.M02 Service availability (11 ops + 6 subscribers)
 * - F03.S02.M01 Service quotes and booking (12 ops + 10 subscribers)
 * - F03.S02.M02 Service milestones (7 ops + 16 subscribers)
 * - F03.S02.M03 Service disputes (5 ops + 4 subscribers)
 * Total: 41 commands & queries + 40 event subscribers.
 */
export function servicesDefinitions(options: ServicesMarketplaceOptions) {
  const skillsDefs = skillsDefinitions({ localPrincipal: options.localPrincipal, ...options.skills });
  const availabilityDefs = availabilityDefinitions({ localPrincipal: options.localPrincipal, ...options.availability });
  const quotesDefs = quotesDefinitions({ localPrincipal: options.localPrincipal, ...options.quotes });
  const milestonesDefs = milestonesDefinitions({ localPrincipal: options.localPrincipal, ...options.milestones });
  const disputesDefs = disputesDefinitions({ localPrincipal: options.localPrincipal, ...options.disputes });

  const all: readonly AnyDefinition[] = [
    ...skillsDefs.all,
    ...availabilityDefs.all,
    ...quotesDefs.all,
    ...milestonesDefs.all,
    ...disputesDefs.all,
  ];

  return {
    skills: skillsDefs,
    availability: availabilityDefs,
    quotes: quotesDefs,
    milestones: milestonesDefs,
    disputes: disputesDefs,
    all,
  };
}
