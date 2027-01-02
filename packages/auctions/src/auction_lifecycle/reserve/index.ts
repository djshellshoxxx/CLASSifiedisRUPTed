// F04.S01.M01 Auction setup and reserve - public API barrel.
import { RESERVE_MODULE_ID, reserveErrors } from './constants.ts';
import { reserveCommands, reserveQueries, reserveSubscribers } from './commands.ts';
import {
  auctionCancelledEvent,
  auctionFrozenEvent,
  auctionOpenedEvent,
  auctionScheduledEvent,
} from './schema.ts';

export * from './constants.ts';
export * from './schema.ts';
export * from './ports.ts';
export * from './rules.ts';
export {
  acceptHostingCommand,
  adjustAuctionEnd,
  adjustEndCommand,
  applyCancelCommand,
  applyCancelInternal,
  cancelAuctionCommand,
  createAuctionCommand,
  editLockQuery,
  freezeAuction,
  freezeAuctionCommand,
  getPublicAuctionQuery,
  listMineAuctionsQuery,
  markAuctionClosed,
  markClosedCommand,
  onAuctionClosedReserveSubscriber,
  onBidPlacedReserveSubscriber,
  onDeletionCompletedReserveSubscriber,
  onListingExpiredSubscriber,
  onListingUnpublishedSubscriber,
  openAuctionCommand,
  receiveAuctionCommand,
  reserveCommands,
  reserveDefinitions,
  reserveQueries,
  reserveSubscribers,
  scheduleAuctionCommand,
  updateAuctionBidProjection,
} from './commands.ts';

export const reserveModuleDef = {
  id: RESERVE_MODULE_ID,
  commands: reserveCommands,
  queries: reserveQueries,
  consumers: reserveSubscribers,
  events: [auctionScheduledEvent, auctionOpenedEvent, auctionCancelledEvent, auctionFrozenEvent],
  errors: reserveErrors,
} as const;
