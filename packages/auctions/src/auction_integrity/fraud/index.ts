// F04.S02.M03 Auction fraud review - public API barrel.
import { FRAUD_MODULE_ID, fraudErrors } from './constants.ts';
import { fraudCommands, fraudQueries, fraudSubscribers } from './commands.ts';
import { resultVoidedEvent, reviewClosedEvent, reviewOpenedEvent } from './schema.ts';

export * from './constants.ts';
export * from './schema.ts';
export * from './ports.ts';
export * from './rules.ts';
export {
  assignReviewCommand,
  cancelAuctionReviewCommand,
  confirmVoidCommand,
  dismissReviewCommand,
  fraudCommands,
  fraudDefinitions,
  fraudQueries,
  fraudSubscribers,
  getReviewQuery,
  listReviewsQuery,
  onAppealDecidedFraudSubscriber,
  onAuctionClosedFraudSubscriber,
  onDeletionCompletedFraudSubscriber,
  onListingEditedFraudSubscriber,
  onNonPaymentFraudSubscriber,
  onReportReceivedFraudSubscriber,
  onShillSuspectedFraudSubscriber,
  openReviewCommand,
  proposeVoidCommand,
  receiveVoidCommand,
  rescindVoidCommand,
} from './commands.ts';

export const fraudModuleDef = {
  id: FRAUD_MODULE_ID,
  commands: fraudCommands,
  queries: fraudQueries,
  consumers: fraudSubscribers,
  events: [reviewOpenedEvent, resultVoidedEvent, reviewClosedEvent],
  errors: fraudErrors,
} as const;
