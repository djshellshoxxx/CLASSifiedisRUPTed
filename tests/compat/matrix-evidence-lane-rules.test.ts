// Capability and privacy rule evidence for security, privacy and comms domain code. Titles name the matrix rule id.
import { readdirSync, readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import {
  createBus, createFakeClock, createDeterministicIds, createMemoryStorage, createRegistry, createRelayAccess, defineCommand, defineQuery, ok, z,
  type Actor, type AuthzPort, type Bus,
} from '../../packages/kernel/src/index.ts';
import {
  CAPABILITY_ID_RE, DEFAULT_CAPABILITY_ENTRIES, authorize, createAuditService, createBusAudit, createCapabilityRegistry, createDeviceKeyLoginVerifier,
  createRelayAuthzPort, createVaultAuthzPort, keyStatusRepo, loadCapabilitiesFromDefinitions, type CapabilityDefinitionEntry, type Role,
} from '../../packages/security/src/authz/authorization/index.ts';
import { didFromPublicKey, ed25519GetPublicKey, ed25519Sign, encodeBase64url } from '../../packages/security/src/index.ts';
import { classOf, checkEventClass, redactFor, parseClassificationMap } from '../../packages/privacy/src/security_boundaries/model/index.ts';
import { acceptRelayImage, stripImage } from '../../packages/privacy/src/security_boundaries/metadata/index.ts';
import { makeJpeg } from '../../packages/privacy/src/security_boundaries/metadata/test-fixtures.ts';
import { validateSealedWrapper } from '../../packages/comms/src/messaging/private/index.ts';

const module = 'F16.S01.M01';
const entry = (name: string, extra: Partial<CapabilityDefinitionEntry> = {}): CapabilityDefinitionEntry =>
  ({ name, module, surface: 'shared', minRole: 'member', auditCategory: 'audit_required_write', ...extra });

/** A bus over memory storage with one state-changing command and a flag showing whether its handler ran. */
function harness(authz: AuthzPort, capability = 'test.item.write') {
  const clock = createFakeClock('2026-11-04T10:00:00.000Z');
  const ids = createDeterministicIds({ seed: 7, now: () => clock.now() });
  const storage = createMemoryStorage();
  let ran = 0;
  const command = defineCommand({ name: 'test.item.write', module, capability, idempotent: false,
    input: z.strictObject({ itemId: z.string(), note: z.string() }), resource: (i) => ({ type: 'item', id: i.itemId }), hideForbidden: false,
    handler: () => { ran++; return ok(null); } });
  const audit = createAuditService({ pepper: new Uint8Array(32).fill(3), clock });
  let bus: Bus;
  const busAudit = createBusAudit(audit, () => bus);
  bus = createBus({ registry: createRegistry().add(command, busAudit.command), storage, clock, ids, authz, audit: busAudit.port });
  const actor: Actor = { kind: 'user', id: 'did:key:zActor', roles: ['member'] };
  const run = (who: Actor = actor) => bus.dispatch({ actor: who, tenantId: 'tenant-1' }, 'test.item.write', { itemId: 'item-9', note: 'payload-canary' });
  return { clock, storage, audit, run, ran: () => ran, actor };
}

describe('CTR-CAP-001 capability rules', () => {
  it('CTR-CAP-001:CAP-1 startup check requires one registered <slug>.<resource>.<action> capability and a read capability on queries', () => {
    const command = defineCommand({ name: 'test.item.write', module, capability: 'test.item.write', idempotent: false, input: z.strictObject({}), handler: () => ok(null) });
    const query = defineQuery({ name: 'test.item.get', module, capability: 'test.item.write', input: z.strictObject({}), handler: () => ok(null) });
    const entries = [entry('test.item.write')];
    expect(loadCapabilitiesFromDefinitions([command], entries).ok).toBe(true);
    expect(loadCapabilitiesFromDefinitions([query], entries)).toMatchObject({ ok: false, error: { fields: [{ code: 'READ_CAPABILITY_REQUIRED' }] } });
    expect(loadCapabilitiesFromDefinitions([{ name: 'test.item.other', capability: 'test.other.write' }], entries))
      .toMatchObject({ ok: false, error: { fields: [{ code: 'MISSING_CAPABILITY' }] } });
    expect(loadCapabilitiesFromDefinitions([{ name: 'test.item.other' }], entries)).toMatchObject({ ok: false, error: { fields: [{ code: 'INVALID_CAPABILITY' }] } });
    expect(() => createCapabilityRegistry([entry('test.item.sub.write')])).toThrow();
  });

  it('CTR-CAP-001:CAP-1 every comms, discovery and notify command and query is registered with its surface', () => {
    const registry = createCapabilityRegistry(DEFAULT_CAPABILITY_ENTRIES);
    let seen = 0;
    for (const pkg of ['comms', 'discovery', 'notify']) {
      const root = new URL(`../../packages/${pkg}/src/`, import.meta.url);
      for (const file of readdirSync(root, { recursive: true, encoding: 'utf8' })) {
        if (!file.endsWith('.ts') || file.endsWith('.test.ts')) continue;
        for (const block of readFileSync(new URL(file, root), 'utf8').split(/define(?:Command|Query)\(\{/).slice(1)) {
          const head = block.split('handler')[0]!;
          const capability = /capability:\s*'([^']+)'/.exec(head)?.[1];
          expect(capability, `${file}: ${head.slice(0, 80)}`).toMatch(CAPABILITY_ID_RE);
          const surface = /surface:\s*'relay'/.test(head) || /[{,]\s*surface,/.test(head) ? 'relay' : 'vault';
          // A 'shared' entry serves both surfaces.
          const registered = registry.get(capability!)?.surface;
          expect(registered === 'shared' ? surface : registered, capability).toBe(surface);
          seen++;
        }
      }
    }
    expect(seen).toBeGreaterThan(30);
  });

  it('CTR-CAP-001:CAP-2 the bus denies an unknown capability before the handler runs', async () => {
    const h = harness(createVaultAuthzPort({ registry: createCapabilityRegistry([entry('security.auditentry.record', { minRole: 'admin' })]) }));
    expect(await h.run()).toMatchObject({ ok: false, error: { code: 'FORBIDDEN' } });
    expect(h.ran()).toBe(0);
  });

  it('CTR-CAP-001:CAP-6 a role read between invalidation and commit is not served on the next request', async () => {
    let role: Role | null = 'moderator';
    const clock = createFakeClock('2026-11-04T10:00:00.000Z');
    const port = createRelayAuthzPort({ clock, registry: createCapabilityRegistry([entry('test.item.write', { minRole: 'moderator' })]),
      roleResolver: { roleFor: async () => role } });
    const actor = { kind: 'user' as const, id: 'did:key:zActor', roles: [] };
    const ask = async () => (await port.authorize(actor, 'test.item.write', undefined, { tenantId: 'relay', operation: 'x.y.z', kind: 'command', origin: 'remote', now: clock.now() })).allow;
    expect(await ask()).toBe(true);
    port.invalidate(actor.id, undefined, { beforeCommit: true }); // revocation raised inside its transaction
    expect(await ask()).toBe(true);
    role = null; // commit
    expect(await ask()).toBe(false);
  });

  it('CTR-CAP-001:CAP-7 the bus writes each Allow and Deny to the audit log without payload', async () => {
    const registry = createCapabilityRegistry([entry('test.item.write'), entry('security.auditentry.record', { minRole: 'admin' })]);
    const h = harness(createVaultAuthzPort({ registry }));
    expect((await h.run()).ok).toBe(true);
    expect((await h.run({ kind: 'anonymous' })).ok).toBe(false);
    const stranger = harness(createVaultAuthzPort({ registry: createCapabilityRegistry([entry('test.item.write', { minRole: 'admin' }), entry('security.auditentry.record', { minRole: 'admin' })]) }));
    await stranger.run();
    for (const [subject, outcome] of [[h, 'allow'], [stranger, 'deny']] as const) {
      let entries: readonly unknown[] = [];
      await subject.storage.transaction(async (tx) => {
        entries = tx.records.query({ tenant: 'tenant-1', type: 'security.audit_entry', filters: [], orderSlot: 0, dir: 'asc', limit: 10 }).map((r) => r.data);
        return ok(null);
      }, { mode: 'read' });
      expect(entries).toEqual([expect.objectContaining({ actorKey: subject.audit.actorKeyFor(subject.actor.kind === 'user' ? subject.actor.id : ''), capability: 'test.item.write', resourceId: 'item-9', outcome })]);
      expect(JSON.stringify(entries)).not.toContain('payload-canary');
    }
  });

  it('CTR-CAP-001:CAP-10 relay login accepts only a signature by a registered active device key', async () => {
    const secret = Uint8Array.from({ length: 32 }, (_, i) => i + 1);
    const deviceKey = didFromPublicKey(ed25519GetPublicKey(secret));
    const principal = 'did:key:zAccount';
    const clock = createFakeClock('2026-11-04T10:00:00.000Z');
    const storage = createMemoryStorage();
    let status: 'active' | 'revoked' | undefined;
    const verifier = createDeviceKeyLoginVerifier();
    const access = createRelayAccess({ relayId: 'relay.example', tenantId: 'relay', storage, clock, ids: createDeterministicIds({ seed: 1, now: () => clock.now() }),
      verifier: { verify: (p, message, signature) => verifier.verify(p, message, signature, { repo: ((def: unknown) => {
        expect(def).toBe(keyStatusRepo);
        return { query: () => ok({ items: status ? [{ data: { id: 'key_1', keyId: deviceKey, subjectDid: p, status, updatedAt: clock.iso() } }] : [] }) };
      }) as never }) } });
    const login = async () => {
      const challenge = await access.challenge();
      return access.login({ principal, nonce: challenge.nonce, signature: encodeBase64url(ed25519Sign(new TextEncoder().encode(challenge.message), secret)) });
    };
    expect((await login()).ok).toBe(false);
    status = 'active';
    expect((await login()).ok).toBe(true);
    status = 'revoked';
    expect((await login()).ok).toBe(false);
    for (const operation of ['challenge', 'login', 'revoke']) {
      expect(authorize({ kind: 'anonymous' }, `platform.access_token.${operation}`, undefined, { surface: 'relay' }).allow).toBe(true);
    }
  });
});

describe('CTR-PRV-001 privacy boundary rules', () => {
  it('CTR-PRV-001:PRV-3 a map cannot place a home address below P3 in events, federation or logs', () => {
    const parsed = parseClassificationMap({ schema: 'test.profile', fields: { homeAddress: { class: 'P0' }, 'pickup.street': { class: 'P2' }, relayAddress: { class: 'P0' } } });
    if (!parsed.ok) throw new Error(parsed.error.code);
    expect(classOf('homeAddress', parsed.value)).toBe('P3');
    expect(classOf('pickup.street', parsed.value)).toBe('P3');
    expect(classOf('relayAddress', parsed.value)).toBe('P0');
    expect(checkEventClass('P2', ['homeAddress'], parsed.value).ok).toBe(false);
    const out = redactFor('federation', { homeAddress: 'address-canary', relayAddress: 'relay.example' }, parsed.value, { optIn: true });
    expect(JSON.stringify(out)).toContain('relay.example');
    expect(JSON.stringify(out)).not.toContain('address-canary');
  });

  it('CTR-PRV-001:PRV-5 a relay accepts only a sealed wrapper with mailbox, size and time as routing', () => {
    const wrapper = { v: 1, mailboxId: 'A'.repeat(22), ciphertext: encodeBase64url(new Uint8Array(256).fill(9)), size: 256, sentAt: '2026-11-04T10:00:00.000Z' };
    expect(validateSealedWrapper(wrapper, { targetMailboxId: wrapper.mailboxId }).ok).toBe(true);
    for (const extra of [{ senderDid: 'did:key:zSender' }, { plaintext: 'offer' }, { threadId: 't1' }]) {
      expect(validateSealedWrapper({ ...wrapper, ...extra }, { targetMailboxId: wrapper.mailboxId }).ok).toBe(false);
    }
  });

  it('CTR-PRV-001:PRV-7 relay intake verifies only: clean bytes come back unchanged and metadata is refused', async () => {
    const dirty = makeJpeg({ exif: { gps: true } });
    expect(acceptRelayImage(dirty)).toMatchObject({ ok: false, error: { code: 'PRIVACY_METADATA_GPS_PRESENT' } });
    const stripped = await stripImage(dirty);
    if (!stripped.ok) throw new Error(stripped.error.code);
    const accepted = acceptRelayImage(stripped.value.bytes);
    expect(accepted.ok && accepted.value).toBe(stripped.value.bytes);
  });
});
