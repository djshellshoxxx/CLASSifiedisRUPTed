// Bitcoin via the user's own node (Bitcoin Core JSON-RPC, read-only). Uses getblockchaininfo,
// getrawtransaction, getblockheader and getblockhash only: no wallet RPCs.
import { ok, z, type AppError, type Result } from '@classrup/kernel';
import type { ChainBlockRef, ChainTxObservation, ChainTxOutput, ChainVerifierPort } from './chain-verifier.ts';
import {
  createChainEndpoint,
  guardChain,
  invalidTxid,
  parseExactJson,
  verifierFailure,
  type ChainEndpointOptions,
} from './transport.ts';

const CHAIN = 'bitcoin-mainnet';
/** RPC_INVALID_ADDRESS_OR_KEY. */
const NOT_FOUND_CODE = '-5';
/**
 * Only this message proves absence. The other -5 messages (no -txindex, index still syncing) mean the
 * node cannot tell, so they stay errors.
 */
const NOT_FOUND_MESSAGE = 'No such mempool or blockchain transaction';

const hash = z.string().regex(/^[0-9a-f]{64}$/);
const uint = z.string().regex(/^(0|[1-9]\d{0,15})$/);
const height = uint.transform(Number).refine(Number.isSafeInteger);

const envelope = z.object({
  result: z.unknown().optional(),
  error: z.object({ code: z.string().max(256), message: z.string().max(4096) }).nullish(),
  id: z.unknown(),
});
const infoShape = z.object({ chain: z.string().max(256), blocks: height, bestblockhash: hash, initialblockdownload: z.boolean() });
const txShape = z.object({
  txid: hash,
  vout: z.array(z.object({ value: z.string().max(256), scriptPubKey: z.object({ address: z.string().max(120).optional() }) })).max(20_000),
  blockhash: hash.optional(),
});
const headerShape = z.object({ hash, height, confirmations: z.string().regex(/^(-1|[1-9]\d{0,9})$/) });

/** BTC decimal text (up to 8 places) to satoshis, without floating point. */
function toSatoshis(value: string): string | undefined {
  const m = /^(\d{1,9})(?:\.(\d{1,8}))?$/.exec(value);
  return m ? (BigInt(m[1]!) * 100_000_000n + BigInt((m[2] ?? '').padEnd(8, '0'))).toString() : undefined;
}

type RpcReply = { readonly kind: 'result'; readonly value: unknown } | { readonly kind: 'no_such_tx' };

export function createBitcoinRpcChainVerifier(options: ChainEndpointOptions): ChainVerifierPort {
  const endpoint = createChainEndpoint(options, false);
  let nextId = 0;

  async function rpc(method: string, params: readonly unknown[]): Promise<Result<RpcReply, AppError>> {
    const id = `${++nextId}`;
    const res = await endpoint.send('POST', '', JSON.stringify({ jsonrpc: '2.0', id, method, params }));
    if (!res.ok) return res;
    // Core answers RPC errors with 200 (JSON-RPC 2.0) or 404/500 (1.x).
    if (![200, 404, 500].includes(res.value.status)) return verifierFailure('http_status');
    const reply = envelope.safeParse(parseExactJson(res.value.body));
    if (!reply.success || reply.data.id !== id) {
      return verifierFailure(res.value.status === 200 ? 'malformed' : 'http_status');
    }
    const { error, result } = reply.data;
    if (error) {
      return error.code === NOT_FOUND_CODE && error.message.startsWith(NOT_FOUND_MESSAGE)
        ? ok({ kind: 'no_such_tx' })
        : verifierFailure('rpc_error');
    }
    if (res.value.status !== 200 || result === undefined || result === null) return verifierFailure('malformed');
    return ok({ kind: 'result', value: result });
  }

  async function call<T>(method: string, params: readonly unknown[], shape: z.ZodType<T>): Promise<Result<T, AppError>> {
    const reply = await rpc(method, params);
    if (!reply.ok) return reply;
    if (reply.value.kind !== 'result') return verifierFailure('rpc_error');
    const parsed = shape.safeParse(reply.value.value);
    return parsed.success ? ok(parsed.data) : verifierFailure('malformed');
  }

  async function tip(chainId: string): Promise<Result<ChainBlockRef, AppError>> {
    const served = guardChain(chainId, CHAIN);
    if (!served.ok) return served;
    const info = await call('getblockchaininfo', [], infoShape);
    if (!info.ok) return info;
    if (info.value.chain !== 'main') return verifierFailure('wrong_network');
    if (info.value.initialblockdownload) return verifierFailure('inconsistent');
    return ok({ height: info.value.blocks, hash: info.value.bestblockhash });
  }

  return {
    verifierId: options.verifierId ?? 'bitcoin-rpc@1',
    tip,
    async tx(chainId, txid): Promise<Result<ChainTxObservation, AppError>> {
      const served = guardChain(chainId, CHAIN);
      if (!served.ok) return served;
      if (!/^[0-9a-fA-F]{64}$/.test(txid)) return invalidTxid();
      const id = txid.toLowerCase();
      // Confirms the network before trusting anything else the node says.
      const network = await tip(chainId);
      if (!network.ok) return network;
      const reply = await rpc('getrawtransaction', [id, 1]);
      if (!reply.ok) return reply;
      if (reply.value.kind === 'no_such_tx') return ok({ found: false });
      const parsed = txShape.safeParse(reply.value.value);
      if (!parsed.success) return verifierFailure('malformed');
      if (parsed.data.txid !== id) return verifierFailure('inconsistent');
      const outputs: ChainTxOutput[] = [];
      for (const out of parsed.data.vout) {
        const amount = toSatoshis(out.value);
        if (amount === undefined) return verifierFailure('malformed');
        if (out.scriptPubKey.address !== undefined) outputs.push({ address: out.scriptPubKey.address, amount, asset: 'BTC' });
      }
      const blockHash = parsed.data.blockhash;
      if (blockHash === undefined) return ok({ found: true, outputs });
      const header = await call('getblockheader', [blockHash], headerShape);
      if (!header.ok) return header;
      if (header.value.hash !== blockHash) return verifierFailure('inconsistent');
      // -1: the block is off the active chain, so the transaction is not currently mined.
      if (header.value.confirmations === '-1') return ok({ found: true, outputs });
      return ok({ found: true, outputs, blockHeight: header.value.height, blockHash });
    },
    /** Deepest block with 6 confirmations (btc-6-conf). */
    async finalized(chainId) {
      const best = await tip(chainId);
      if (!best.ok) return best;
      const at = best.value.height - 5;
      if (at < 0) return verifierFailure('malformed');
      const found = await call('getblockhash', [at], hash);
      return found.ok ? ok({ height: at, hash: found.value }) : found;
    },
  };
}
