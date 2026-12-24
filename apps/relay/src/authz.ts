// CTR-CAP-001 CAP-8 policy of this relay for statements arriving from allowlisted peers.
//
// A relay holds no accounts of the authors it mirrors, so authorship is what the signature proves: the statement
// must be signed by the author's own did:key (no key-owner lookup is wired, so delegated device keys quarantine).
// The registry's owner and key-class rules (`roleFor`) then bind what that signer may claim: owner fields in the
// payload must name the author, and relay-role variants need the delivering peer's pinned key. Types whose key class
// is always `relay` are pinned by the inbox itself. Statement types whose role needs evidence this relay does not
// hold (authority lists, curators, subscriptions) quarantine. Roles and key status are read from the relay database;
// suspension (CAP-5) is the inbox's own port.
import {
  createStatementAuthzPort,
  entryFor,
  roleFor,
  type DedupVerifiedEnvelope,
  type RelayPeer,
  type StatementAuthzPort,
} from '@classrup/federation';
import type { RelayDirectory } from './store.ts';

const SELF_EVIDENT: ReadonlySet<string> = new Set([
  'principal',
  'relay',
  'relay_identity',
  'named_relay',
  'principal_or_named_relay',
  'principal_or_relay',
]);

/** What the inbox hands the gate as its untrusted context; see `authzOptions` in server.ts. */
export interface RelayAuthzContext {
  readonly envelope: DedupVerifiedEnvelope;
  /** Pinned statement keys of the peer that delivered the statement. */
  readonly statementKeys: readonly string[];
}

export function createRelayAuthz(
  directory: Pick<RelayDirectory, 'roleOf' | 'isKeyRevoked'>,
  clock: { now(): number },
  peers: readonly Pick<RelayPeer, 'relayId' | 'statementKeys'>[],
): StatementAuthzPort {
  const pinnedByRelay = new Map<string, string[]>();
  for (const peer of peers) {
    pinnedByRelay.set(peer.relayId, [...(pinnedByRelay.get(peer.relayId) ?? []), ...peer.statementKeys]);
  }
  const relayKeys: ReadonlySet<string> = new Set([...pinnedByRelay.values()].flat());

  /** False when the signer may not make this claim. A missing context refuses. */
  const mayClaim = (context: unknown): boolean => {
    const { envelope, statementKeys } = (context ?? {}) as Partial<RelayAuthzContext>;
    if (!envelope || !statementKeys) return false;
    const entry = entryFor(envelope.type, { followAlias: true });
    if (!entry) return false;
    // Pinned to the delivering relay by the inbox; some of them would also need a relay key history.
    if (entry.keyClass === 'relay') return true;
    const role = roleFor(
      envelope.type,
      { envelope: envelope as Parameters<typeof roleFor>[1]['envelope'] },
      {
        pinnedRelayKey: pinnedByRelay,
        // A did:key is its own only active key; a pinned relay key is never a principal.
        portableDoc: (did: string) => (relayKeys.has(did) ? undefined : { did, activeKeys: [did] }),
      },
    );
    // An attestation's original issuer may be a relay. Nothing in the revocation says so: the pinned key does.
    if (!role.ok) return entry.type === 'classrup.identity.attestation_revocation/v1' && statementKeys.includes(envelope.author);
    return role.value.keyClass !== 'relay' || statementKeys.includes(role.value.signerKey);
  };

  return {
    authorize: async (statement, context) => {
      const verdict = await createStatementAuthzPort({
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
      }).authorize(statement, context);
      if (verdict.outcome !== 'Accept' || mayClaim(context)) return verdict;
      return { outcome: 'Quarantine', statusReason: 'signer_role_invalid' };
    },
  };
}
