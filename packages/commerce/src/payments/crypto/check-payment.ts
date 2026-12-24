// One read-only look at the chain for one expected payment (CTR-COM-001:COM-5, COM-7).
import { err, ok, type AppError, type Result } from '@classrup/kernel';
import {
  evaluateChainFinality,
  getChainFinalityPolicy,
  type ChainVerifierPort,
  type EvaluateChainFinalityResult,
} from './chain-verifier.ts';
import { verifierFailure } from './transport.ts';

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

export interface ChainCheck extends EvaluateChainFinalityResult {
  readonly request: ChainCheckRequest;
  readonly verifierVersion: string;
  /** The chain tip this answer was read against. */
  readonly tipHeight?: number;
  /** Inclusion block of the transaction, when it is mined. */
  readonly blockHeight?: number;
  readonly blockHash?: string;
}

/**
 * Any verifier error is returned as an error: the caller changes nothing. The transaction is read
 * before the tip so that a block arriving in between cannot put the transaction above the tip.
 */
export async function checkChainPayment(
  verifier: ChainVerifierPort,
  request: ChainCheckRequest,
): Promise<Result<ChainCheck, AppError>> {
  try {
    const tx = await verifier.tx(request.chainId, request.txid);
    if (!tx.ok) return err(tx.error);
    const tip = await verifier.tip(request.chainId);
    if (!tip.ok) return err(tip.error);
    if (tx.value.blockHeight !== undefined && tx.value.blockHeight > tip.value.height) return verifierFailure('inconsistent');
    const isEvm = getChainFinalityPolicy(request.chainId)?.finalityPolicy === 'evm-finalized-tag';
    const finalized = isEvm ? await verifier.finalized(request.chainId) : undefined;
    if (finalized && !finalized.ok) return err(finalized.error);
    const result = evaluateChainFinality({
      ...request,
      verifierConfigured: verifier.verifierId !== '',
      tip: tip.value,
      tx: tx.value,
      ...(finalized ? { finalizedCheckpoint: finalized.value } : {}),
    });
    return ok({
      ...result,
      request,
      verifierVersion: verifier.verifierId,
      tipHeight: tip.value.height,
      ...(tx.value.blockHeight !== undefined ? { blockHeight: tx.value.blockHeight } : {}),
      ...(tx.value.blockHash !== undefined ? { blockHash: tx.value.blockHash } : {}),
    });
  } catch {
    return verifierFailure('transport');
  }
}
