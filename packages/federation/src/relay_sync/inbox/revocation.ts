// F16.S02 key revocation statements on the relay inbox: which key they revoke, for whose statements, and from when.
// The signature and the CAP-8 gate have already passed; this only bounds what an accepted statement may revoke, so
// that nobody can revoke a key on someone else's behalf.
import { err, ok, type AppError, type Result } from '@classrup/kernel';
import { decodeBase64url } from '@classrup/security';
import { portableError } from '../../protocol/portable/index.ts';
import { didKeyDecode, didKeyEncode } from '../../protocol/signatures/index.ts';
import type { InboxKeyRevocation, RelayPeer } from './ports.ts';

const RELAY_KEY_REVOCATION_TYPE = 'classrup.platform.relay_key_revocation/v1';
export const KEY_REVOCATION_TYPES: ReadonlySet<string> = new Set([
  'classrup.security.keyrevocation/v1',
  RELAY_KEY_REVOCATION_TYPE,
]);

/** CAP-5: deleting own content and revoking own keys stay available to a suspended member. */
export const SUSPENSION_EXEMPT_TYPES: ReadonlySet<string> = new Set([
  'classrup.federation.tombstone/v1',
  ...KEY_REVOCATION_TYPES,
]);

const MAX_FUTURE_MS = 10 * 60_000;
const MAX_BACKDATE_MS = 30 * 86_400_000;
const RECOVERY_DELAY_MS = 72 * 3_600_000;
const MAX_FINAL_CIDS = 120;

/** The revoked key as did:key. The spec carries `publicKey` as raw base64url; a did:key is accepted too. */
function revokedDid(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  if (value.startsWith('did:key:')) return didKeyDecode(value).ok ? value : undefined;
  try {
    const encoded = didKeyEncode(decodeBase64url(value, 32));
    return encoded.ok ? encoded.value : undefined;
  } catch {
    return undefined;
  }
}

export function parseKeyRevocation(
  statement: { readonly cid: string; readonly type: string; readonly author: string; readonly payload: unknown },
  signerKey: string,
  peer: RelayPeer,
  nowMs: number,
): Result<InboxKeyRevocation, AppError> {
  const p = statement.payload as Record<string, unknown>;
  const invalid = (field: string) => err(portableError('FEDERATION_PAYLOAD_INVALID', { field, reason: 'invalid_key_revocation' }));
  const unauthorized = (reason: string) => err(portableError('FEDERATION_SIGNER_ROLE_INVALID', { reason }));

  let author = statement.author;
  let revokedKey: string;
  let claimed: unknown;
  if (statement.type === RELAY_KEY_REVOCATION_TYPE) {
    // Signed by the revoked key itself (or its pre-signed certificate): the signer is what gets revoked.
    if (p['relayId'] !== peer.relayId) return unauthorized('not_delivering_relay');
    const keyId = p['keyId'];
    if (typeof keyId !== 'string' || (keyId.startsWith('did:key:') && keyId !== signerKey)) return invalid('keyId');
    author = revokedKey = signerKey;
    claimed = p['revokedAt'];
  } else {
    const key = revokedDid(p['publicKey']);
    if (!key) return invalid('publicKey');
    revokedKey = key;
    if (p['reason'] === 'administrative' || p['keyScope'] === 'relay_owned') {
      // A peer relay revokes only its own pinned keys.
      if (!peer.statementKeys.includes(signerKey) || !peer.statementKeys.includes(key)) {
        return unauthorized('not_delivering_relay');
      }
      author = key;
    } else if (p['ownerPrincipal'] !== statement.author) {
      return unauthorized('not_key_owner');
    } else if (signerKey !== statement.author && signerKey !== key) {
      // One device key revoking another is pending for 7 days (F16.S02.M02 V03); this inbox does not model that.
      return unauthorized('pending_revocation_unsupported');
    }
    claimed = p['effectiveFrom'];
  }

  const claimedMs = claimed === undefined ? nowMs : typeof claimed === 'string' ? Date.parse(claimed) : Number.NaN;
  if (Number.isNaN(claimedMs) || claimedMs > nowMs + MAX_FUTURE_MS) return invalid('effectiveFrom');
  const reason = typeof p['reason'] === 'string' ? p['reason'] : '';
  const finalCids = p['finalCids'] ?? [];
  if (
    !Array.isArray(finalCids) ||
    finalCids.length > MAX_FINAL_CIDS ||
    !finalCids.every((c) => typeof c === 'string') ||
    (finalCids.length > 0 && reason !== 'account_deleted')
  ) {
    return invalid('finalCids');
  }
  return ok({
    cid: statement.cid,
    author,
    revokedKey,
    reason,
    effectiveFromMs:
      reason === 'recovery' ? nowMs + RECOVERY_DELAY_MS : Math.max(claimedMs, nowMs - MAX_BACKDATE_MS),
    receivedAtMs: nowMs,
    finalCids: finalCids as readonly string[],
  });
}
