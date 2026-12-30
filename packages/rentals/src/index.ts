// @classrup/rentals (Feature F05): Rental availability, noncustodial deposits (ADR-0012),
// handoff, return, and damage claims — 53/53 operations.
import { appError, err, type AnyDefinition, type ReadScope } from '@classrup/kernel';
import type { ContextTermsPort, DealContextRef, DealObligation, DealParty } from '@classrup/commerce';
import {
  availabilityDefinitions,
  createAvailabilityContextTermsPort,
  type AvailabilityModuleOptions,
} from './rental_catalog/availability/index.ts';
import {
  createDepositsContextTermsPort,
  depositsDefinitions,
  type DepositsModuleOptions,
} from './rental_catalog/deposits/index.ts';
import {
  handoffDefinitions,
  type HandoffModuleOptions,
} from './rental_lifecycle/handoff/index.ts';
import {
  createReturnContextTermsPort,
  createReturnWaiverStatusPort,
  returnDefinitions,
  type ReturnModuleOptions,
} from './rental_lifecycle/return/index.ts';
import {
  createDamageContextTermsPort,
  damageDefinitions,
  type DamageModuleOptions,
} from './rental_lifecycle/damage/index.ts';

export * from './rental_catalog/availability/index.ts';
export * from './rental_catalog/deposits/index.ts';
export * from './rental_lifecycle/handoff/index.ts';
export * from './rental_lifecycle/return/index.ts';
export * from './rental_lifecycle/damage/index.ts';
export { rentalsExportSections } from './export.ts';

export interface RentalsOptions {
  readonly availability?: AvailabilityModuleOptions;
  readonly deposits?: DepositsModuleOptions;
  readonly handoff?: HandoffModuleOptions;
  readonly returns?: ReturnModuleOptions;
  readonly damage?: DamageModuleOptions;
}

/** Combined F09.S01.M01 ContextTermsPort for all 6 F05 rental Deal context types. */
export function createRentalsContextTermsPort(): ContextTermsPort {
  const avail = createAvailabilityContextTermsPort();
  const dep = createDepositsContextTermsPort();
  const ret = createReturnContextTermsPort();
  const dmg = createDamageContextTermsPort();

  const portFor = (type: string): ContextTermsPort | undefined => {
    if (type === 'rental_reservation' || type === 'rental_cancellation_fee') return avail;
    if (type === 'rental_deposit' || type === 'rental_deposit_release') return dep;
    if (type === 'rental_late_fee') return ret;
    if (type === 'rental_damage') return dmg;
    return undefined;
  };

  return {
    registeredTypes: () => [
      'rental_reservation',
      'rental_cancellation_fee',
      'rental_deposit',
      'rental_deposit_release',
      'rental_late_fee',
      'rental_damage',
    ],
    openerRole: () => 'payee',
    ownerRole: () => 'payee',
    resolveContext(contextRef: DealContextRef, contextCid: string, tx?: ReadScope) {
      const p = portFor(contextRef.type);
      return p ? p.resolveContext(contextRef, contextCid, tx) : err(appError('VALIDATION_FAILED'));
    },
    verify(
      contextRef: DealContextRef,
      contextCid: string,
      parties: readonly DealParty[],
      obligations: readonly DealObligation[],
      tx?: ReadScope,
    ) {
      const p = portFor(contextRef.type);
      return p ? p.verify(contextRef, contextCid, parties, obligations, tx) : err(appError('VALIDATION_FAILED'));
    },
  };
}

/** Combined F05 Rentals definitions (all 5 modules, 53/53 commands & queries, plus lifecycle subscribers). */
export function rentalsDefinitions(options: RentalsOptions = {}) {
  const waiverStatusPort = options.deposits?.waiverStatusPort ?? createReturnWaiverStatusPort();
  const availability = availabilityDefinitions(options.availability);
  const deposits = depositsDefinitions({ ...options.deposits, waiverStatusPort });
  const handoff = handoffDefinitions(options.handoff);
  const returns = returnDefinitions(options.returns);
  const damage = damageDefinitions(options.damage);

  const commands = [
    ...availability.commands,
    ...deposits.commands,
    ...handoff.commands,
    ...returns.commands,
    ...damage.commands,
  ] as const;

  const queries = [
    ...availability.queries,
    ...deposits.queries,
    ...handoff.queries,
    ...returns.queries,
    ...damage.queries,
  ] as const;

  const subscribers = [
    ...availability.subscribers,
    ...deposits.subscribers,
    ...handoff.subscribers,
    ...returns.subscribers,
    ...damage.subscribers,
  ] as const;

  const all: readonly AnyDefinition[] = [
    ...availability.all,
    ...deposits.all,
    ...handoff.all,
    ...returns.all,
    ...damage.all,
  ];

  return {
    availability,
    deposits,
    handoff,
    returns,
    damage,
    commands,
    queries,
    subscribers,
    all,
    contextTermsPort: createRentalsContextTermsPort(),
  };
}
