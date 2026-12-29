// F04.S02.M01 Anti-shill controls: F07 identity linkage ports and host policy ports (PS-036).

export const ANTI_PORTS = {
  identityLinkage: 'auctions.anti.identity_linkage',
  hostRegistration: 'auctions.anti.host_registration',
  policyConfig: 'auctions.anti.policy_config',
  alerts: 'auctions.anti.alerts',
  metrics: 'auctions.anti.metrics',
} as const;

export interface PortableDocKeySet {
  readonly did: string;
  readonly activeKeys: readonly string[];
  readonly revokedKeys: readonly string[];
  readonly removedKeys: readonly string[];
  readonly cachedAt?: string;
}

export interface DualSignedSameOwnerLink {
  readonly attestationId: string;
  readonly didA: string;
  readonly didB: string;
  readonly dualSigned: boolean;
  readonly revokedAt?: string;
}

/**
 * Narrow in-process read surface matching F07.S02.M01 (`key_set`, `find_by_key`, `key_status`),
 * F07.S03.M02 (`list_linkage` for `same_owner`), and F07.S01.M02 (`linked_keys`).
 * Never reads rotation chains (Future in F07) or IP/fingerprint data.
 */
export interface IdentityLinkagePort {
  keySet(did: string): PortableDocKeySet | undefined;
  findByKey(keyId: string): readonly string[];
  keyStatus(did: string, keyId: string, atIso: string): 'active' | 'revoked' | 'unknown';
  listSameOwnerLinkage(did: string): readonly DualSignedSameOwnerLink[];
  sessionLinkedKeys(did: string): readonly { readonly peerDid: string; readonly sessionRef: string }[];
  /** Timestamp of the F07 linkage cache snapshot on this host, used to enforce the 24h freshness rule. */
  cacheUpdatedAt?(): string | undefined;
}

export interface HostRegistrationLinkPort {
  coRegisteredWith(didA: string, didB: string): { readonly linked: boolean; readonly ref?: string };
}

export interface HostPolicyConfigPort {
  getPolicy(hostRelayId: string): {
    readonly controls?: readonly string[];
    readonly limits?: readonly string[];
    readonly appealContact: string;
  } | undefined;
}

export interface ShillAlertPort {
  raise(alert: { readonly kind: 'auctions.shill.linkage_stale' | 'auctions.shill.high_denials'; readonly auctionId?: string; readonly detail?: string }): void;
}
