// CTR-PRV-001 PRV-2: proximity search is rate limited (F12.S03.M03 read.search: 60 a minute), against trilateration.
// Only the search is counted; counters live in this tab's memory and hold no identifier in the clear.
import { bytesToBase64url, type Clock, type RateLimitPort } from '../../../packages/kernel/src/index.ts';
import { rate } from '../../../packages/moderation/src/index.ts';
import { sha256 } from '../../../packages/security/src/index.ts';

const LIMITED_OPERATIONS: ReadonlySet<string> = new Set(['discovery.listing.search']);
const hex = (bytes: Uint8Array) => Array.from(bytes, (byte) => byte.toString(16).padStart(2, '0')).join('');

export function createSearchRateLimit(clock: Clock): RateLimitPort {
  const limiter = rate.createRateLimiter({ clock, mode: 'vault',
    keyedHash: (salt, message) => hex(sha256(new TextEncoder().encode(`${salt}\0${message}`))),
    salt: () => bytesToBase64url(crypto.getRandomValues(new Uint8Array(32))) });
  return { check: (query) => LIMITED_OPERATIONS.has(query.operation) ? limiter.check(query) : { allowed: true } };
}
