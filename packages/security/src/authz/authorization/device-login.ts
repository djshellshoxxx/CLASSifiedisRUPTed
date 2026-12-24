// CTR-CAP-001:CAP-10: verifies a relay login signature (classrup-login:v1:<relayId>:<nonce>) against the account's
// registered, active device keys. Fails closed: no registered key, no session. The vault is never involved.
import type { SignatureVerifier } from '@classrup/kernel';
import { decodeBase64url, ed25519VerifyStrict, publicKeyFromDid } from '../../cryptography/index.ts';
import { keyStatusRepo } from './roles.ts';

const MAX_DEVICE_KEYS = 100;

/** A device key id is a did:key or a 32-byte base64url Ed25519 public key; other ids cannot sign a login. */
function publicKeyOf(keyId: string): Uint8Array | undefined {
  try {
    return keyId.startsWith('did:key:') ? publicKeyFromDid(keyId) : decodeBase64url(keyId, 32);
  } catch {
    return undefined;
  }
}

export function createDeviceKeyLoginVerifier(): SignatureVerifier {
  return {
    verify(principal, message, signature, repos) {
      let signatureBytes: Uint8Array;
      try {
        signatureBytes = decodeBase64url(signature, 64);
      } catch {
        return false;
      }
      if (signatureBytes.length !== 64) return false;
      const page = repos.repo(keyStatusRepo).query({ where: { subjectDid: principal }, limit: MAX_DEVICE_KEYS });
      if (!page.ok) return false;
      return page.value.items.some(({ data }) => {
        if (data.status !== 'active') return false;
        const publicKey = publicKeyOf(data.keyId);
        return publicKey?.length === 32 && ed25519VerifyStrict(signatureBytes, message, publicKey);
      });
    },
  };
}
