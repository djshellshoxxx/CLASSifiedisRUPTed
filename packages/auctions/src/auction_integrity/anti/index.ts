// F04.S02.M01 Anti-shill controls - public API barrel.
import { ANTI_MODULE_ID, shillErrors } from './constants.ts';
import { antiCommands, antiQueries, antiSubscribers } from './commands.ts';
import { shillSuspectedEvent } from './schema.ts';

export * from './constants.ts';
export * from './schema.ts';
export * from './ports.ts';
export * from './scoring.ts';
export {
  allowPairCommand,
  antiCommands,
  antiDefinitions,
  antiQueries,
  antiSubscribers,
  evaluateShillEligibility,
  getPolicyQuery,
  isModeratorConflicted,
  listForReviewQuery,
  onAttestationAddedAntiSubscriber,
  onAttestationRevokedAntiSubscriber,
  onAuctionClosedAntiSubscriber,
  onAuctionScheduledAntiSubscriber,
  onAuctionWonAntiSubscriber,
  onBidOutbidAntiSubscriber,
  onBidPlacedAntiSubscriber,
  onBidRetractedAntiSubscriber,
  onDeletionCompletedAntiSubscriber,
  onPortableDocPublishedAntiSubscriber,
  onReviewClosedAntiSubscriber,
  onReviewOpenedAntiSubscriber,
  shillCheckCommand,
  shillScoreCommand,
} from './commands.ts';

export const antiModuleDef = {
  id: ANTI_MODULE_ID,
  commands: antiCommands,
  queries: antiQueries,
  consumers: antiSubscribers,
  events: [shillSuspectedEvent],
  errors: shillErrors,
} as const;
