// Capability entries for the domain module definitions (CTR-CAP-001:CAP-1, CAP-4 default grants).
// anonymous → public reads only; member → own-resource and participant operations; operator → relay configuration.
// Grants follow each module's authorization_capabilities.md; where no spec names a role the entry is the most
// restrictive one its caller can pass. Handlers still re-check the resource relationship inside the transaction (CAP-2).
import type { CapabilityDefinitionEntry, Role } from './types.ts';
import { WAVE4_DOMAIN_CAPABILITY_ENTRIES } from './domain-capabilities-wave4.ts';

type Surface = CapabilityDefinitionEntry['surface'];
type Extra = Pick<CapabilityDefinitionEntry, 'allowedRoles' | 'allowWhenSuspended' | 'allowVaultOwnerRead'>;

const entry = (name: string, module: string, surface: Surface, minRole: CapabilityDefinitionEntry['minRole'], auditCategory: CapabilityDefinitionEntry['auditCategory'], extra: Extra = {}): CapabilityDefinitionEntry =>
  Object.freeze({ name, module, surface, minRole, auditCategory, ...extra });
const read = (name: string, module: string, extra: Extra = {}) => entry(name, module, 'vault', 'member', 'audit_denied_read', extra);
const write = (name: string, module: string, surface: Surface = 'vault') => entry(name, module, surface, 'member', 'audit_required_write');
const publicRead = (name: string, module: string) => entry(name, module, 'vault', 'anonymous', 'audit_denied_read');
const relayConfig = (name: string, module: string) =>
  entry(name, module, 'relay', 'operator', 'audit_privileged', { allowedRoles: ['operator', 'relay_operator', 'admin'] });
const own = { allowWhenSuspended: true } as const;
/** No role passes: the system actor only (vault schedulers, in-transaction steps, relay maintenance). */
const system = (name: string, module: string, surface: Surface = 'vault') =>
  entry(name, module, surface, 'admin', 'audit_required_write', { allowedRoles: [] });
/** Exactly the listed roles on a relay. */
const relayRole = (name: string, module: string, roles: readonly Role[], auditCategory: CapabilityDefinitionEntry['auditCategory'] = 'audit_privileged') =>
  entry(name, module, 'relay', roles[0]!, auditCategory, { allowedRoles: roles });
/** The local principal of an unlocked vault (the only case `allowVaultOwnerRead` admits, reads and writes alike), or a listed relay role. */
const vaultOwnerOr = (name: string, module: string, roles: readonly Role[], auditCategory: CapabilityDefinitionEntry['auditCategory']) =>
  entry(name, module, 'shared', roles[0] ?? 'admin', auditCategory, { allowedRoles: roles, allowVaultOwnerRead: true });

