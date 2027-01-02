// F10.S01.M03 section registry (CTR-IOX-001 IOX-5). Modules own their sections and register them when loaded;
// userExportSections is the one call that returns all of them. It fails closed: a module that was not loaded, or a
// populated record type that no section covers or excludes, means no export at all.
import { canonicalJson, defineErrors, err, ok, type AppError, type Result, type Storage, type Tx } from '@classrup/kernel';
import { fieldPathsOfZod, lookup, redactForExport, type ClassificationMap, type PrivacyClass } from '../../security_boundaries/model/index.ts';

export const exportErrors = defineErrors({
  PRIVACY_EXPORT_SECTION_FAILED: { status: 500, retryable: true },
  PRIVACY_EXPORT_QUOTA: { status: 507, retryable: false },
  PRIVACY_EXPORT_SIGNATURE_INVALID: { status: 500, retryable: false },
  PRIVACY_EXPORT_TIMEOUT: { status: 504, retryable: true },
  PRIVACY_IMPORT_SIGNATURE_INVALID: { status: 422, retryable: false },
  PRIVACY_IMPORT_PRINCIPAL_MISMATCH: { status: 409, retryable: false },
});

export interface ExportSectionInfo {
  readonly name: string;
  readonly moduleId: string;
  /** Every schema the section may emit, each with a classification map. */
  readonly schemas: readonly string[];
  readonly media: boolean;
  readonly classifications: Readonly<Record<string, ClassificationMap['fields']>>;
}

/** The read side of ExportSectionPort. The module that owns the records implements it. */
export interface ExportSectionPort {
  section(): ExportSectionInfo;
  lines(snapshot: { readonly tenantId: string; readonly exportedAt: string },
    ctx: { readonly includeMedia: boolean; readonly ownerDid: string }): AsyncIterable<{ readonly schema: string; readonly record: unknown }>;
}

/** How one record type is exported. Plain data, so layer-1 modules can declare it without importing this package. */
export interface ExportRecordSpec {
  readonly repo: { readonly type: string; readonly schema: unknown };
  /** Schema id of the emitted lines. */
  readonly schema: string;
  /** Data class of every field (from the module spec) unless `classes` says otherwise. */
  readonly class: PrivacyClass;
  /** Overrides by field path, applying to the whole subtree. P4 fields are never exported. */
  readonly classes?: Readonly<Record<string, PrivacyClass>>;
  /** Fields whose zod schema does not list every key (loose objects); classified as one value. */
  readonly opaque?: readonly string[];
  /** The line is the stored data itself (it carries its own id), as the module's import port reads it. */
  readonly bare?: boolean;
  /** False leaves out a row that is another user's data. */
  readonly mine?: (data: Record<string, unknown>, ctx: ExportRecordContext) => boolean;
  /** Removes another user's private parts from a row the owner may otherwise export. */
  readonly project?: (data: Record<string, unknown>, ctx: ExportRecordContext) => Record<string, unknown>;
}
export interface ExportRecordContext {
  readonly ownerDid: string;
  /** Another record of the same vault, for ownership decided by a parent record. */
  get(type: string, id: string): Record<string, unknown> | undefined;
}

export interface ExportSectionDefinition {
  readonly name: string;
  readonly moduleId: string;
  /** Record types the port exports. */
  readonly recordTypes: readonly string[];
  /** Record types of the module that are never exported, with the reason. */
  readonly excluded?: Readonly<Record<string, string>>;
  /** Absent for a definition that only excludes. */
  port?(storage: Storage): ExportSectionPort;
}

/** Sections a complete export must contain. A module package that was not imported is an error, not an omission. */
export const REQUIRED_EXPORT_SECTIONS = [
  'bazaar.archive_records', 'bazaar.inventory_holds', 'bazaar.listing_revisions', 'bazaar.listings',
  'bazaar.negotiation_rounds', 'bazaar.negotiations', 'bazaar.offers', 'bazaar.publications', 'blindmatch.intents',
  'commerce.crypto', 'commerce.currencies', 'commerce.deals', 'commerce.disputes', 'commerce.fx_quotes',
  'commerce.receipts', 'comms.consents', 'comms.safe_spots', 'discovery.location_setting', 'discovery.peer_listings',
  'governance.policy', 'governance.profile_selection', 'identity.device_keys', 'moderation.folded',
  'moderation.limits', 'moderation.risk', 'moderation.signals', 'mutiny.proposals', 'mutiny.wants',
  'notify.channel_consents', 'notify.notifications', 'notify.preferences', 'platform.flags',
] as const;

