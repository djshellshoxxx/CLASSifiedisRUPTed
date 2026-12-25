import { describe, expect, it } from 'vitest';
import {
  createSchemaRegistry,
  deadLetterDefinitions,
  deterministicId,
  PREVIOUS_MAJOR_WINDOW_MS,
  timestamp,
  unwrap,
} from './index.ts';
import { createTestKernel } from './testing/index.ts';

describe('kernel contract gaps', () => {
  it('CTR-ID-001:ID-7 timestamp() accepts only RFC 3339 UTC with milliseconds', () => {
    expect(timestamp().safeParse('2026-11-04T10:15:30.123Z').success).toBe(true);
    for (const bad of ['2026-11-04T10:15:30Z', '2026-11-04T10:15:30.123+00:00', '2026-02-30T10:15:30.123Z', '2026-11-04']) {
      expect(timestamp().safeParse(bad).success, bad).toBe(false);
    }
  });

  it('CTR-ID-001:ID-10 deterministicId is a UUIDv8 that depends on the seed value, not on member order', async () => {
    const a = await deterministicId({ kind: 'deal', cid: 'sha256-x' });
    expect(a).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-8[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
    expect(await deterministicId({ cid: 'sha256-x', kind: 'deal' })).toBe(a);
    expect(await deterministicId({ kind: 'deal', cid: 'sha256-y' })).not.toBe(a);
  });

  it('CTR-SCH-001:SCH-3 the registry accepts the current major and the previous one for 180 days', () => {
    const registry = createSchemaRegistry<string>();
    const released = '2026-06-01T00:00:00.000Z';
    registry.register('classrup.bazaar.listing/v1', 'one', '2026-01-01T00:00:00.000Z');
    registry.register('classrup.bazaar.listing/v2', 'two', released);
    const at = Date.parse(released);
    expect(unwrap(registry.resolve('classrup.bazaar.listing/v2', at))).toEqual({ schema: 'two', major: 2, current: true });
    expect(unwrap(registry.resolve('classrup.bazaar.listing/v1', at + PREVIOUS_MAJOR_WINDOW_MS - 1))).toEqual({ schema: 'one', major: 1, current: false });
    for (const [type, now] of [
      ['classrup.bazaar.listing/v1', at + PREVIOUS_MAJOR_WINDOW_MS],
      ['classrup.bazaar.listing/v2', at - 1],
      ['classrup.bazaar.listing/v3', at],
    ] as const) {
      const r = registry.resolve(type, now);
      expect(!r.ok && r.error.code, type).toBe('UNSUPPORTED_SCHEMA_VERSION');
    }
    expect(() => registry.register('classrup.bazaar.listing/v4', 'four', released)).toThrow(TypeError);
  });

  it('CTR-EVT-001:EVT-6 platform.deadletter.replay is a relay command; an unknown letter is NOT_FOUND', async () => {
    const { replay } = deadLetterDefinitions();
    expect(replay).toMatchObject({ name: 'platform.deadletter.replay', capability: 'platform.deadletter.replay', surface: 'relay', idempotent: true });
    const k = createTestKernel({ definitions: [replay] });
    const r = await k.cmd('platform.deadletter.replay', { consumer: 'notify.none', eventId: k.ids.next() });
    expect(!r.ok && r.error.code).toBe('NOT_FOUND');
  });
});
