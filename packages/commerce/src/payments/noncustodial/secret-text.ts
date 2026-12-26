// Refusal of pasted key material (COM-1, PS-068-02 V05). It sits with claims so that the claim command
// can apply it even when no crypto method rule is composed; the crypto module uses the same functions.

const TXID_RE: Readonly<Record<string, RegExp>> = {
  'bitcoin-mainnet': /^[0-9a-fA-F]{64}$/,
  'ethereum-mainnet': /^0x[0-9a-fA-F]{64}$/,
};

/** PS-068 V04: the public transaction id form of the chain. */
export function isValidTxid(chainId: string, txid: string): boolean {
  return TXID_RE[chainId]?.test(txid) ?? false;
}

/**
 * A secret offered as a transaction id. A raw 64-hex key has the same form as a txid, so a value in
 * a txid form passes here and is caught by lookup or attestation instead (PS-068-02.R04).
 */
export function looksLikeSecretTxRef(value: string, chainId?: string): boolean {
  const txidForm = chainId === undefined ? Object.keys(TXID_RE).some((chain) => isValidTxid(chain, value)) : isValidTxid(chainId, value);
  return !txidForm && looksLikeSecret(value);
}

/** Private key (raw hex or WIF), extended key or seed phrase shapes. Callers discard the input. */
export function looksLikeSecret(text: string): boolean {
  const value = text.trim();
  if (/(^|[^0-9a-fA-F])(0x)?[0-9a-fA-F]{64}($|[^0-9a-fA-F])/.test(value)) return true;
  if (/(^|\s)(5[1-9A-HJ-NP-Za-km-z]{50}|[KL][1-9A-HJ-NP-Za-km-z]{51})($|\s)/.test(value)) return true;
  if (/[xyzt](prv|pub)[1-9A-HJ-NP-Za-km-z]{50,}/i.test(value)) return true;
  const words = value.split(/[\s,]+/);
  return words.length >= 12 && words.filter((w) => /^[a-z]{3,8}$/i.test(w)).length >= 12;
}
