import { describe, expect, it } from 'vitest';
import { createUuidV7Generator, z } from '@classrup/kernel';
import { flagSettingCompatibleSchema, flagSettingSchema, setRelayFlagInput } from './schema.ts';

// T-10: platform validates identifiers with the kernel UUIDv7 schema; this pins the observable contract.
const good = createUuidV7Generator().next();
const bad = '0192f430-0000-4000-8000-000000000001'; // version 4, not 7

function codesAt(schema: z.ZodType, input: unknown, path: ReadonlyArray<string | number>): string[] {
  const issues = schema.safeParse(input).error?.issues ?? [];
  return issues
    .filter((i) => i.path.length === path.length && i.path.every((p, n) => p === path[n]))
    .map((i) => (i as { params?: { code?: string } }).params?.code ?? i.code);
}

describe('platform feature-flag UUIDv7 identifier schemas', () => {
  it('flag settings reject non-UUIDv7 ids and tenant ids', () => {
    for (const field of ['id', 'tenantId']) {
      expect(codesAt(flagSettingSchema, { id: good, tenantId: good, [field]: bad }, [field])).toEqual(['INVALID_UUIDV7']);
      expect(codesAt(flagSettingSchema, { id: bad, tenantId: bad, [field]: good }, [field])).toEqual([]);
    }
  });

  it('the forward-compatible reader and relay input keep the same identifier rule', () => {
    expect(codesAt(flagSettingCompatibleSchema, { id: bad }, ['id'])).toEqual(['INVALID_UUIDV7']);
    expect(codesAt(flagSettingCompatibleSchema, { id: good }, ['id'])).toEqual([]);
    expect(codesAt(setRelayFlagInput, { tenantId: bad }, ['tenantId'])).toEqual(['INVALID_UUIDV7']);
    expect(codesAt(setRelayFlagInput, { tenantId: good }, ['tenantId'])).toEqual([]);
  });
});
