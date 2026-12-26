// Ethereum mainnet via an injected JSON-RPC endpoint (read-only eth_ calls; no signing, no accounts).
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

const CHAIN = 'ethereum-mainnet';
const MAINNET_CHAIN_ID = 1n;
/** keccak256("Transfer(address,address,uint256)"). */
const TRANSFER_TOPIC = '0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef';

const hash = z.string().regex(/^0x[0-9a-fA-F]{64}$/).transform((s) => s.toLowerCase());
const address = z.string().regex(/^0x[0-9a-fA-F]{40}$/);
const quantity = z.string().regex(/^0x[0-9a-fA-F]{1,64}$/).transform((s) => BigInt(s));
const blockNumber = quantity.refine((n) => n <= BigInt(Number.MAX_SAFE_INTEGER)).transform(Number);
const data = z.string().max(2_000_000).regex(/^0x(?:[0-9a-fA-F]{2})*$/);

const envelope = z.object({ jsonrpc: z.literal('2.0'), id: z.string().max(512), result: z.unknown().optional(), error: z.unknown().optional() });
const blockShape = z.object({ number: blockNumber, hash });
const txShape = z.object({ hash, to: address.nullable(), value: quantity, input: data, blockNumber: blockNumber.nullable() });
const receiptShape = z.object({
  transactionHash: hash,
  status: z.enum(['0x0', '0x1']),
  blockNumber,
  blockHash: hash,
  logs: z.array(z.object({ address, topics: z.array(hash).max(4), data, removed: z.boolean().optional() })).max(10_000),
});

/** ERC-20 transfers only: exactly three topics (ERC-721 has four) and one 32-byte amount. */
function tokenOutputs(logs: z.output<typeof receiptShape>['logs']): ChainTxOutput[] | undefined {
  const outputs: ChainTxOutput[] = [];
  for (const log of logs) {
    if (log.removed) return undefined;
    if (log.topics.length !== 3 || log.topics[0] !== TRANSFER_TOPIC || log.data.length !== 66) continue;
    const to = log.topics[2]!;
    if (!to.startsWith(`0x${'0'.repeat(24)}`)) return undefined;
    outputs.push({ address: `0x${to.slice(26)}`, amount: BigInt(log.data).toString(), contract: log.address });
  }
  return outputs;
}

export function createEvmRpcChainVerifier(options: ChainEndpointOptions): ChainVerifierPort {
  const endpoint = createChainEndpoint(options, false);
  let nextId = 0;
  let onMainnet = false;

  /** `null` is a valid result (unknown transaction, no receipt yet); errors never are. */
  async function rpc<T>(method: string, params: readonly unknown[], shape: z.ZodType<T>): Promise<Result<T | null, AppError>> {
    const id = `req-${++nextId}`;
    const res = await endpoint.send('POST', '', JSON.stringify({ jsonrpc: '2.0', id, method, params }));
    if (!res.ok) return res;
    if (res.value.status !== 200) return verifierFailure('http_status');
    const reply = envelope.safeParse(parseExactJson(res.value.body));
    if (!reply.success || reply.data.id !== id) return verifierFailure('malformed');
    if (reply.data.error !== undefined && reply.data.error !== null) return verifierFailure('rpc_error');
    if (reply.data.result === null) return ok(null);
    // A reply with neither result nor error is refused by the shape.
    const parsed = shape.safeParse(reply.data.result);
    return parsed.success ? ok(parsed.data) : verifierFailure('malformed');
  }

  async function ensureMainnet(): Promise<Result<void, AppError>> {
    if (onMainnet) return ok(undefined);
    const id = await rpc('eth_chainId', [], quantity);
    if (!id.ok) return id;
    if (id.value !== MAINNET_CHAIN_ID) return verifierFailure('wrong_network');
    onMainnet = true;
    return ok(undefined);
  }

  async function block(chainId: string, tag: string): Promise<Result<ChainBlockRef, AppError>> {
    const served = guardChain(chainId, CHAIN);
    if (!served.ok) return served;
    const network = await ensureMainnet();
    if (!network.ok) return network;
    const found = await rpc('eth_getBlockByNumber', [tag, false], blockShape);
    if (!found.ok) return found;
    return found.value ? ok({ height: found.value.number, hash: found.value.hash }) : verifierFailure('malformed');
  }

  return {
    verifierId: options.verifierId ?? 'evm-jsonrpc@1',
    tip: (chainId) => block(chainId, 'latest'),
    finalized: (chainId) => block(chainId, 'finalized'),
    async tx(chainId, txid): Promise<Result<ChainTxObservation, AppError>> {
      const served = guardChain(chainId, CHAIN);
      if (!served.ok) return served;
      if (!/^0x[0-9a-fA-F]{64}$/.test(txid)) return invalidTxid();
      const id = txid.toLowerCase();
      const network = await ensureMainnet();
      if (!network.ok) return network;
      const tx = await rpc('eth_getTransactionByHash', [id], txShape);
      if (!tx.ok) return tx;
      if (tx.value === null) return ok({ found: false });
      const receipt = await rpc('eth_getTransactionReceipt', [id], receiptShape);
      if (!receipt.ok) return receipt;
      if (tx.value.hash !== id) return verifierFailure('inconsistent');

      const hasCalldata = tx.value.input !== '0x';
      const outputs: ChainTxOutput[] = [];
      if (tx.value.to !== null && (tx.value.value > 0n || !hasCalldata)) {
        outputs.push({ address: tx.value.to, amount: tx.value.value.toString(), asset: 'ETH' });
      }
      const mined = receipt.value;
      if (mined === null) {
        if (tx.value.blockNumber !== null) return verifierFailure('inconsistent');
        // Pending contract calls have no logs yet, so a mismatch cannot be established.
        return ok({ found: true, outputs, ...(hasCalldata ? { unseenTransfers: 'all' as const } : {}) });
      }
      if (mined.transactionHash !== id || mined.blockNumber !== tx.value.blockNumber) return verifierFailure('inconsistent');
      const canonical = await rpc('eth_getBlockByNumber', [`0x${mined.blockNumber.toString(16)}`, false], blockShape);
      if (!canonical.ok) return canonical;
      if (canonical.value?.hash !== mined.blockHash) return verifierFailure('inconsistent');
      const inBlock = { blockHeight: mined.blockNumber, blockHash: mined.blockHash };
      if (mined.status === '0x0') return ok({ found: true, reverted: true, ...inBlock });
      const tokens = tokenOutputs(mined.logs);
      if (tokens === undefined) return verifierFailure('inconsistent');
      return ok({
        found: true,
        reverted: false,
        outputs: [...outputs, ...tokens],
        // Internal ETH transfers made by a contract do not appear in the transaction or its logs.
        ...(hasCalldata ? { unseenTransfers: 'native' as const } : {}),
        ...inBlock,
      });
    },
  };
}