export const DOMAIN_CAPABILITY_ENTRIES: readonly CapabilityDefinitionEntry[] = Object.freeze([
  entry('comms.curator_list.update', 'F08.S03.M01', 'vault', 'operator', 'audit_privileged', { allowedRoles: ['operator', 'relay_operator', 'admin'] }),
  publicRead('comms.curator_list.read_public', 'F08.S03.M01'),
  write('comms.safe_spot.author', 'F08.S03.M01'),
  write('comms.safe_spot.publish', 'F08.S03.M01'),
  write('comms.safe_spot.retire', 'F08.S03.M01'),
  write('comms.safe_spot.report', 'F08.S03.M01'),
  write('comms.safe_spot.manage_trust', 'F08.S03.M01'),
  publicRead('comms.safe_spot.read_public', 'F08.S03.M01'),
  // The module spec gives the checklist query and the suggestion command this one (read) capability.
  read('comms.safe_spot.suggest', 'F08.S03.M01'),
  write('comms.consent.sign', 'F08.S02.M02'),
  write('comms.consent.revoke', 'F08.S02.M02'),
  write('comms.consent.accept', 'F08.S02.M02'),
  read('comms.consent.verify', 'F08.S02.M02'),
  read('comms.consent.read', 'F08.S02.M02', own),
  write('discovery.location_setting.write_own', 'F06.S02.M02'),
  read('discovery.location_setting.read_own', 'F06.S02.M02', own),
  // 'shared': the vault query and the relay get_active both serve this public read (PS-051-05.R02).
  entry('discovery.ranking_config.read_public', 'F06.S03.M01', 'shared', 'anonymous', 'audit_denied_read'),
  relayConfig('discovery.ranking_config.publish', 'F06.S03.M01'),
  relayConfig('discovery.ranking_config.rollback', 'F06.S03.M01'),
  write('discovery.listing.retain', 'F06.S01.M01'),
  read('discovery.listing.search', 'F06.S01.M02'),
  write('notify.notification.create', 'F13.S01.M03'),
  write('notify.notification.mark_read', 'F13.S01.M03'),
  read('notify.notification.read_own', 'F13.S01.M03', own),
  write('notify.preference.set', 'F13.S02.M04'),
  write('notify.preference.mirror', 'F13.S02.M04', 'relay'),
  read('notify.preference.read_own', 'F13.S02.M04', own),
  entry('notify.preference.resolve', 'F13.S02.M04', 'relay', 'member', 'audit_denied_read'),
  write('notify.channel.opt_in', 'F13.S02.M03'),
  write('notify.channel.opt_out', 'F13.S02.M03'),
  write('notify.channel.register', 'F13.S02.M03', 'relay'),
  entry('notify.channel.unsubscribe', 'F13.S02.M03', 'relay', 'anonymous', 'audit_required_write'),
  read('notify.channel.read_own', 'F13.S02.M03', own),
  write('notify.channel.share_identifiers', 'F13.S02.M03'),
  write('notify.channel.set_identifiers', 'F13.S02.M03', 'relay'),
  // Kernel relay access (CAP-10): the caller has no session yet; possession of the key or token is the proof.
  entry('platform.access_token.challenge', 'F15.S02.M02', 'relay', 'anonymous', 'audit_required_write'),
  entry('platform.access_token.login', 'F15.S02.M02', 'relay', 'anonymous', 'audit_required_write'),
  entry('platform.access_token.revoke', 'F15.S02.M02', 'relay', 'anonymous', 'audit_required_write'),
  // Listings. 'bazaar.listing.publish' is the owner publication action the F01.S01.M03 spec calls bazaar.publication.publish.
  write('bazaar.listing.create', 'F01.S01.M01'),
  read('bazaar.listing.read', 'F01.S01.M01'),
  write('bazaar.listing.edit', 'F01.S01.M02'),
  read('bazaar.listing_revision.read', 'F01.S01.M02'),
  write('bazaar.listing.publish', 'F01.S01.M03'),
  write('bazaar.listing.close', 'F01.S01.M04'),
  write('bazaar.listing.archive', 'F01.S01.M04'),
  write('bazaar.listing.restore', 'F01.S01.M04'),
  read('bazaar.archive_record.read', 'F01.S01.M04'),
  system('bazaar.listing.expire', 'F01.S01.M04'),
  // The F01.S03.M01 spec grants holds to the system only.
  system('bazaar.inventory.reserve', 'F01.S03.M01'),
  // Offers and negotiation. Peer statements are ingested by the local vault, which verifies the signer; no spec names a role for the sweeps.
  write('bazaar.offer.make', 'F01.S04.M01'),
  write('bazaar.offer.withdraw', 'F01.S04.M01'),
  write('bazaar.offer.receive', 'F01.S04.M01'),
  write('bazaar.offer.accept', 'F01.S04.M01'),
  write('bazaar.offer.reject', 'F01.S04.M01'),
  write('bazaar.offer.resolve_conflict', 'F01.S04.M01'),
  read('bazaar.offer.read_as_seller', 'F01.S04.M01'),
  read('bazaar.offer.read_own', 'F01.S04.M01'),
  system('bazaar.offer.sweep', 'F01.S04.M01'),
  write('bazaar.negotiation.counter', 'F01.S04.M02'),
  write('bazaar.negotiation.decide', 'F01.S04.M02'),
  write('bazaar.negotiation.withdraw', 'F01.S04.M02'),
  write('bazaar.negotiation.receive', 'F01.S04.M02'),
  read('bazaar.negotiation.read', 'F01.S04.M02'),
  system('bazaar.negotiation.sweep', 'F01.S04.M02'),
  // PWA local-runtime and mutiny operations: no spec names a role; local vault only.
  write('mutiny.want.retain', 'F02.S02.M04'),
  read('mutiny.want.read', 'F02.S02.M04'),
  write('mutiny.coordination.ingest', 'F02.S03.M01'),
  read('mutiny.coordination.read', 'F02.S03.M01'),
  write('market.pwa.prepare', 'F09.S03.M01'),
  system('market.pwa.sweep', 'F09.S01.M01'),
  read('market.pwa.read', 'F01.S04.M01'),
  // Auctions soft close.
  system('auctions.extension.apply', 'F04.S02.M02', 'relay'),
  write('auctions.extension.receive', 'F04.S02.M02'),
  entry('auctions.extension.read_public', 'F04.S02.M02', 'shared', 'anonymous', 'audit_denied_read'),
  // Payments, settlement and valuation: the local principal; handlers check the Deal or case role.
  write('commerce.deal.open', 'F09.S01.M01'),
  write('commerce.deal.cancel', 'F09.S01.M01'),
  write('commerce.payment.claim', 'F09.S01.M01'),
  write('commerce.payment.acknowledge', 'F09.S01.M01'),
  write('commerce.payment.dispute', 'F09.S01.M01'),
  write('commerce.statement.ingest', 'F09.S01.M01'),
  read('commerce.deal.read', 'F09.S01.M01'),
  read('commerce.deal.export', 'F09.S01.M01'),
  write('commerce.crypto_request.create', 'F09.S01.M03'),
  write('commerce.crypto_request.cancel', 'F09.S01.M03'),
  write('commerce.crypto_observation.refresh', 'F09.S01.M03'),
  read('commerce.crypto_request.read', 'F09.S01.M03'),
  write('commerce.receipt.issue', 'F09.S02.M01'),
  write('commerce.receipt.ingest', 'F09.S02.M01'),
  read('commerce.receipt.read', 'F09.S02.M01'),
  write('commerce.dispute.open', 'F09.S02.M02'),
  write('commerce.dispute.add_evidence', 'F09.S02.M02'),
  write('commerce.dispute.respond', 'F09.S02.M02'),
  write('commerce.dispute.select_mediator', 'F09.S02.M02'),
  write('commerce.dispute.accept_mediator', 'F09.S02.M02'),
  write('commerce.dispute.propose_outcome', 'F09.S02.M02'),
  write('commerce.dispute.accept_outcome', 'F09.S02.M02'),
  write('commerce.dispute.withdraw', 'F09.S02.M02'),
  write('commerce.dispute.ingest', 'F09.S02.M02'),
  read('commerce.dispute.read', 'F09.S02.M02'),
  write('commerce.currency.register', 'F09.S03.M01'),
  write('commerce.currency.set_status', 'F09.S03.M01'),
  read('commerce.currency.read', 'F09.S03.M01'),
  write('commerce.fx_quote.request', 'F09.S03.M02'),
  write('commerce.fx_quote.issue_manual', 'F09.S03.M02'),
  write('commerce.fx_quote.revoke', 'F09.S03.M02'),
  write('commerce.fx_quote.ingest', 'F09.S03.M02'),
  read('commerce.fx_quote.read', 'F09.S03.M02'),
  // Spec grant: a registered relay device key (any member) or the operator.
  write('commerce.fx_quote.relay_issue', 'F09.S03.M02', 'relay'),
  // Governance policy packs.
  write('governance.category.author', 'F18.S01.M03'),
  write('governance.category.release', 'F18.S01.M03'),
  write('governance.category.apply', 'F18.S01.M03'),
  read('governance.category.read', 'F18.S01.M03'),
  write('governance.jurisdiction_profile.author', 'F18.S01.M01'),
  write('governance.jurisdiction_profile.release', 'F18.S01.M01'),
  write('governance.jurisdiction_profile.apply', 'F18.S01.M01'),
  write('governance.jurisdiction_profile.select', 'F18.S01.M01'),
  // Relay callers are in-process only, so no relay role is granted.
  vaultOwnerOr('governance.jurisdiction_profile.read', 'F18.S01.M01', [], 'audit_denied_read'),
  entry('governance.jurisdiction_profile.relay_read', 'F18.S01.M01', 'relay', 'anonymous', 'audit_denied_read'),
  relayRole('governance.jurisdiction_profile.relay_publish', 'F18.S01.M01', ['relay_operator']),
  write('governance.prohibited_rule.author', 'F18.S01.M02'),
  write('governance.prohibited_rule.release', 'F18.S01.M02'),
  write('governance.prohibited_rule.apply', 'F18.S01.M02'),
  // The relay's index intake is in-process (system actor), so no relay role is granted.
  vaultOwnerOr('governance.prohibited_rule.evaluate', 'F18.S01.M02', [], 'audit_denied_read'),
  read('governance.prohibited_rule.read', 'F18.S01.M02'),
  // Moderation and antifraud.
  vaultOwnerOr('moderation.spam.evaluate', 'F12.S02.M02', ['operator'], 'audit_denied_read'),
  vaultOwnerOr('moderation.risk.assess', 'F12.S03.M01', ['moderator'], 'audit_denied_read'),
  vaultOwnerOr('moderation.riskassessment.recompute', 'F12.S03.M01', ['moderator', 'operator'], 'audit_privileged'),
  vaultOwnerOr('moderation.riskassessment.read', 'F12.S03.M01', ['moderator'], 'audit_denied_read'),
  entry('moderation.riskassessment.read_own', 'F12.S03.M01', 'shared', 'member', 'audit_denied_read', own),
  vaultOwnerOr('moderation.signal.record_manual', 'F12.S03.M02', ['moderator'], 'audit_privileged'),
  vaultOwnerOr('moderation.signal.read_as_reviewer', 'F12.S03.M02', ['moderator'], 'audit_denied_read'),
  vaultOwnerOr('moderation.signal.read_summary', 'F12.S03.M02', ['moderator', 'operator'], 'audit_denied_read'),
  entry('moderation.signal.read_categories', 'F12.S03.M02', 'shared', 'member', 'audit_denied_read', own),
  vaultOwnerOr('moderation.ratepolicy.set', 'F12.S03.M03', ['operator'], 'audit_privileged'),
  vaultOwnerOr('moderation.ratepolicy.read', 'F12.S03.M03', ['operator'], 'audit_denied_read'),
  relayRole('moderation.ratebucket.reset', 'F12.S03.M03', ['operator']),
  entry('moderation.ratebucket.read_own', 'F12.S03.M03', 'shared', 'anonymous', 'audit_denied_read'),
  relayRole('moderation.accountlimit.check', 'F12.S03.M04', ['operator'], 'audit_denied_read'),
  relayRole('moderation.accountlimit.override', 'F12.S03.M04', ['moderator', 'operator']),
  relayRole('moderation.accountlimit.clear_override', 'F12.S03.M04', ['moderator', 'operator']),
  entry('moderation.accountlimit.read_own', 'F12.S03.M04', 'shared', 'member', 'audit_denied_read', own),
  // Platform configuration.
  entry('platform.feature.read_registry', 'F15.S04.M01', 'shared', 'anonymous', 'audit_denied_read'),
  entry('platform.flag.read_effective', 'F15.S04.M02', 'shared', 'anonymous', 'audit_denied_read'),
  vaultOwnerOr('platform.flag.read_settings', 'F15.S04.M02', ['operator', 'admin'], 'audit_denied_read'),
  write('platform.flag.set', 'F15.S04.M02'),
  relayRole('platform.flag.set_relay', 'F15.S04.M02', ['operator', 'admin']),
  // apps/relay maintenance (apps/relay/src/signals.ts); no spec names these.
  system('relay.signals.sweep', 'F12.S03.M02', 'relay'),
  system('relay.moderation.apply', 'F12.S02.M01', 'relay'),
  system('relay.channel_identifier.purge', 'F13.S02.M03', 'relay'),
  ...WAVE4_DOMAIN_CAPABILITY_ENTRIES,
]);