/** Record types of layers that cannot register here and that hold no user-authored data. */
const BASE_EXCLUDED: Readonly<Record<string, string>> = {
  'platform.access_token': 'secret access material',
  'platform.flag_mirror': 'relay-side mirror',
  'security.audit_entry': 'relay operator audit log',
  'security.audit_anchor': 'audit integrity data',
  'security.audit_tail': 'audit integrity data',
  'security.audit_purge_boundary': 'audit integrity data',
  'security.legal_hold': 'relay operator record',
  'security.role_assignment': 'relay operator record',
  'security.role_idempotency': 'operational replay guard',
  'security.key_status': 'cached public key status',
  'privacy.consent': 'privacy consent control record (exported via privacy.consents when composed)',
  'privacy.consent_relay_record': 'relay-side consent statement record',
  'privacy.consent_relay_chain': 'relay-side consent chain position',
  'privacy.consent_grant_window': 'operational consent rate-limit window',
  'privacy.retention_policy': 'privacy retention policy (exported via privacy.retention when composed)',
  'privacy.retention_run': 'operational retention sweep run summary',
  'privacy.retention_clock_state': 'local high-water clock state (never exported)',
  'privacy.legal_hold': 'relay operator legal hold record (never exported to users)',
  'privacy.export_job': 'privacy export job metadata (exported via privacy.exports when composed)',
  'privacy.deletion_request': 'privacy deletion request metadata (exported via privacy.deletion without salt)',
  'privacy.deletion_ledger': 'residue deletion ledger (never exported)',
  'privacy.deletion_ledger_meta': 'secret residue ledger salt (P4, never exported)',
  'privacy.deletion_relay_applied': 'relay-side deletion replay guard',
  'federation.block_import': 'relay-side federation blocklist import record',
  'federation.block_rule': 'relay-side federation blocklist rule',
  'federation.chain_head': 'derived federation author chain cursor',
  'federation.circuit_breaker': 'relay outbound peer delivery circuit breaker state',
  'federation.conflict': 'federation fork/conflict record',
  'federation.delivery_index': 'relay outbound delivery dedup index',
  'federation.migration': 'federation account/relay migration state',
  'federation.peer': 'relay peer trust configuration',
  'federation.peer_outbox': 'relay outbound peer sync queue',
  'federation.peer_quota': 'relay peer quota accounting',
  'federation.peer_rate': 'relay peer rate-limit window',
  'federation.record': 'relay federated record store',
  'federation.rejection': 'relay ingest rejection log',
  'federation.tombstone': 'relay federation tombstone ledger',
  'auctions.auction': 'auction lifecycle record (exported via auctions section when composed)',
  'auctions.auction_quarantine': 'rejected inbound auction statements',
  'auctions.bid': 'auction bid ledger (exported via auctions section when composed)',
  'auctions.bid_idempotency': 'operational bid replay guard',
  'auctions.bid_alias_secret': 'per-auction bidder alias HMAC salt (P4, never exported)',
  'auctions.bid_quarantine': 'rejected inbound bid statements',
  'auctions.result': 'auction close result record',
  'auctions.result_quarantine': 'rejected inbound auction result statements',
  'auctions.shill_check': 'relay anti-shill eligibility assessment',
  'auctions.shill_allow_list': 'relay anti-shill moderator allowlist',
  'auctions.shill_linkage_cache': 'derived anti-shill linkage cache',
  'auctions.shill_activity': 'derived anti-shill activity counter',
  'auctions.review': 'relay auction fraud review case',
  'auctions.review_audit': 'relay auction fraud review audit chain',
  'auctions.void_statement': 'relay signed auction void statement',
  'auctions.void_quarantine': 'rejected inbound auction void statements',
  'services.offering': 'services offering record (exported via packages/services export section)',
  'services.offering_projection': 'derived public offering projection cache',
  'services.calendar': 'services availability calendar (exported via packages/services export section)',
  'services.slot_hold': 'services availability slot hold',
  'services.availability_summary': 'derived public availability summary cache',
  'services.quote_request': 'services quote request (exported via packages/services export section)',
  'services.quote': 'services quote (exported via packages/services export section)',
  'services.booking': 'services booking (exported via packages/services export section)',
  'services.booking_statement': 'signed services booking statement evidence',
  'services.milestone': 'services milestone (exported via packages/services export section)',
  'services.milestone_statement': 'signed services milestone statement evidence',
  'services.dispute_link': 'services dispute link (exported via packages/services export section)',
  'services.dispute_statement': 'signed services dispute statement evidence',
  'services.offering_quarantine': 'rejected inbound offering statements',
  'services.offering_rate': 'operational offering write rate-limit window',
  'services.availability_quarantine': 'rejected inbound availability statements',
  'services.booking_quarantine': 'rejected inbound booking statements',
  'services.booking_inbox_rate': 'operational booking inbox rate-limit window',
  'services.milestone_quarantine': 'rejected inbound milestone statements',
  'services.milestone_inbox_rate': 'operational milestone inbox rate-limit window',
  'services.dispute_quarantine': 'rejected inbound dispute statements',
  'services.dispute_rate': 'operational dispute rate-limit window',
  'rentals.offering': 'rental offering record (exported via packages/rentals export section)',
  'rentals.reservation': 'rental reservation (exported via packages/rentals export section)',
  'rentals.busy_summary': 'derived public rental busy-block cache',
  'rentals.statement': 'signed rental statement evidence',
  'rentals.availability_quarantine': 'rejected inbound rental availability statements',
  'rentals.deposit': 'noncustodial rental deposit terms (exported via packages/rentals export section)',
  'rentals.deposit_quarantine': 'rejected inbound rental deposit statements',
  'rentals.handoff': 'rental handoff checklist (exported via packages/rentals export section)',
  'rentals.handoff_quarantine': 'rejected inbound rental handoff statements',
  'rentals.return': 'rental return record (exported via packages/rentals export section)',
  'rentals.return_quarantine': 'rejected inbound rental return statements',
  'rentals.damage_claim': 'rental damage claim (exported via packages/rentals export section)',
  'rentals.damage_quarantine': 'rejected inbound rental damage statements',
  'platform.tenant': 'relay-side tenant configuration record',
  'platform.tenant_config': 'relay-signed tenant_config/v1 revision statements',
  'platform.local_settings': 'vault-local P3 local settings (exported via platform.local_settings port)',
  'platform.outbox_entry': 'transient sync outbox entries (counts exported via platform.outbox port)',
  'platform.outbox_meta': 'local outbox bookkeeping metadata',
  'security.key_record': 'key registry metadata cache',
  'security.revoked_key': 'permanent key revocation ledger',
  'security.revocation_list_head': 'signed revocation list chain cursor',
  'security.revocation_list_entry': 'signed revocation list entry cache',
  'security.key_mgmt_meta': 'key management freshness bookkeeping',
  'security.containment_state': 'relay incident containment state',
};

