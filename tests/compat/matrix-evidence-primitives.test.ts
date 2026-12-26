import { describe, expect, it } from 'vitest';
import { deterministicId, uuidV8FromDigest } from '../../packages/kernel/src/index.ts';
import { deriveDealId } from '../../packages/commerce/src/payments/noncustodial/schema.ts';
import { canonicalizeBytes, sha256 } from '../../packages/security/src/index.ts';

describe('shared primitives agree with existing producers', () => {
  it('CTR-ID-001:ID-10 the kernel helper yields the same ids as commerce deriveDealId for the same seed', async () => {
    const contextRef = 'bazaar_offer' as unknown as Parameters<typeof deriveDealId>[0];
    const contextCid = 'sha256-abc';
    const expected = deriveDealId(contextRef, contextCid);
    expect(await deterministicId({ contextRef, contextCid })).toBe(expected);
    expect(uuidV8FromDigest(sha256(canonicalizeBytes({ contextRef, contextCid })))).toBe(expected);
  });
});
