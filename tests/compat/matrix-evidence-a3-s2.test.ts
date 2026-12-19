// Slice 2 compliance-matrix evidence tests for PR #212 (security/authz, privacy/PRV-8),
// PR #215 (IR-014/KD-56 __proto__ reservation), commerce/precision (MNY-3/MNY-6), privacy/classes/metadata,
// and kernel relay access (CAP-10). Every test title names the exact matrix requirement ID it verifies (IR-017).
import { describe, expect, it } from 'vitest';
import {
  DEFAULT_CAPABILITY_ENTRIES,
  MAX_ROLE_CACHE_TTL_MS,
  ROLES,
  ROLE_RANK,
  auditEntrySchema,
  authorize,
} from '../../packages/security/src/authz/authorization/index.ts';
import { loginMessage } from '../../packages/kernel/src/bus/access.ts';
import { canFlow, canFlowTo } from '../../packages/privacy/src/security_boundaries/model/classes.ts';
import { verifyImageClean } from '../../packages/privacy/src/security_boundaries/metadata/image.ts';
import { add, capFee, cmp, convert, money, sub, sum } from '../../packages/commerce/src/valuation/precision/index.ts';
import { unwrap } from '../../packages/kernel/src/index.ts';
import { didFromPublicKey, ed25519GetPublicKey } from '../../packages/security/src/index.ts';
import { signProtocolEnvelope, verifyProtocolEnvelope } from '../../packages/federation/src/index.ts';

describe('CTR-CAP-001 authorization policy and tamper-evident audit (PR #212)', () => {
  it('CTR-CAP-001:CAP-1 declares capability IDs matching <featureSlug>.<resource>.<action>', () => {
    expect(DEFAULT_CAPABILITY_ENTRIES.length).toBeGreaterThan(0);
    for (const entry of DEFAULT_CAPABILITY_ENTRIES) {
      expect(entry.name).toMatch(/^[a-z][a-z0-9_]*\.[a-z][a-z0-9_]*\.[a-z][a-z0-9_]*$/);
    }
  });

  it('CTR-CAP-001:CAP-2 authorize() is pure and fail-closed default deny on unknown/invalid capabilities', () => {
    const anon = { kind: 'anonymous' as const, id: 'anon', roles: [] as string[] };
    const unknown = authorize(anon, 'nonexistent.resource.action', undefined, { surface: 'relay' });
    expect(unknown.allow).toBe(false);
    if (!unknown.allow) expect(unknown.code).toBe('FORBIDDEN');

    const invalid = authorize(anon, '', undefined, { surface: 'relay' });
    expect(invalid.allow).toBe(false);
    if (!invalid.allow) expect(invalid.code).toBe('FORBIDDEN');

    const priv = authorize(anon, 'security.role.assign', undefined, { surface: 'relay' });
    expect(priv.allow).toBe(false);
  });

  it('CTR-CAP-001:CAP-3 defines anonymous, member, moderator, operator/relay_operator and admin roles', () => {
    expect(ROLES).toEqual(['member', 'moderator', 'operator', 'relay_operator', 'admin']);
    expect(ROLE_RANK.anonymous).toBe(0);
    expect(ROLE_RANK.member).toBeLessThan(ROLE_RANK.moderator);
    expect(ROLE_RANK.moderator).toBeLessThan(ROLE_RANK.operator);
    expect(ROLE_RANK.operator).toBeLessThan(ROLE_RANK.admin);
  });

  it('CTR-CAP-001:CAP-6 caps role cache TTL at 60 000 ms (60 s)', () => {
    expect(MAX_ROLE_CACHE_TTL_MS).toBe(60_000);
  });

  it('CTR-CAP-001:CAP-7 auditEntrySchema is strict and excludes arbitrary payload content', () => {
    expect('payload' in auditEntrySchema.shape).toBe(false);
    expect('capability' in auditEntrySchema.shape).toBe(true);
    expect('outcome' in auditEntrySchema.shape).toBe(true);
    expect('actorKey' in auditEntrySchema.shape).toBe(true);
  });

  it('CTR-CAP-001:CAP-10 loginMessage uses the classrup-login:v1:<relayId>:<nonce> format', () => {
    expect(loginMessage('relay-alpha', 'nonce-123')).toBe('classrup-login:v1:relay-alpha:nonce-123');
  });
});

