// independent test oracle: intentionally not shared with production code
// Raw ENGINE Ed25519 verify (WebCrypto / OpenSSL): the textbook cofactorless equation, NOT strict. It accepts small-order
// keys and small-order R when the equation happens to hold, which is exactly the hole the alpha envelope had before the
// P1 fix. Feeds the `verify-nonstrict-engine` mutant and cross-checks the forgery oracle. Never use for a real verdict.
export async function engineEd25519Verify(signature: Uint8Array, message: Uint8Array, publicKey: Uint8Array): Promise<boolean> {
  try {
    const key = await crypto.subtle.importKey('raw', new Uint8Array(publicKey), 'Ed25519', false, ['verify']);
    return await crypto.subtle.verify('Ed25519', key, new Uint8Array(signature), new Uint8Array(message));
  } catch {
    return false;
  }
}
