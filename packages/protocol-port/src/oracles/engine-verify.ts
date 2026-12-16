// independent test oracle: intentionally not shared with production code
// Raw ENGINE Ed25519 verify (WebCrypto / OpenSSL), NOT strict. What it accepts for small-order / mixed-order inputs depends
// on the host build (observed: Node 22.23.5 accepts identity-key and small-order-R forgeries, Node 24.22.3 rejects them), so it is
// ENVIRONMENT DATA, never a reference: the only caller is the informational engine probe in oracles.test.ts (console.info,
// never gates). The non-strict reference is ed25519-textbook.ts. Never use for a real verdict.
export async function engineEd25519Verify(signature: Uint8Array, message: Uint8Array, publicKey: Uint8Array): Promise<boolean> {
  try {
    const key = await crypto.subtle.importKey('raw', new Uint8Array(publicKey), 'Ed25519', false, ['verify']);
    return await crypto.subtle.verify('Ed25519', key, new Uint8Array(signature), new Uint8Array(message));
  } catch {
    return false;
  }
}
