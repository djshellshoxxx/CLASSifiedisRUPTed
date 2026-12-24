// CTR-CAP-001 CAP-8 policy of this relay for statements arriving from allowlisted peers.
//
// A relay holds no accounts of the authors it mirrors, so authorship is what the signature proves: the statement
// must be signed by the author's own did:key (no key-owner lookup is wired, so delegated device keys quarantine).
// Relay-role statements are additionally held to the delivering peer's pinned key by the inbox. Statement types
// whose role needs evidence this relay does not hold (authority lists, curators, subscriptions) quarantine.
// Roles and key status are read from the relay database; suspension (CAP-5) is the inbox's own port.
import { createStatementAuthzPort, entryFor, type StatementAuthzPort } from '@classrup/federation';
import type { RelayDirectory } from './store.ts';

const SELF_EVIDENT: ReadonlySet<string> = new Set([
  'principal',
  'relay',
  'relay_identity',
  'named_relay',
  'principal_or_named_relay',
  'principal_or_relay',
]);

export function createRelayAuthz(
  directory: Pick<RelayDirectory, 'roleOf' | 'isKeyRevoked'>,
  clock: { now(): number },
): StatementAuthzPort {
  return {
    authorize: (statement, context) =>
      createStatementAuthzPort({
        // CAP-9: there is no global role; a signer without a role on this relay is an ordinary member.
        roleResolverPort: {
          roleFor: async (did, tenantScope) => (await directory.roleOf(did, tenantScope)) ?? 'member',
        },
        statementRoleResolverPort: {
          roleFor: async (type) => {
            const entry = entryFor(type, { followAlias: true });
            return entry && SELF_EVIDENT.has(entry.roleResolution) ? 'member' : null;
          },
        },
        // A revocation binds only the statements of whoever it was accepted for.
        keyStatusPort: {
          keyStatus: async (keyId) =>
            (await directory.isKeyRevoked(statement.issuerDid, keyId, statement.id ?? '', clock.now()))
              ? 'revoked'
              : 'active',
        },
      }).authorize(statement, context),
  };
}
