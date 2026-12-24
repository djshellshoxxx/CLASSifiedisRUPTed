// Capability entries for the comms, discovery, notify and relay access-token definitions (CTR-CAP-001:CAP-1, CAP-4 default grants).
// anonymous → public reads only; member → own-resource and participant operations; operator → relay configuration.
// Handlers still re-check the resource relationship inside the transaction (CAP-2).
import type { CapabilityDefinitionEntry } from './policy.ts';

type Surface = CapabilityDefinitionEntry['surface'];
type Extra = Pick<CapabilityDefinitionEntry, 'allowedRoles' | 'allowWhenSuspended'>;

const entry = (name: string, module: string, surface: Surface, minRole: CapabilityDefinitionEntry['minRole'], auditCategory: CapabilityDefinitionEntry['auditCategory'], extra: Extra = {}): CapabilityDefinitionEntry =>
  Object.freeze({ name, module, surface, minRole, auditCategory, ...extra });
const read = (name: string, module: string, extra: Extra = {}) => entry(name, module, 'vault', 'member', 'audit_denied_read', extra);
const write = (name: string, module: string, surface: Surface = 'vault') => entry(name, module, surface, 'member', 'audit_required_write');
const publicRead = (name: string, module: string) => entry(name, module, 'vault', 'anonymous', 'audit_denied_read');
const relayConfig = (name: string, module: string) =>
  entry(name, module, 'relay', 'operator', 'audit_privileged', { allowedRoles: ['operator', 'relay_operator', 'admin'] });
const own = { allowWhenSuspended: true } as const;

export const DOMAIN_CAPABILITY_ENTRIES: readonly CapabilityDefinitionEntry[] = Object.freeze([
  write('comms.curator_list.update', 'F08.S03.M01'),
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
  publicRead('discovery.ranking_config.read_public', 'F06.S03.M01'),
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
]);
