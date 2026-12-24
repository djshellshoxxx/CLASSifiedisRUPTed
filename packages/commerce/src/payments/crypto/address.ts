// Receiving address validation (PS-068-02 V02) and secret rejection (V05). Public data only: nothing
// here derives an address from key material.
import { sha256 } from '@noble/hashes/sha2.js';
import { checksumEthereumContract } from '../../valuation/currency/index.ts';

const BECH32 = 'qpzry9x8gf2tvdw0s3jn54khce6mua7l';
const BECH32_GENERATOR = [0x3b6a57b2, 0x26508e6d, 0x1ea119fa, 0x3d4233dd, 0x2a1462b3] as const;
const BECH32_CONST = 1;
const BECH32M_CONST = 0x2bc830a3;
const BASE58 = '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz';

function polymod(values: readonly number[]): number {
  let chk = 1;
  for (const value of values) {
    const top = chk >>> 25;
    chk = ((chk & 0x1ffffff) << 5) ^ value;
    for (let i = 0; i < 5; i++) if ((top >>> i) & 1) chk ^= BECH32_GENERATOR[i]!;
  }
  return chk;
}

/** BIP-173 / BIP-350 mainnet segwit address. */
function isSegwitAddress(address: string): boolean {
  if (address.length > 90 || (address !== address.toLowerCase() && address !== address.toUpperCase())) return false;
  const text = address.toLowerCase();
  if (!text.startsWith('bc1')) return false;
  const data = [...text.slice(3)].map((c) => BECH32.indexOf(c));
  if (data.length < 7 || data.some((v) => v < 0)) return false;
  const version = data[0]!;
  if (version > 16) return false;
  // Human-readable part "bc", expanded.
  if (polymod([3, 3, 0, 2, 3, ...data]) !== (version === 0 ? BECH32_CONST : BECH32M_CONST)) return false;
  let acc = 0;
  let bits = 0;
  let length = 0;
  for (const v of data.slice(1, -6)) {
    acc = ((acc << 5) | v) & 0xfff;
    bits += 5;
    if (bits >= 8) {
      bits -= 8;
      length++;
    }
  }
  if (bits >= 5 || (acc & ((1 << bits) - 1)) !== 0) return false;
  return version === 0 ? length === 20 || length === 32 : length >= 2 && length <= 40;
}

/** Mainnet P2PKH (version 0x00) or P2SH (0x05) with a valid double-SHA-256 checksum. */
function isBase58CheckAddress(address: string): boolean {
  if (address.length < 26 || address.length > 35) return false;
  let value = 0n;
  for (const c of address) {
    const digit = BASE58.indexOf(c);
    if (digit < 0) return false;
    value = value * 58n + BigInt(digit);
  }
  const bytes: number[] = [];
  for (; value > 0n; value >>= 8n) bytes.unshift(Number(value & 0xffn));
  for (let i = 0; address[i] === '1'; i++) bytes.unshift(0);
  if (bytes.length !== 25 || (bytes[0] !== 0x00 && bytes[0] !== 0x05)) return false;
  const checksum = sha256(sha256(Uint8Array.from(bytes.slice(0, 21))));
  return bytes.slice(21).every((b, i) => b === checksum[i]);
}

export function isValidReceivingAddress(chainId: string, address: string): boolean {
  if (chainId === 'bitcoin-mainnet') return isSegwitAddress(address) || isBase58CheckAddress(address);
  // Mixed case must carry a correct EIP-55 checksum; the zero address is refused.
  if (chainId === 'ethereum-mainnet') return checksumEthereumContract(address) !== undefined;
  return false;
}

/** Comparison form for address-reuse checks: hex and bech32 are case-insensitive, base58 is not. */
export function canonicalAddress(chainId: string, address: string): string {
  return chainId === 'ethereum-mainnet' || /^bc1/i.test(address) ? address.toLowerCase() : address;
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
