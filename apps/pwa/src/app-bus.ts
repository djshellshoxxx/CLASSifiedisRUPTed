// The app's command bus. Capabilities and decisions come from packages/security (CTR-CAP-001 CAP-1), and the allow
// or deny of every command is appended to the audit log (CAP-7).
import {
  appError, bytesToBase64url, createBus, createRegistry, err, ok,
  type Actor, type AnyDefinition, type Bus, type Clock, type CommandContext, type IdGen, type Storage,
} from '../../../packages/kernel/src/index.ts';
import {
  BUS_AUDIT_OPERATION, createAuditService, createBusAudit, createVaultAuthzPort, loadCapabilitiesFromDefinitions,
} from '../../../packages/security/src/index.ts';

/** Operations the registry grants to no user role: the app dispatches them for the unlocked vault as the system. */
const SYSTEM_OPERATIONS: ReadonlySet<string> = new Set([
  'bazaar.listing.sweep', 'bazaar.offer.sweep', 'bazaar.negotiation.sweep', 'market.pwa.sweep_payments',
  'bazaar.inventory.reserve', 'bazaar.inventory.release',
]);
const SYSTEM_ID = 'pwa.vault';
const SYSTEM_ACTOR: Actor = Object.freeze({ kind: 'system', id: SYSTEM_ID, roles: [] });
/** The actor createBusAudit appends with. */
const AUDIT_ACTOR_ID = 'security.audit';

export function actorFor(operation: string, user: Actor): Actor {
  return SYSTEM_OPERATIONS.has(operation) ? SYSTEM_ACTOR : user;
}

/** The domain handlers act only on their owner's records, so an authorized system dispatch reaches them as the owner. */
function onOwnersBehalf(definition: AnyDefinition, owner: Actor): AnyDefinition {
  if (!SYSTEM_OPERATIONS.has(definition.name)) return definition;
  const run = definition.handler as unknown as (ctx: CommandContext, input: unknown) => unknown;
  const handler = (ctx: CommandContext, input: unknown) =>
    ctx.actor.kind === 'system' ? run({ ...ctx, actor: owner }, input) : err(appError('FORBIDDEN'));
  return Object.freeze({ ...definition, handler }) as unknown as AnyDefinition;
}

/** A random key, kept encrypted in the vault, that pseudonymizes actors in the audit log. */
async function auditPepper(storage: Storage, tenant: string, clock: Clock): Promise<Uint8Array> {
  const stored = await storage.transaction(async (tx) => {
    const found = tx.records.get<{ key: string }>(tenant, 'pwa.audit_pepper', 'pepper');
    if (found) return ok(found.data.key);
    const key = bytesToBase64url(crypto.getRandomValues(new Uint8Array(32)));
    const saved = tx.records.put({ tenant, type: 'pwa.audit_pepper', id: 'pepper', data: { key }, idx: [null, null, null, null], expectedRevision: 0, now: clock.now() });
    return saved.ok ? ok(key) : saved;
  });
  if (!stored.ok) throw new Error('The audit log could not be opened');
  return new TextEncoder().encode(stored.value);
}

export async function createAppBus(options: {
  readonly principal: string;
  readonly storage: Storage;
  readonly definitions: readonly AnyDefinition[];
  readonly clock: Clock;
  readonly ids: IdGen;
  /** False once this vault is no longer the open one. */
  isActive(): boolean;
}) {
  const { principal, storage, clock, ids } = options;
  const owner: Actor = Object.freeze({ kind: 'user', id: principal, roles: ['member'] });
  // Its own tenant keeps the log out of record backups and their record limit, which cover the principal's tenant.
  const auditTenant = `audit:${principal}`;
  const service = createAuditService({ pepper: await auditPepper(storage, auditTenant, clock), clock });
  let bus: Bus;
  const audit = createBusAudit(service, () => ({ ...bus,
    dispatch: (ctx, name, input, dispatchOptions) => bus.dispatch({ ...ctx, tenantId: auditTenant }, name, input, dispatchOptions) }));
  const registry = createRegistry().add(...options.definitions.map((definition) => onOwnersBehalf(definition, owner)), audit.command);
  const capabilities = loadCapabilitiesFromDefinitions([...registry.commands(), ...registry.queries()]);
  if (!capabilities.ok) throw new Error('An operation has no registered capability');
  const decisions = createVaultAuthzPort({ registry: capabilities.value });
  bus = createBus({ registry, storage, clock, ids, origin: `vault:${principal}`, audit: audit.port,
    authz: {
      authorize(actor, capability, resource, context) {
        // This bus serves one open vault: its owner and its own system actors, each in their own tenant.
        const appending = context.operation === BUS_AUDIT_OPERATION;
        const known = appending ? actor.kind === 'system' && actor.id === AUDIT_ACTOR_ID
          : actor.kind === 'user' ? actor.id === principal : actor.kind === 'system' && actor.id === SYSTEM_ID;
        if (!known || !options.isActive() || context.tenantId !== (appending ? auditTenant : principal)) return { allow: false, code: 'FORBIDDEN' };
        return decisions.authorize(actor, capability, resource, context);
      },
    } });
  return { bus, registry };
}
