// One read-only look at the chain for one expected payment (CTR-COM-001:COM-5, COM-7).
import { err, ok, type AppError, type Result } from '@classrup/kernel';
import type { ChainCheck, ChainCheckRequest } from '../noncustodial/index.ts';
import {
  evaluateChainFinality,
  getChainFinalityPolicy,
  type ChainVerifierPort,
} from './chain-verifier.ts';
import { verifierFailure } from './transport.ts';

export type { ChainCheck, ChainCheckRequest };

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
