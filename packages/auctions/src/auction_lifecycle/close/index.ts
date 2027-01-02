// F04.S01.M03 Auction close - public API barrel.
import { CLOSE_MODULE_ID, resultErrors } from './constants.ts';
import { closeCommands, closeQueries, closeSubscribers } from './commands.ts';
import {
  auctionClosedEvent,
  auctionUnsoldEvent,
  auctionWonEvent,
  resultNonPaymentEvent,
  resultSecondChanceOfferedEvent,
} from './schema.ts';

export * from './constants.ts';
export * from './schema.ts';
export * from './ports.ts';
export * from './rules.ts';
export {
  closeCommands,
  closeDefinitions,
  closeQueries,
  closeSubscribers,
  determineResultCommand,
  findResultByAuction,
  freezeClosesCommand,
  getResultQuery,
  markHostResultVoided,
  nominateSecondChanceCommand,
  offerSecondChanceCommand,
  onAuctionFrozenCloseSubscriber,
  onDealCancelledCloseSubscriber,
  onDealCompletedCloseSubscriber,
  onDealOpenedCloseSubscriber,
  onDeletionCompletedCloseSubscriber,
  onPaymentExpiredCloseSubscriber,
  onResultVoidedCloseSubscriber,
  readoptResultCommand,
  receiveResultCommand,
  receiveStatementCommand,
  recordNonPaymentCommand,
  reportNonPaymentCommand,
  respondSecondChanceCommand,
  verifyResultQuery,
} from './commands.ts';

export const closeModuleDef = {
  id: CLOSE_MODULE_ID,
  commands: closeCommands,
  queries: closeQueries,
  consumers: closeSubscribers,
  events: [
    auctionClosedEvent,
    auctionWonEvent,
    auctionUnsoldEvent,
    resultNonPaymentEvent,
    resultSecondChanceOfferedEvent,
  ],
  errors: resultErrors,
} as const;