describe('CTR-PRV-001 privacy flow matrix and relay image cleanliness check', () => {
  it('CTR-PRV-001:PRV-3 denies P3 flow to log, federation, notification, projection, public and participant UIs', () => {
    expect(canFlow('P3', 'log')).toBe(false);
    expect(canFlow('P3', 'federation')).toBe(false);
    expect(canFlow('P3', 'notification')).toBe(false);
    expect(canFlow('P3', 'projection')).toBe(false);
    expect(canFlow('P3', 'ui_public')).toBe(false);
    expect(canFlow('P3', 'ui_participant')).toBe(false);
    expect(canFlowTo('P3', 'export', { owner: false })).toBe(false);
    expect(canFlowTo('P3', 'export', { owner: true })).toBe(true);
  });

  it('CTR-PRV-001:PRV-5 restricts P2 events/notifications/exports to owner or encrypted envelopes and blocks all P4 sinks', () => {
    expect(canFlow('P2', 'federation')).toBe(false);
    expect(canFlowTo('P2', 'event', { owner: false, encrypted: false })).toBe(false);
    expect(canFlowTo('P2', 'event', { owner: false, encrypted: true })).toBe(true);
    expect(canFlowTo('P2', 'notification', { owner: false, encrypted: false })).toBe(false);
    expect(canFlowTo('P2', 'notification', { owner: false, encrypted: true })).toBe(true);
    expect(canFlow('P4', 'log')).toBe(false);
    expect(canFlow('P4', 'event')).toBe(false);
    expect(canFlow('P4', 'federation')).toBe(false);
    expect(canFlow('P4', 'export')).toBe(false);
  });

  it('CTR-PRV-001:PRV-7 verifyImageClean fails closed on non-clean/malformed bytes without re-encoding', () => {
    const junk = new Uint8Array([0x00, 0x01, 0x02, 0x03]);
    const res = verifyImageClean(junk);
    expect(res.clean).toBe(false);
    expect(res.findings.length).toBeGreaterThan(0);
  });
});

describe('CTR-MNY-001 precision rounding and currency mismatch guards', () => {
  it('CTR-MNY-001:MNY-3 rounds HALF_EVEN once at the end of convert() and caps fee without rounding up', () => {
    const usd1 = unwrap(money(1n, 'USD'));
    const halfTieOdd = unwrap(convert(usd1, { base: 'USD', quote: 'EUR', rate: { num: '3', den: '2' } }, 0, 0));
    expect(halfTieOdd.amount).toBe(2n); // 1.5 -> 2 (even)

    const usd3 = unwrap(money(3n, 'USD'));
    const halfTieEven = unwrap(convert(usd3, { base: 'USD', quote: 'EUR', rate: { num: '5', den: '6' } }, 0, 0));
    expect(halfTieEven.amount).toBe(2n); // 2.5 -> 2 (even)

    const fee = unwrap(money(150n, 'USD'));
    const cap = unwrap(money(100n, 'USD'));
    expect(unwrap(capFee(fee, cap)).amount).toBe(100n);
  });

  it('CTR-MNY-001:MNY-6 throws TypeError on mismatched currencies in add, sub, cmp, sum and convert', () => {
    const usd = unwrap(money(100n, 'USD'));
    const eur = unwrap(money(100n, 'EUR'));
    expect(() => add(usd, eur)).toThrow(TypeError);
    expect(() => sub(usd, eur)).toThrow(TypeError);
    expect(() => cmp(usd, eur)).toThrow(TypeError);
    expect(() => sum([usd, eur])).toThrow(TypeError);
    expect(() => convert(usd, { base: 'EUR', quote: 'CAD', rate: { num: '1', den: '1' } }, 2, 2)).toThrow(TypeError);
  });
});

describe('CTR-FED-001:FED-7 IR-014/KD-56 top-level __proto__ member reservation (PR #215)', () => {
  it('CTR-FED-001:FED-7 rejects unsigned top-level own __proto__ with reserved_member while allowing nested payload __proto__', () => {
    const secretKey = Uint8Array.from({ length: 32 }, (_, i) => i + 1);
    const author = didFromPublicKey(ed25519GetPublicKey(secretKey));
    const payload = JSON.parse('{"__proto__":{"safe":true},"note":"synthetic"}') as Record<string, unknown>;
    const signed = unwrap(
      signProtocolEnvelope(
        {
          v: 1,
          type: 'classrup.test.proto/v1',
          author,
          createdAt: '2026-12-16T12:00:00.000Z',
          seq: 1,
          prev: null,
          payload,
          ext: {},
        },
        secretKey,
      ),
    );
    const wire = JSON.stringify(signed);
    expect(verifyProtocolEnvelope(wire).ok).toBe(true);

    const tampered = `${wire.slice(0, -1)},"__proto__":1}`;
    const res = verifyProtocolEnvelope(tampered);
    expect(res.ok).toBe(false);
    if (!res.ok) {
      expect(res.error.code).toBe('FEDERATION_ENVELOPE_NOT_CANONICALIZABLE');
      expect(res.error.params?.['reason']).toBe('reserved_member');
    }
  });
});
