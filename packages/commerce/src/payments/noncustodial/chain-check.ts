// Binds a chain check to the claim it is about (CTR-COM-001:COM-5, COM-8).
import type { ChainCheckRequest } from '../crypto/index.ts';
import type { PaymentClaim } from './schema.ts';

/**
 * What to look for on chain. Amount, asset and txid come from the claim; address and chainTipAtCreation
 * must come from the payee's payment request. Undefined when the claim cannot be checked.
 */
export function chainCheckRequestForClaim(
  claim: PaymentClaim,
  payeeRequest: { readonly address: string; readonly chainTipAtCreation?: number },
): ChainCheckRequest | undefined {
  const asset = claim.asset;
  if (claim.method !== 'crypto' || !claim.txRef || !asset?.chainId || asset.kind !== 'crypto' || asset.code !== claim.amount.currency) {
    return undefined;
  }
  return {
    chainId: asset.chainId,
    txid: claim.txRef,
    expectedAddress: payeeRequest.address,
    expectedAmount: claim.amount.amount,
    expectedAsset: asset.code,
    ...(asset.contract !== undefined ? { expectedContract: asset.contract } : {}),
    ...(payeeRequest.chainTipAtCreation !== undefined ? { chainTipAtCreation: payeeRequest.chainTipAtCreation } : {}),
  };
}

export function chainCheckMatchesClaim(claim: PaymentClaim, request: ChainCheckRequest): boolean {
  const expected = chainCheckRequestForClaim(claim, { address: request.expectedAddress });
  return (
    expected !== undefined &&
    expected.chainId === request.chainId &&
    expected.txid === request.txid &&
    expected.expectedAmount === request.expectedAmount &&
    expected.expectedAsset === request.expectedAsset &&
    expected.expectedContract === request.expectedContract
  );
}
