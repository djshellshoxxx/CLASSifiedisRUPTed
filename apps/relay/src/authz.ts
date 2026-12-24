// CTR-CAP-001 CAP-8 policy of this relay for statements arriving from allowlisted peers.
//
// A relay holds no accounts of the authors it mirrors, so authorship is what the signature proves: the statement
// must be signed by the author's own did:key (no key-owner lookup is wired, so delegated device keys quarantine).
// Relay-role statements are additionally held to the delivering peer's pinned key by the inbox. Statement types
// whose role needs evidence this relay does not hold (authority lists, curators, subscriptions) quarantine.
import { createStatementAuthzPort, entryFor, type StatementAuthzPort } from '@classrup/federation';

const SELF_EVIDENT: ReadonlySet<string> = new Set([
  'principal',
  'relay',
  'relay_identity',
  'named_relay',
  'principal_or_named_relay',
  'principal_or_relay',
]);

export function createRelayAuthz(): StatementAuthzPort {
  return createStatementAuthzPort({
    // CAP-9: there is no global role; any signer is an ordinary member for its own statements.
    roleResolverPort: { roleFor: () => 'member' },
    statementRoleResolverPort: {
      roleFor: async (type) => {
        const entry = entryFor(type, { followAlias: true });
        return entry && SELF_EVIDENT.has(entry.roleResolution) ? 'member' : null;
      },
    },
    // Blocked dids never reach this gate. Key revocation statements are not applied yet (see README).
    keyStatusPort: { keyStatus: () => 'active' },
  });
}
