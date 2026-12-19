import { describe, expect, it } from 'vitest';
import { createUuidV7Generator, z } from '@classrup/kernel';
import { packEntrySchema } from './goods/model.ts';
import { ageGateSchema, requiredNoticeSchema } from './jurisdictions/model.ts';
import { ruleEntrySchema } from './prohibited/model.ts';

// T-10: governance validates identifiers with the kernel UUIDv7 schema; this pins the observable contract.
const good = createUuidV7Generator().next();
const bad = '0192f430-0000-4000-8000-000000000001'; // version 4, not 7

/** Issue codes reported at an exact input path. */
function codesAt(schema: z.ZodType, input: unknown, path: ReadonlyArray<string | number>): string[] {
  const issues = schema.safeParse(input).error?.issues ?? [];
  return issues
    .filter((i) => i.path.length === path.length && i.path.every((p, n) => p === path[n]))
    .map((i) => (i as { params?: { code?: string } }).params?.code ?? i.code);
}

describe('governance UUIDv7 identifier schemas', () => {
  it('jurisdiction age gates and notices reject non-UUIDv7 category ids', () => {
    for (const schema of [ageGateSchema, requiredNoticeSchema]) {
      const input = { appliesTo: ['publish'], categoryIds: [bad, good] };
      expect(codesAt(schema, input, ['categoryIds', 0])).toEqual(['INVALID_UUIDV7']);
      expect(codesAt(schema, input, ['categoryIds', 1])).toEqual([]);
    }
  });

  it('category pack entries reject non-UUIDv7 ids in every identifier field', () => {
    const input = { id: bad, parentId: bad, proposalId: bad, mergedInto: bad };
    for (const field of ['id', 'parentId', 'proposalId', 'mergedInto']) {
      expect(codesAt(packEntrySchema, input, [field])).toEqual(['INVALID_UUIDV7']);
      expect(codesAt(packEntrySchema, { ...input, [field]: good }, [field])).toEqual([]);
    }
  });

  it('prohibited rule entries reject non-UUIDv7 category, profile and proposal ids', () => {
    const input = { categoryIds: [bad], jurisdictionProfileIds: [bad], proposalId: bad };
    expect(codesAt(ruleEntrySchema, input, ['categoryIds', 0])).toEqual(['INVALID_UUIDV7']);
    expect(codesAt(ruleEntrySchema, input, ['jurisdictionProfileIds', 0])).toEqual(['INVALID_UUIDV7']);
    expect(codesAt(ruleEntrySchema, input, ['proposalId'])).toEqual(['INVALID_UUIDV7']);
    const ok = { categoryIds: [good], jurisdictionProfileIds: [good], proposalId: good };
    expect(codesAt(ruleEntrySchema, ok, ['categoryIds', 0])).toEqual([]);
    expect(codesAt(ruleEntrySchema, ok, ['jurisdictionProfileIds', 0])).toEqual([]);
    expect(codesAt(ruleEntrySchema, ok, ['proposalId'])).toEqual([]);
  });
});
