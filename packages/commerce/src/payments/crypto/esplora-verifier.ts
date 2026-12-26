// Bitcoin via an injected Esplora REST endpoint (read-only). Shapes: github.com/Blockstream/esplora API.md.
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
const MAINNET_GENESIS = '000000000019d6689c085ae165831e934ff763ae46a2a6c172b3f1b60a8ce26f';
/** Body electrs sends with 404 for an unknown txid; any other 404 is treated as an endpoint fault. */
const TX_NOT_FOUND = 'Transaction not found';

const hash = z.string().regex(/^[0-9a-f]{64}$/);
const uint = z.string().regex(/^(0|[1-9]\d{0,15})$/);
const height = uint.transform(Number).refine(Number.isSafeInteger);

const blockShape = z.object({ id: hash, height });
const txShape = z.object({
  txid: hash,
  vout: z.array(z.object({ scriptpubkey_address: z.string().max(120).optional(), value: uint })).max(20_000),
  status: z.object({ confirmed: z.boolean(), block_height: height.nullish(), block_hash: hash.nullish() }),
});

export function createEsploraChainVerifier(options: ChainEndpointOptions): ChainVerifierPort {
  const endpoint = createChainEndpoint(options, true);
  let onMainnet = false;

  async function getText(path: string): Promise<Result<string, AppError>> {
    const res = await endpoint.send('GET', path);
    if (!res.ok) return res;
    return res.value.status === 200 ? ok(res.value.body.trim()) : verifierFailure('http_status');
  }

  async function ensureMainnet(): Promise<Result<void, AppError>> {
    if (onMainnet) return ok(undefined);
    const genesis = await getText('/block-height/0');
    if (!genesis.ok) return genesis;
    if (genesis.value !== MAINNET_GENESIS) return verifierFailure('wrong_network');
    onMainnet = true;
    return ok(undefined);
  }

  async function hashAt(blockHeight: number): Promise<Result<string, AppError>> {
    const res = await getText(`/block-height/${blockHeight}`);
    if (!res.ok) return res;
    return hash.safeParse(res.value).success ? res : verifierFailure('malformed');
  }

  async function tip(chainId: string): Promise<Result<ChainBlockRef, AppError>> {
    const served = guardChain(chainId, CHAIN);
    if (!served.ok) return served;
    const network = await ensureMainnet();
    if (!network.ok) return network;
    const tipHash = await getText('/blocks/tip/hash');
    if (!tipHash.ok) return tipHash;
    if (!hash.safeParse(tipHash.value).success) return verifierFailure('malformed');
    const raw = await getText(`/block/${tipHash.value}`);
    if (!raw.ok) return raw;
    const block = blockShape.safeParse(parseExactJson(raw.value));
    if (!block.success) return verifierFailure('malformed');
    if (block.data.id !== tipHash.value) return verifierFailure('inconsistent');
    return ok({ height: block.data.height, hash: block.data.id });
  }

  return {
    verifierId: options.verifierId ?? 'esplora@1',
    tip,
    async tx(chainId, txid): Promise<Result<ChainTxObservation, AppError>> {
      const served = guardChain(chainId, CHAIN);
      if (!served.ok) return served;
      if (!/^[0-9a-fA-F]{64}$/.test(txid)) return invalidTxid();
      const id = txid.toLowerCase();
      const network = await ensureMainnet();
      if (!network.ok) return network;
      const res = await endpoint.send('GET', `/tx/${id}`);
      if (!res.ok) return res;
      if (res.value.status === 404 && res.value.body.trim() === TX_NOT_FOUND) return ok({ found: false });
      if (res.value.status !== 200) return verifierFailure('http_status');
      const parsed = txShape.safeParse(parseExactJson(res.value.body));
      if (!parsed.success) return verifierFailure('malformed');
      if (parsed.data.txid !== id) return verifierFailure('inconsistent');
      const outputs: ChainTxOutput[] = [];
      for (const out of parsed.data.vout) {
        if (out.scriptpubkey_address !== undefined) {
          outputs.push({ address: out.scriptpubkey_address, amount: out.value, asset: 'BTC' });
        }
      }
      const { confirmed, block_height: blockHeight, block_hash: blockHash } = parsed.data.status;
      if (!confirmed) return ok({ found: true, outputs });
      if (blockHeight == null || blockHash == null) return verifierFailure('malformed');
      const canonical = await hashAt(blockHeight);
      if (!canonical.ok) return canonical;
      if (canonical.value !== blockHash) return verifierFailure('inconsistent');
      return ok({ found: true, outputs, blockHeight, blockHash });
    },
    /** Deepest block with 6 confirmations (btc-6-conf). */
    async finalized(chainId) {
      const best = await tip(chainId);
      if (!best.ok) return best;
      const at = best.value.height - 5;
      if (at < 0) return verifierFailure('malformed');
      const found = await hashAt(at);
      return found.ok ? ok({ height: at, hash: found.value }) : found;
    },
  };
}