const registry = new Map<string, ExportSectionDefinition>();

export function registerExportSection(definition: ExportSectionDefinition): void {
  const known = registry.get(definition.name);
  if (known && known.moduleId !== definition.moduleId) throw new Error(`export section ${definition.name} is already registered`);
  registry.set(definition.name, definition);
}

const within = (path: string, key: string): boolean => path === key || path.startsWith(`${key}.`) || path.startsWith(`${key}[]`);

function fieldsOf(spec: ExportRecordSpec): ClassificationMap['fields'] {
  const paths = fieldPathsOfZod(spec.repo.schema).map((path) => spec.opaque?.find((key) => within(path, key)) ?? path);
  return Object.fromEntries([...(spec.bare ? [] : ['recordId']), ...paths].map((path) => {
    const key = Object.keys(spec.classes ?? {}).find((candidate) => within(path, candidate));
    return [path, { class: key === undefined ? spec.class : spec.classes![key]! }];
  }));
}

/**
 * Maps keyed by DIDs or other non-field names become `{ $entries: [{ key, value }] }`, which redaction carries without
 * loss and an import can reverse.
 */
function portable(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(portable);
  if (value === null || typeof value !== 'object') return value;
  const entries = Object.entries(value).filter(([, item]) => item !== undefined);
  return entries.every(([key]) => /^[A-Za-z0-9_$-]+$/.test(key) && key !== '__proto__')
    ? Object.fromEntries(entries.map(([key, item]) => [key, portable(item)]))
    : { $entries: entries.map(([key, item]) => ({ key, value: portable(item) })) };
}

/** Container paths get an entry too, so a null where the schema allows an object is kept. */
function withContainers(fields: ClassificationMap['fields']): ClassificationMap['fields'] {
  const out: Record<string, ClassificationMap['fields'][string]> = { ...fields };
  for (const [path, field] of Object.entries(fields)) {
    for (let parent = path; (parent = parent.replace(/(\[\]|\.[^.[\]]+|^[^.[\]]+)$/, '')) !== '';) {
      const known = out[parent];
      if (!Object.hasOwn(fields, parent) && (!known || field.class > known.class)) out[parent] = { class: field.class };
    }
  }
  return out;
}

