// F04.S01.M02 Bidding - public API barrel.
import { BIDS_MODULE_ID, bidErrors } from './constants.ts';
import { bidsCommands, bidsQueries, bidsSubscribers } from './commands.ts';
import { bidOutbidEvent, bidPlacedEvent, bidRetractedEvent } from './schema.ts';

export * from './constants.ts';
export * from './schema.ts';
export * from './ports.ts';
export * from './proxy.ts';
export {
  applyRetractionCommand,
  bidsCommands,
  bidsDefinitions,
  bidsQueries,
  bidsSubscribers,
  freezeBidActivityCommand,
  listBidsForAuctionQuery,
  listMyBidsQuery,
  onAuctionCancelledBidsSubscriber,
  onAuctionClosedBidsSubscriber,
  onAuctionExtendedBidsSubscriber,
  onAuctionFrozenBidsSubscriber,
  onAuctionOpenedBidsSubscriber,
  onAuctionWonBidsSubscriber,
  onDeletionCompletedBidsSubscriber,
  onResultVoidedBidsSubscriber,
  placeBidCommand,
  receiveBidCommand,
  retractBidCommand,
  submitBidCommand,
  verifyLedgerQuery,
} from './commands.ts';

export const bidsModuleDef = {
  id: BIDS_MODULE_ID,
  commands: bidsCommands,
  queries: bidsQueries,
  consumers: bidsSubscribers,
  events: [bidPlacedEvent, bidOutbidEvent, bidRetractedEvent],
  errors: bidErrors,
} as const;
