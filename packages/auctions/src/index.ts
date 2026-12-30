// @classrup/auctions (Feature F04): all 6 modules (53 commands & queries) — setup/reserve, bidding, close, anti-shill, soft-close sniping, and fraud review.
import type { AnyDefinition } from '@classrup/kernel';
import { reserveDefinitions } from './auction_lifecycle/reserve/index.ts';
import { bidsDefinitions } from './auction_lifecycle/bids/index.ts';
import { closeDefinitions } from './auction_lifecycle/close/index.ts';
import { antiDefinitions } from './auction_integrity/anti/index.ts';
import { snipingDefinitions } from './auction_integrity/sniping/index.ts';
import { fraudDefinitions } from './auction_integrity/fraud/index.ts';

export * as reserve from './auction_lifecycle/reserve/index.ts';
export * as bids from './auction_lifecycle/bids/index.ts';
export * as close from './auction_lifecycle/close/index.ts';
export * as anti from './auction_integrity/anti/index.ts';
export * as sniping from './auction_integrity/sniping/index.ts';
export * as fraud from './auction_integrity/fraud/index.ts';

/** All F04 command, query, and subscriber definitions across all 6 modules (53 commands & queries). */
export const auctionsDefinitions: readonly AnyDefinition[] = [
  ...reserveDefinitions,
  ...bidsDefinitions,
  ...closeDefinitions,
  ...antiDefinitions,
  ...snipingDefinitions,
  ...fraudDefinitions,
];