/** A port whose lines lose nothing silently: redaction may remove P4 fields only, anything else fails the section. */
function guarded(port: ExportSectionPort): ExportSectionPort {
  const info = port.section();
  const classifications = Object.fromEntries(Object.entries(info.classifications).map(([schema, fields]) => [schema, withContainers(fields)]));
  return {
    section: () => ({ ...info, classifications }),
    async *lines(snapshot, ctx) {
      for await (const line of port.lines(snapshot, ctx)) {
        const map = { schema: line.schema, fields: Object.hasOwn(classifications, line.schema) ? classifications[line.schema]! : {} };
        const record = portable(line.record);
        const safe = redactForExport(record, map, { owner: true });
        if (safe.refused || safe.dropped.some((path) => lookup(map, path)?.class !== 'P4')) throw new Error('export record has unclassified fields');
        yield { schema: line.schema, record };
      }
    },
  };
}

function rows(tx: Tx, tenant: string, type: string): { id: string; data: Record<string, unknown> }[] {
  const out: { id: string; data: Record<string, unknown> }[] = [];
  let after: { value: null; id: string } | undefined;
  for (;;) {
    const page = tx.records.query<Record<string, unknown>>({ tenant, type, filters: [], orderSlot: 0, dir: 'asc', limit: 500, ...(after ? { after } : {}) });
    out.push(...page);
    if (page.length < 500) return out;
    after = { value: null, id: page[page.length - 1]!.id };
  }
}

/** A section read straight from a module's record types. */
export function recordSection(input: {
  readonly name: string; readonly moduleId: string; readonly records: readonly ExportRecordSpec[];
  readonly excluded?: Readonly<Record<string, string>>;
}): ExportSectionDefinition {
  const classifications = Object.fromEntries(input.records.map((spec) => [spec.schema, fieldsOf(spec)]));
  return {
    name: input.name, moduleId: input.moduleId, recordTypes: input.records.map((spec) => spec.repo.type),
    ...(input.excluded ? { excluded: input.excluded } : {}),
    port: (storage) => ({
      section: () => ({ name: input.name, moduleId: input.moduleId, schemas: input.records.map((spec) => spec.schema), media: false, classifications }),
      async *lines(snapshot, ctx) {
        const lines = await storage.read((tx) => {
          const context: ExportRecordContext = { ownerDid: ctx.ownerDid, get: (type, id) => tx.records.get<Record<string, unknown>>(snapshot.tenantId, type, id)?.data };
          return input.records.flatMap((spec) => rows(tx, snapshot.tenantId, spec.repo.type)
            .filter((row) => spec.mine?.(row.data, context) ?? true)
            .map((row) => {
              const data = spec.project?.(row.data, context) ?? row.data;
              return { schema: spec.schema, record: spec.bare ? data : { recordId: row.id, ...data } };
            }));
        });
        // Stable order so the same vault gives the same section hash.
        yield* lines.sort((a, b) => { const x = canonicalJson(a), y = canonicalJson(b); return x < y ? -1 : x > y ? 1 : 0; });
      },
    }),
  };
}

/**
 * Every registered section for one vault, ready for buildExportBundle. `additional` carries sections or exclusions of
 * code that cannot register here (the app's own record types, the auctions extension port).
 */
export async function userExportSections(options: {
  readonly storage: Storage; readonly tenantId: string; readonly additional?: readonly ExportSectionDefinition[];
}): Promise<Result<readonly ExportSectionPort[], AppError>> {
  const fail = (params: Record<string, string>): Result<never, AppError> => err(exportErrors.make('PRIVACY_EXPORT_SECTION_FAILED', { params }));
  const missing = REQUIRED_EXPORT_SECTIONS.find((name) => !registry.has(name));
  if (missing) return fail({ reason: 'section_missing', section: missing });
  const definitions = [...registry.values(), ...(options.additional ?? [])];
  const known = new Set([...Object.keys(BASE_EXCLUDED), ...definitions.flatMap((d) => [...d.recordTypes, ...Object.keys(d.excluded ?? {})])]);
  const populated = await options.storage.read((tx) => tx.records.listTypes(options.tenantId, 10_000));
  const uncovered = populated.find(({ type }) => !known.has(type));
  if (uncovered) return fail({ reason: 'uncovered_record_type', recordType: uncovered.type });
  return ok(definitions.flatMap((d) => (d.port ? [guarded(d.port(options.storage))] : [])));
}
