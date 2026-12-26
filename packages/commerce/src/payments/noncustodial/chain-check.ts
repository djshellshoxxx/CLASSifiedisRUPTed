// Binds a chain check to the claim it is about (CTR-COM-001:COM-5, COM-8).
import type { PaymentClaim } from './schema.ts';

export type FinalityPolicyId = 'btc-6-conf' | 'evm-finalized-tag';

export type CryptoMatchResult =
  | 'none'
  | 'match'
  | 'underpaid'
  | 'wrong_address'
  | 'wrong_asset'
  | 'before_request'
  | 'reverted'
  | 'absent';

export type CryptoClaimStatus =
  | 'claimed'
  | 'pending_confirmation'
  | 'confirmed'
  | 'final'
  | 'failed';

export interface ChainCheckRequest {
  readonly chainId: string;
  readonly txid: string;
  /** From the payee's payment request, never from the payer's claim. */
  readonly expectedAddress: string;
  /** Asset minor units. */
  readonly expectedAmount: string;
  readonly expectedAsset: string;
  readonly expectedContract?: string;
  readonly chainTipAtCreation?: number;
}

export interface ChainCheck {
  readonly status: CryptoClaimStatus;
  readonly verificationSource: 'self' | 'chain';
  readonly finalityPolicy?: FinalityPolicyId;
  readonly confirmations: number;
  readonly requiredConfirmations: number;
  readonly matchResult: CryptoMatchResult;
  readonly label: string;
  /** Sum paid to the expected address in the expected asset, when it could be read. */
  readonly receivedAmount?: string;
  readonly request: ChainCheckRequest;
  readonly verifierVersion: string;
  /** The chain tip this answer was read against. */
  readonly tipHeight?: number;
  /** Inclusion block of the transaction, when it is mined. */
  readonly blockHeight?: number;
  readonly blockHash?: string;
}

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
