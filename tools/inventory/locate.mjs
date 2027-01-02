#!/usr/bin/env node
// Fast, zero-dependency discovery and impact CLI extending tools/inventory/.
// Reads the canonical generated registry (packages/platform/src/configuration/feature/registry.generated.ts),
// planning/modules.yaml, docs/development/OWNERSHIP.json, tools/deps/deps.mjs, sdk/rust/Cargo.toml,
// planning/compliance/compliance-matrix.json, and protocol/test-vectors/manifest.json.
//
// Usage:
//   node tools/inventory/locate.mjs <query> [--json] [--root <dir>]
//   node tools/inventory/locate.mjs --subsystem <name> [--json] [--root <dir>]
//   node tools/inventory/locate.mjs --feature <Fxx|slug> [--json] [--root <dir>]
//   node tools/inventory/locate.mjs --changed [--base <ref>] [--json] [--root <dir>]
//   node tools/inventory/locate.mjs --files <p1,p2,...> [--json] [--root <dir>]
//   node tools/inventory/locate.mjs --summary [--json] [--root <dir>]
//   node tools/inventory/locate.mjs --graph [--json] [--root <dir>]
//   node tools/inventory/locate.mjs --check-links [--files <m1,m2,...>] [--json] [--root <dir>]
//
// Exit 0 success/found/clean, 1 not found or broken links, 2 usage or git error.
import { existsSync, lstatSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { dirname, join, posix, relative, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { parseArgs, UsageError } from '../contracts/args.mjs';
import { GitError, compare, git, nulList, resolveCommit, runTool } from './lib.mjs';
import { OWNERSHIP_FILE, parseOwnership } from './ownership.mjs';

const DEFAULT_ROOT = fileURLToPath(new URL('../../', import.meta.url));
const REGISTRY_GEN_PATH = 'packages/platform/src/configuration/feature/registry.generated.ts';
const MODULES_YAML_PATH = 'planning/modules.yaml';
const DEPS_PATH = 'tools/deps/deps.mjs';
const MATRIX_PATH = 'planning/compliance/compliance-matrix.json';
const VECTOR_MANIFEST_PATH = 'protocol/test-vectors/manifest.json';
const BOUNDARY_RULES_PATH = 'tools/boundary/rules.json';
const STAGED_PATCHES_DIR = 'docs/development/cycles/20261219-rust-sdk-protocol-port';

const DEFAULT_LINK_DOCS = [
  'AGENTS.md',
  'docs/NAVIGATION.md',
  'README.md',
  'docs/development/ENGINEERING_TOOLS.md',
  'sdk/rust/AGENTS.md',
  'protocol/AGENTS.md',
  'packages/protocol-port/AGENTS.md',
  'docs/protocol/ENGINEERING_STATE.md',
  'sdk/rust/docs/ARCHITECTURE.md',
  'sdk/rust/docs/COMPATIBILITY.md',
  'docs/protocol/README.md',
  'docs/protocol/COORDINATION.md',
  'docs/protocol/SDK_INTEGRATION.md',
  'protocol/HANDOFF.md',
];

/**
 * Authoritative index of the 22 architectural subsystems.
 * Feature/module details, contracts, ownership, and layers are enriched dynamically from
 * registry.generated.ts, planning/modules.yaml, OWNERSHIP.json, and tools/deps/deps.mjs.
 */
export const SUBSYSTEMS = [
  {
    id: 'kernel',
    name: 'Kernel',
    aliases: ['kernel', 'bus', 'storage', 'observability', 'errors', 'events', 'clock', 'ids'],
    features: ['F15'],
    modules: ['F15.S02.M02', 'F15.S02.M03', 'F15.S03.M01'],
    packages: ['kernel'],
    apps: [],
    rustCrates: ['classrupted-types', 'classrupted-codec'],
    specs: ['15_Platform/02_backend/mod_api', '15_Platform/02_backend/mod_storage', '15_Platform/03_operations/mod_observability'],
    contracts: ['CTR-ERR-001', 'CTR-EVT-001', 'CTR-ID-001', 'CTR-IDM-001', 'CTR-OBS-001', 'CTR-SCH-001'],
    adrs: ['ADR-0002', 'ADR-0003', 'ADR-0016'],
    tsPaths: ['packages/kernel/src/index.ts', 'packages/kernel/src/bus', 'packages/kernel/src/storage', 'packages/kernel/src/observability', 'packages/kernel/src/errors', 'packages/kernel/src/events', 'packages/kernel/src/ids', 'packages/kernel/src/browser.ts', 'packages/kernel/src/node.ts'],
    tests: ['packages/kernel/src/kernel.meta.test.ts', 'packages/kernel/src/contract-gaps.test.ts', 'tests/integration/bus-observability-vault.test.ts'],
    commands: ['corepack pnpm exec vitest run packages/kernel', 'corepack pnpm deps:check'],
    ownerDecisions: ['OD-05', 'OD-07', 'OD-14'],
  },
  {
    id: 'identity',
    name: 'Identity',
    aliases: ['identity', 'accounts', 'profiles', 'pseudonyms', 'sessions', 'did:key', 'keys', 'F07'],
    features: ['F07'],
    modules: ['F07.S01.M01', 'F07.S01.M02', 'F07.S01.M03', 'F07.S02.M01', 'F07.S02.M02', 'F07.S03.M01', 'F07.S03.M02', 'F16.S02.M01', 'F16.S02.M02'],
    packages: ['identity', 'security'],
    apps: ['pwa'],
    rustCrates: ['classrupted-crypto', 'classrupted-core'],
    specs: ['07_Identity/SPEC.md', '16_Security/02_cryptography', 'protocol/specifications/CR-PROTO-0001-overview.md'],
    contracts: ['CTR-CAP-001', 'CTR-ID-001', 'CTR-PRV-001'],
    adrs: ['ADR-0013'],
    tsPaths: ['packages/identity/src/index.ts', 'packages/identity/src/accounts', 'packages/identity/src/profiles', 'packages/security/src/cryptography'],
    tests: ['packages/identity/src/identity.test.ts', 'tests/integration/identity-keygen-recovery.test.ts', 'tests/browser/identity-keygen.spec.ts'],
    commands: ['corepack pnpm exec vitest run packages/identity tests/integration/identity-keygen-recovery.test.ts'],
    ownerDecisions: ['OD-03', 'OD-10', 'OD-15', 'OD-29'],
  },
  {
    id: 'vault',
    name: 'Vault',
    aliases: ['vault', 'encrypted-storage', 'indexeddb', 'session-policy'],
    features: ['F15'],
    modules: ['F15.S02.M03', 'F16.S02.M01'],
    packages: ['vault'],
    apps: ['pwa'],
    rustCrates: [],
    specs: ['packages/vault/README.md', '10_Privacy/SPEC.md', '15_Platform/02_backend/mod_storage'],
    contracts: ['CTR-IOX-001', 'CTR-PRV-001', 'CTR-SCH-001'],
    adrs: ['ADR-0011', 'ADR-0016'],
    tsPaths: ['packages/vault/src/vault.ts', 'packages/vault/src/encrypted-storage.ts', 'packages/vault/src/session-policy.ts', 'packages/vault/src/recovery-verify.ts', 'packages/vault/src/attachment-manifest.ts'],
    tests: ['packages/vault/src/vault.test.ts', 'packages/vault/src/encrypted-storage.test.ts', 'tests/integration/vault-session.test.ts', 'tests/browser/storage-lifecycle.spec.ts'],
    commands: ['corepack pnpm exec vitest run packages/vault tests/integration/vault-session.test.ts'],
    ownerDecisions: ['OD-02', 'OD-05'],
  },
  {
    id: 'listings',
    name: 'Listings',
    aliases: ['listings', 'listing', 'classifieds', 'inventory', 'publication'],
    features: ['F01'],
    modules: ['F01.S01.M01', 'F01.S01.M02', 'F01.S01.M03', 'F01.S01.M04', 'F01.S02.M01', 'F01.S02.M02', 'F01.S02.M03', 'F01.S03.M01', 'F01.S03.M02'],
    packages: ['bazaar'],
    apps: ['pwa'],
    rustCrates: [],
    specs: ['01_LocalBazaar/01_listings', '01_LocalBazaar/02_listing_types', '01_LocalBazaar/03_inventory', 'docs/LISTING_VALUE_EDITING.md'],
    contracts: ['CTR-FED-001', 'CTR-ID-001', 'CTR-IDM-001', 'CTR-MNY-001', 'CTR-PRV-001', 'CTR-SCH-001'],
    adrs: ['ADR-0003', 'ADR-0016'],
    tsPaths: ['packages/bazaar/src/listings', 'apps/pwa/src/listing-editor.ts', 'apps/pwa/src/listing-closure.ts', 'apps/pwa/src/listing-history.ts', 'apps/pwa/src/listing-maintenance.ts', 'tools/cli/listings.mjs'],
    tests: ['packages/bazaar/src/listings/listings.test.ts', 'tests/integration/listing-editor.test.ts', 'tests/integration/listing-maintenance.test.ts', 'tests/browser/listing-value.spec.ts', 'tests/cli/listings.test.mjs'],
    commands: ['corepack pnpm exec vitest run packages/bazaar tests/integration/listing-editor.test.ts', 'node --test tests/cli/listings.test.mjs'],
    ownerDecisions: ['OD-02', 'OD-09'],
  },
  {
    id: 'matching',
    name: 'Matching',
    aliases: ['matching', 'matcher', 'blindmatch', 'cycle-matching', 'F19'],
    features: ['F02', 'F19'],
    modules: ['F02.S02.M01', 'F02.S02.M02', 'F02.S02.M03', 'F02.S02.M04', 'F02.S02.M05', 'F19.S01.M01', 'F19.S02.M01'],
    packages: ['mutiny', 'blindmatch'],
    apps: ['pwa'],
    rustCrates: ['classrupted-matching'],
    specs: ['protocol/specifications/CR-PROTO-0004-cycle-matching.md', 'protocol/specifications/CR-PROTO-0005-local-matching.md', '02_LocalMutiny/02_cycle_matching', '19_BlindMatch/SPEC.md', 'docs/blindmatch/SPEC.md', 'packages/blindmatch/README.md'],
    contracts: ['CTR-MNY-001', 'CTR-PRV-001'],
    adrs: ['ADR-0005'],
    tsPaths: ['packages/mutiny/src/cycle_matching', 'packages/blindmatch/src/intents', 'packages/blindmatch/src/local_matching', 'apps/pwa/src/matching-worker.ts', 'apps/pwa/src/matching-worker-client.ts', 'apps/pwa/src/blindmatch.ts', 'apps/pwa/src/blindmatch-candidates.ts'],
    tests: ['packages/mutiny/src/cycle_matching/matching.test.ts', 'tests/integration/matching-worker.test.ts', 'tests/integration/mutiny-oracle.test.ts', 'tests/integration/blindmatch-session.test.ts', 'tests/browser/blindmatch-ui.spec.ts'],
    commands: ['corepack pnpm exec vitest run packages/mutiny packages/blindmatch tests/integration/matching-worker.test.ts', 'cargo test --locked -p classrupted-matching'],
    ownerDecisions: ['OD-17', 'OD-18', 'OD-19', 'OD-20', 'OD-21', 'OD-22', 'OD-23', 'OD-24', 'OD-25', 'OD-26', 'OD-27', 'OD-30', 'OD-33'],
  },
  {
    id: 'discovery',
    name: 'Discovery',
    aliases: ['discovery', 'search', 'geoprivacy', 'location', 'geohash', 'F06'],
    features: ['F06'],
    modules: ['F06.S01.M01', 'F06.S01.M02', 'F06.S01.M03', 'F06.S02.M01', 'F06.S02.M02', 'F06.S02.M03', 'F06.S03.M01'],
    packages: ['discovery'],
    apps: ['pwa'],
    rustCrates: ['classrupted-matching'],
    specs: ['06_Discovery/SPEC.md', '06_Discovery/01_search', '06_Discovery/02_geoprivacy'],
    contracts: ['CTR-PRV-001', 'CTR-SCH-001', 'CTR-UX-001'],
    adrs: ['ADR-0008'],
    tsPaths: ['packages/discovery/src/search', 'packages/discovery/src/geoprivacy', 'packages/discovery/src/ranking', 'apps/pwa/src/location-preferences.ts', 'apps/pwa/src/peer-search.ts', 'apps/pwa/src/search-rate-limit.ts'],
    tests: ['tests/integration/location-preferences.test.ts', 'tests/integration/discovery-i18n-entrypoints.test.ts', 'tests/browser/location-preferences.spec.ts'],
    commands: ['corepack pnpm exec vitest run packages/discovery tests/integration/location-preferences.test.ts'],
    ownerDecisions: ['OD-23', 'OD-30'],
  },
  {
    id: 'fairness',
    name: 'Fairness',
    aliases: ['fairness', 'ranking', 'diversity', 'transparency'],
    features: ['F06', 'F02', 'F18'],
    modules: ['F06.S03.M01', 'F06.S03.M02', 'F02.S02.M03', 'F18.S02.M02'],
    packages: ['discovery', 'mutiny', 'governance'],
    apps: [],
    rustCrates: ['classrupted-matching'],
    specs: ['06_Discovery/03_ranking/mod_fairness', 'protocol/specifications/CR-PROTO-0004-cycle-matching.md', '18_Governance/02_community/mod_transparency'],
    contracts: ['CTR-PRV-001'],
    adrs: ['ADR-0005'],
    tsPaths: ['packages/discovery/src/ranking', 'packages/mutiny/src/cycle_matching', 'packages/governance/src/index.ts'],
    tests: ['tests/integration/ranking-publication.test.ts', 'tests/integration/mutiny-oracle.test.ts'],
    commands: ['corepack pnpm exec vitest run packages/discovery packages/mutiny tests/integration/ranking-publication.test.ts', 'cargo test --locked -p classrupted-matching'],
    ownerDecisions: ['OD-17', 'OD-19', 'OD-24'],
  },
  {
    id: 'barter',
    name: 'Barter',
    aliases: ['barter', 'mutiny', 'cycles', 'proposals', 'F02'],
    features: ['F02'],
    modules: ['F02.S01.M01', 'F02.S01.M02', 'F02.S01.M03', 'F02.S01.M04', 'F02.S03.M01', 'F02.S03.M02', 'F02.S03.M03', 'F02.S03.M04', 'F02.S04.M01', 'F02.S04.M02', 'F02.S04.M03'],
    packages: ['mutiny', 'bazaar'],
    apps: ['pwa'],
    rustCrates: ['classrupted-matching'],
    specs: ['02_LocalMutiny/SPEC.md', 'docs/BARTER_ALPHA.md', 'protocol/specifications/CR-PROTO-0004-cycle-matching.md', 'protocol/state-machines'],
    contracts: ['CTR-COM-001', 'CTR-FED-001', 'CTR-IDM-001', 'CTR-MNY-001'],
    adrs: ['ADR-0005', 'ADR-0007'],
    tsPaths: ['packages/mutiny/src/trade_proposals', 'packages/mutiny/src/cycle_matching', 'packages/mutiny/src/index.ts', 'apps/pwa/src/barter.ts', 'apps/pwa/src/barter-runtime.ts'],
    tests: ['tests/integration/barter-publication-history.test.ts', 'tests/integration/barter-want-intent.test.ts', 'tests/integration/mutiny-persistence.test.ts', 'tests/integration/production-barter-recovery.test.ts', 'tests/browser/mutiny-recovery-vault.spec.ts'],
    commands: ['corepack pnpm exec vitest run packages/mutiny tests/integration/mutiny-persistence.test.ts tests/integration/barter-want-intent.test.ts'],
    ownerDecisions: ['OD-24', 'OD-28'],
  },
  {
    id: 'bazaar',
    name: 'Bazaar',
    aliases: ['bazaar', 'localbazaar', 'offers', 'negotiation', 'F01'],
    features: ['F01'],
    modules: ['F01.S01.M01', 'F01.S01.M02', 'F01.S01.M03', 'F01.S01.M04', 'F01.S02.M01', 'F01.S02.M02', 'F01.S02.M03', 'F01.S03.M01', 'F01.S03.M02', 'F01.S04.M01', 'F01.S04.M02'],
    packages: ['bazaar'],
    apps: ['pwa'],
    rustCrates: [],
    specs: ['01_LocalBazaar/SPEC.md', 'packages/bazaar/ALPHA_SCOPE.md'],
    contracts: ['CTR-CAP-001', 'CTR-COM-001', 'CTR-FED-001', 'CTR-IDM-001', 'CTR-MNY-001', 'CTR-PRV-001'],
    adrs: ['ADR-0003', 'ADR-0006'],
    tsPaths: ['packages/bazaar/src/index.ts', 'packages/bazaar/src/listings', 'packages/bazaar/src/pricing'],
    tests: ['packages/bazaar/src/listings/listings.test.ts', 'tests/integration/listing-editor.test.ts', 'tests/browser/offers-payments.spec.ts'],
    commands: ['corepack pnpm exec vitest run packages/bazaar'],
    ownerDecisions: ['OD-02'],
  },
  {
    id: 'commerce',
    name: 'Commerce',
    aliases: ['commerce', 'money', 'currency', 'fx', 'disputes', 'valuation', 'F09'],
    features: ['F09'],
    modules: ['F09.S01.M01', 'F09.S01.M02', 'F09.S01.M03', 'F09.S02.M01', 'F09.S02.M02', 'F09.S02.M03', 'F09.S03.M01', 'F09.S03.M02', 'F09.S03.M03'],
    packages: ['commerce'],
    apps: ['pwa'],
    rustCrates: [],
    specs: ['09_Commerce/SPEC.md', '09_Commerce/01_payments', '09_Commerce/02_settlement', '09_Commerce/03_valuation'],
    contracts: ['CTR-COM-001', 'CTR-ERR-001', 'CTR-EVT-001', 'CTR-MNY-001'],
    adrs: ['ADR-0006', 'ADR-0009'],
    tsPaths: ['packages/commerce/src/index.ts', 'packages/commerce/src/payments', 'packages/commerce/src/settlement', 'packages/commerce/src/valuation', 'apps/pwa/src/market.ts', 'apps/pwa/src/market-currency.ts'],
    tests: ['packages/commerce/src/payments/noncustodial/noncustodial.test.ts', 'packages/commerce/test/check_money_vectors.py', 'packages/commerce/test/check_money_bundle.mjs', 'tests/compat/money-grammar.test.ts'],
    commands: ['corepack pnpm exec vitest run packages/commerce', 'python3 -I packages/commerce/test/check_money_vectors.py', 'node packages/commerce/test/check_money_bundle.mjs'],
    ownerDecisions: ['OD-07', 'OD-26'],
  },
  {
    id: 'payments',
    name: 'Payments',
    aliases: ['payments', 'payment', 'noncustodial', 'receipts', 'deals'],
    features: ['F09'],
    modules: ['F09.S01.M01', 'F09.S01.M02', 'F09.S01.M03', 'F09.S02.M01'],
    packages: ['commerce'],
    apps: ['pwa'],
    rustCrates: [],
    specs: ['09_Commerce/01_payments', '09_Commerce/02_settlement/mod_receipts'],
    contracts: ['CTR-COM-001', 'CTR-MNY-001'],
    adrs: ['ADR-0009'],
    tsPaths: ['packages/commerce/src/payments/noncustodial/index.ts', 'packages/commerce/src/settlement/receipts', 'apps/pwa/src/market.ts', 'apps/pwa/src/market-statements.ts', 'apps/pwa/src/market-runtime.ts'],
    tests: ['packages/commerce/src/payments/noncustodial/noncustodial.test.ts', 'tests/browser/offers-payments.spec.ts'],
    commands: ['corepack pnpm exec vitest run packages/commerce/src/payments', 'corepack pnpm exec vitest run tests/compat/money-grammar.test.ts'],
    ownerDecisions: ['OD-26'],
  },
  {
    id: 'federation',
    name: 'Federation',
    aliases: ['federation', 'envelope', 'protocol', 'protocol-port', 'signatures', 'F11'],
    features: ['F11'],
    modules: ['F11.S01.M01', 'F11.S01.M02', 'F11.S01.M03', 'F11.S02.M01', 'F11.S02.M02', 'F11.S02.M03', 'F11.S03.M01', 'F11.S03.M02', 'F11.S03.M03'],
    packages: ['federation', 'protocol-port'],
    apps: ['pwa', 'relay'],
    rustCrates: ['classrupted-types', 'classrupted-codec', 'classrupted-crypto', 'classrupted-core', 'classrupted-sdk', 'classrupted-conformance'],
    specs: [
      'docs/protocol/ENGINEERING_STATE.md',
      'protocol/AGENTS.md',
      'packages/protocol-port/AGENTS.md',
      'packages/protocol-port/README.md',
      'protocol/specifications/CR-PROTO-0002-canonical-serialization.md',
      'protocol/specifications/CR-PROTO-0003-signed-envelope.md',
      'protocol/specifications/CR-PROTO-0006-versioning-and-compatibility.md',
      'protocol/specifications/CR-PROTO-0007-security-and-privacy.md',
      'protocol/specifications/CR-PROTO-0008-request-signatures.md',
      'protocol/schemas/error-codes.json',
      '11_Federation/SPEC.md',
      'docs/protocol/README.md',
      'docs/protocol/COORDINATION.md',
      'docs/protocol/INTERFACE_REQUESTS.md',
      'docs/protocol/TEMP_ADAPTERS.md',
    ],
    contracts: ['CTR-FED-001', 'CTR-PRV-001', 'CTR-SCH-001'],
    adrs: ['ADR-0004', 'ADR-0016'],
    tsPaths: ['packages/federation/src/index.ts', 'packages/federation/src/envelope.ts', 'packages/federation/src/protocol', 'packages/federation/src/relay_sync', 'packages/protocol-port/src/index.ts'],
    tests: ['packages/federation/src/envelope.test.ts', 'packages/protocol-port/src/conformance.test.ts', 'packages/protocol-port/src/differential.test.ts', 'tests/integration/pwa-protocol-equivalence.test.ts'],
    commands: ['corepack pnpm contracts:check', 'corepack pnpm exec vitest run packages/federation packages/protocol-port'],
    ownerDecisions: ['OD-02', 'OD-08', 'OD-09', 'OD-10', 'OD-11', 'OD-29', 'OD-31', 'OD-32', 'OD-34'],
  },
  {
    id: 'relays',
    name: 'Relays',
    aliases: ['relays', 'relay', 'inbox', 'tombstones', 'apps/relay'],
    features: ['F11', 'F15'],
    modules: ['F11.S02.M01', 'F11.S02.M02', 'F11.S02.M03', 'F15.S02.M01', 'F15.S03.M02', 'F15.S03.M03'],
    packages: ['federation', 'platform', 'moderation'],
    apps: ['relay'],
    rustCrates: ['classrupted-core', 'classrupted-sdk'],
    specs: ['apps/relay/README.md', 'protocol/specifications/CR-PROTO-0008-request-signatures.md', '15_Platform/02_backend/mod_relays'],
    contracts: ['CTR-CAP-001', 'CTR-ERR-001', 'CTR-FED-001', 'CTR-IOX-001', 'CTR-OBS-001', 'CTR-PRV-001'],
    adrs: ['ADR-0016'],
    tsPaths: ['apps/relay/src/main.ts', 'apps/relay/src/server.ts', 'apps/relay/src/store.ts', 'apps/relay/src/config.ts', 'apps/relay/src/authz.ts', 'apps/relay/src/admin.ts', 'apps/relay/src/signals.ts', 'apps/relay/src/ops'],
    tests: ['apps/relay/src/relay.test.ts', 'tests/integration/sdk-relay-batch-interop.test.ts', 'tests/integration/sdk-relay-client.test.ts'],
    commands: ['corepack pnpm exec vitest run apps/relay --maxWorkers=1', 'corepack pnpm exec vitest run tests/integration/sdk-relay-batch-interop.test.ts tests/integration/sdk-relay-client.test.ts'],
    ownerDecisions: ['OD-02', 'OD-03', 'OD-09', 'OD-11'],
  },
  {
    id: 'notifications',
    name: 'Notifications',
    aliases: ['notifications', 'notify', 'quiet-hours', 'push', 'email', 'F13'],
    features: ['F13'],
    modules: ['F13.S01.M01', 'F13.S01.M02', 'F13.S01.M03', 'F13.S02.M01', 'F13.S02.M02', 'F13.S02.M03', 'F13.S02.M04'],
    packages: ['notify'],
    apps: ['pwa'],
    rustCrates: [],
    specs: ['13_Notifications/SPEC.md', '13_Notifications/01_delivery', '13_Notifications/02_preferences'],
    contracts: ['CTR-EVT-001', 'CTR-PRV-001', 'CTR-UX-001'],
    adrs: [],
    tsPaths: ['packages/notify/src/index.ts', 'packages/notify/src/delivery', 'packages/notify/src/preferences', 'packages/notify/src/local.ts', 'apps/pwa/src/notifications.ts', 'apps/pwa/src/notification-delivery.ts'],
    tests: ['tests/integration/notification-delivery.test.ts', 'tests/integration/notification-lifecycle.test.ts', 'tests/integration/production-notification-recovery.test.ts', 'tests/browser/notification-preferences.spec.ts'],
    commands: ['corepack pnpm exec vitest run packages/notify tests/integration/notification-delivery.test.ts tests/integration/notification-lifecycle.test.ts'],
    ownerDecisions: [],
  },
  {
    id: 'audit',
    name: 'Audit',
    aliases: ['audit', 'verifier', 'cr-verify', 'classrupted-audit', 'classrupted-verify', 'evidence', 'authz'],
    features: ['F16'],
    modules: ['F16.S01.M01'],
    packages: ['security'],
    apps: [],
    rustCrates: ['classrupted-audit', 'classrupted-verify'],
    specs: [
      'docs/protocol/AUDIT_EVIDENCE.md',
      'tools/boundary/rules.json',
      '16_Security/01_authz/mod_authorization',
      'sdk/rust/crates/classrupted-audit/README.md',
      'sdk/rust/crates/classrupted-verify/README.md',
      'sdk/rust/docs/AUDIT_REPORT.md',
      'sdk/rust/docs/SECURITY.md',
    ],
    contracts: ['CTR-CAP-001', 'CTR-OBS-001'],
    adrs: [],
    tsPaths: ['packages/security/src/authz/authorization', 'packages/security/scripts/gen-audit-evidence-vectors.mjs'],
    tests: ['packages/security/src/authz/authorization/authorization.test.ts', 'tests/integration/audit-remediation-regressions.test.ts', 'tests/tooling/boundary.test.mjs', 'tests/tooling/verifier-workflow.test.mjs'],
    commands: ['node tools/boundary/check.mjs', 'node packages/security/scripts/gen-audit-evidence-vectors.mjs --check', 'node tools/toolchain/standalone-verifier.mjs', 'cargo test --locked -p classrupted-audit -p classrupted-verify'],
    ownerDecisions: ['OD-01', 'OD-16'],
  },
  {
    id: 'recovery',
    name: 'Recovery',
    aliases: ['recovery', 'backup', 'backups', 'restore', 'export', 'deletion', 'dr'],
    features: ['F07', 'F10', 'F15'],
    modules: ['F07.S01.M03', 'F10.S01.M03', 'F10.S01.M04', 'F15.S03.M02', 'F15.S03.M03'],
    packages: ['vault', 'platform', 'privacy', 'identity'],
    apps: ['pwa', 'relay'],
    rustCrates: [],
    specs: ['packages/vault/README.md', '07_Identity/01_accounts/mod_recovery', '10_Privacy/01_data_controls', '15_Platform/03_operations/mod_backups', '15_Platform/03_operations/mod_recovery'],
    contracts: ['CTR-IOX-001', 'CTR-PRV-001'],
    adrs: ['ADR-0010', 'ADR-0013'],
    tsPaths: ['packages/vault/src/recovery-verify.ts', 'packages/vault/src/attachment-manifest.ts', 'packages/platform/src/operations/backups', 'apps/relay/src/ops/backups', 'apps/pwa/src/backup-codecs.ts', 'apps/pwa/src/backup-coverage.ts', 'apps/pwa/src/data-export.ts'],
    tests: ['packages/vault/src/backup-coverage.test.ts', 'packages/vault/src/rotation-recovery.test.ts', 'tests/integration/user-export.test.ts', 'tests/integration/production-barter-recovery.test.ts', 'tests/browser/mutiny-recovery-vault.spec.ts'],
    commands: ['corepack pnpm exec vitest run packages/vault packages/platform tests/integration/user-export.test.ts', 'corepack pnpm exec vitest run apps/relay --maxWorkers=1'],
    ownerDecisions: ['OD-02', 'OD-03'],
  },
  {
    id: 'parser-api',
    name: 'Parser API',
    aliases: ['parser-api', 'parser', 'classrupted-parser-api', 'ip-boundary'],
    features: [],
    modules: [],
    packages: [],
    apps: [],
    rustCrates: ['classrupted-parser-api', 'classrupted-types', 'classrupted-sdk'],
    specs: ['protocol/AGENTS.md', 'sdk/rust/AGENTS.md', 'protocol/specifications/IP-BOUNDARY.md', 'protocol/specifications/OWNER-DECISIONS.md'],
    contracts: [],
    adrs: [],
    tsPaths: [],
    tests: ['sdk/rust/crates/classrupted-parser-api/tests/contract.rs', 'tests/tooling/boundary.test.mjs'],
    commands: ['node protocol/tools/check-ip-boundary.mjs', 'node tools/boundary/check.mjs', 'cargo test --locked -p classrupted-parser-api'],
    ownerDecisions: ['OD-04', 'OD-33'],
  },
  {
    id: 'rust-sdk',
    name: 'Rust SDK',
    aliases: ['rust-sdk', 'rust', 'sdk', 'crates', 'cargo', 'conformance', 'fuzz'],
    features: [],
    modules: [],
    packages: ['protocol-port'],
    apps: [],
    rustCrates: ['classrupted-types', 'classrupted-codec', 'classrupted-crypto', 'classrupted-core', 'classrupted-matching', 'classrupted-parser-api', 'classrupted-sdk', 'classrupted-audit', 'classrupted-verify', 'classrupted-conformance', 'classrupted-bench'],
    specs: [
      'docs/protocol/ENGINEERING_STATE.md',
      'sdk/rust/AGENTS.md',
      'protocol/AGENTS.md',
      'protocol/specifications/CR-PROTO-0001-overview.md',
      'protocol/HANDOFF.md',
      'protocol/conformance/README.md',
      'protocol/conformance/ADAPTER-PROTOCOL.md',
      'protocol/schemas/third-party-inventory.json',
      'sdk/rust/README.md',
      'sdk/rust/docs/ARCHITECTURE.md',
      'sdk/rust/docs/AUDIT_REPORT.md',
      'sdk/rust/docs/BENCHMARKS.md',
      'sdk/rust/docs/COMPATIBILITY.md',
      'sdk/rust/docs/FUZZING.md',
      'sdk/rust/docs/MIGRATION.md',
      'sdk/rust/docs/SECURITY.md',
      'docs/development/TOOLCHAINS.md',
      'docs/development/cycles/20261219-rust-sdk-protocol-port/README.md',
    ],
    contracts: ['CTR-FED-001'],
    adrs: [],
    tsPaths: ['packages/protocol-port/src/adapters/rust-sdk.ts', 'tools/toolchain/check.mjs'],
    tests: ['sdk/rust/crates', 'sdk/rust/fuzz/tests', 'protocol/conformance', 'tests/tooling/staged-patches.test.mjs'],
    commands: ['node protocol/tools/check-ip-boundary.mjs', 'corepack pnpm toolchain:check', 'cargo test --locked --workspace --all-features', 'cargo clippy --locked --workspace --all-targets --all-features -- -D warnings'],
    ownerDecisions: ['OD-01', 'OD-06', 'OD-29', 'OD-30', 'OD-31', 'OD-33', 'OD-34'],
  },
  {
    id: 'wasm',
    name: 'WASM',
    aliases: ['wasm', 'classrupted-wasm', 'wasm-bindgen', 'builders'],
    features: ['F11'],
    modules: [],
    packages: ['protocol-port'],
    apps: ['pwa'],
    rustCrates: ['classrupted-wasm'],
    specs: [
      'packages/protocol-port/AGENTS.md',
      'packages/protocol-port/README.md',
      'docs/protocol/SDK_INTEGRATION.md',
      'sdk/rust/wasm/README.md',
      'sdk/rust/README.md',
      'docs/development/cycles/20261219-rust-sdk-protocol-port/README.md',
    ],
    contracts: ['CTR-FED-001'],
    adrs: ['ADR-0016'],
    tsPaths: ['sdk/rust/wasm/js/index.mjs', 'sdk/rust/wasm/js/index.d.mts', 'sdk/rust/wasm/js/builders.mjs', 'sdk/rust/wasm/js/relay.mjs', 'packages/protocol-port/src/adapters/rust-sdk.ts'],
    tests: ['sdk/rust/wasm/tests/node-wasm.test.mjs', 'tests/integration/pwa-protocol-rust-sdk.test.ts', 'tests/integration/sdk-relay-builders.test.ts'],
    commands: ['node --test sdk/rust/wasm/tests/node-wasm.test.mjs', 'corepack pnpm exec vitest run tests/integration/pwa-protocol-rust-sdk.test.ts tests/integration/sdk-relay-builders.test.ts'],
    ownerDecisions: ['OD-01', 'OD-02', 'OD-34'],
  },
  {
    id: 'browser-app',
    name: 'Browser application',
    aliases: ['browser-app', 'browser', 'ui', 'app', 'apps/pwa', 'apps/demo', 'a11y', 'F14'],
    features: ['F14'],
    modules: ['F14.S01.M01', 'F14.S01.M02', 'F14.S01.M03'],
    packages: ['i18n', 'vault', 'protocol-port'],
    apps: ['pwa', 'demo'],
    rustCrates: [],
    specs: ['14_Accessibility/01_a11y', 'PROJECT_SPEC.md', 'docs/GITHUB_PAGES_DEMO.md', 'docs/protocol/ARCHITECTURE.md'],
    contracts: ['CTR-ERR-001', 'CTR-UX-001'],
    adrs: ['ADR-0001', 'ADR-0016'],
    tsPaths: ['apps/pwa/src/main.ts', 'apps/pwa/src/barter.ts', 'apps/pwa/src/market.ts', 'apps/pwa/src/blindmatch.ts', 'apps/pwa/src/protocol.ts', 'apps/pwa/src/protocol-port-wire.ts', 'apps/pwa/index.html', 'apps/demo/index.html'],
    tests: ['tests/browser/alpha.spec.ts', 'tests/browser/a11y-keyboard.spec.ts', 'tests/integration/pwa-app-features.test.ts', 'tests/tooling/a11y-keyboard-lint.test.mjs', 'tests/tooling/contracts-app-boundary.test.mjs'],
    commands: ['corepack pnpm typecheck', 'node tools/contracts/app-boundary.mjs', 'corepack pnpm run test:browser'],
    ownerDecisions: ['OD-02'],
  },
  {
    id: 'pwa',
    name: 'PWA',
    aliases: ['pwa', 'service-worker', 'sw', 'offline', 'manifest'],
    features: ['F15'],
    modules: ['F15.S01.M01', 'F15.S01.M02', 'F15.S01.M03'],
    packages: ['vault', 'platform'],
    apps: ['pwa'],
    rustCrates: [],
    specs: ['15_Platform/01_pwa/mod_offline', '15_Platform/01_pwa/mod_cache', '15_Platform/01_pwa/mod_install'],
    contracts: ['CTR-IDM-001', 'CTR-OBS-001'],
    adrs: ['ADR-0011'],
    tsPaths: ['apps/pwa/public/manifest.webmanifest', 'apps/pwa/public/sw.js', 'apps/pwa/public/styles.css', 'apps/pwa/src/action-queue.ts', 'apps/pwa/src/matching-worker.ts', 'apps/pwa/src/vault-session.ts'],
    tests: ['tests/cli/serviceworker.test.mjs', 'tests/integration/action-queue.test.ts', 'tests/browser/no-script.spec.ts', 'tests/browser/theme-focus.spec.ts'],
    commands: ['node --test tests/cli/serviceworker.test.mjs', 'corepack pnpm build'],
    ownerDecisions: ['OD-02'],
  },
  {
    id: 'deployment',
    name: 'Deployment',
    aliases: ['deployment', 'deploy', 'ci', 'cli', 'pages', 'release', 'supply-chain', 'F17'],
    features: ['F17', 'F15'],
    modules: ['F17.S03.M01', 'F17.S03.M02', 'F17.S03.M03', 'F15.S03.M02', 'F15.S03.M03'],
    packages: ['platform'],
    apps: ['relay', 'pwa', 'demo'],
    rustCrates: ['classrupted-verify'],
    specs: ['docs/CLI_SETUP.md', 'docs/GITHUB_PAGES_DEMO.md', 'docs/development/SUPPLY_CHAIN.md', 'docs/development/TOOLCHAINS.md', 'apps/relay/README.md'],
    contracts: ['CTR-OBS-001', 'CTR-TST-001'],
    adrs: [],
    tsPaths: ['tools/cli/classrup.mjs', 'tools/pages/package.mjs', 'tools/ci/plan.mjs', 'tools/release/readiness.mjs', 'tools/supply/sbom.mjs', 'tools/toolchain/check.mjs', '.github/workflows/alpha-checks.yml'],
    tests: ['tests/cli/setup.test.mjs', 'tests/pages/demo.spec.ts', 'tests/tooling/pages-demo.test.mjs', 'tests/tooling/readiness.test.mjs', 'tests/tooling/ci-plan.test.mjs', 'tests/tooling/sbom.test.mjs', 'tests/tooling/toolchain-check.test.mjs'],
    commands: ['corepack pnpm run test:cli', 'corepack pnpm run test:tooling', 'corepack pnpm toolchain:check', 'corepack pnpm build:pages'],
    ownerDecisions: ['OD-01'],
  },
];

// Mirrors tools/ci/plan.mjs path rules so impact reports need no extra imports.
const OS_SENSITIVE_RE = [/^\.github\/workflows\//, /^tools\/ci\//, /^package\.json$/, /^pnpm-lock\.yaml$/, /^pnpm-workspace\.yaml$/, /^\.npmrc$/, /^playwright\.config\.ts$/, /^tools\/cli\//, /^tests\/cli\//, /^apps\/pwa\/public\//];
const ENGINE_SENSITIVE_RE = [/^\.github\/workflows\//, /^tools\/ci\//, /^package\.json$/, /^pnpm-lock\.yaml$/, /^pnpm-workspace\.yaml$/, /^\.npmrc$/, /^playwright\.config\.ts$/, /^apps\/pwa\//, /^tests\/browser\//, /^tests\/qualification\//, /^tools\/cli\//, /^packages\/(?:vault|identity|security|federation|blindmatch|i18n)\//, /^packages\/kernel\/src\/(?:storage|ids|hash)\//, /^packages\/kernel\/src\/browser\.ts$/];

function readJsonIfExists(absPath) {
  if (!existsSync(absPath)) return null;
  return JSON.parse(readFileSync(absPath, 'utf8'));
}

/** Reads features and modules directly from the checked-in generated registry (no external YAML/TS deps). */
export function loadGeneratedRegistry(root = DEFAULT_ROOT) {
  const file = join(root, REGISTRY_GEN_PATH);
  if (!existsSync(file)) return { version: 1, generatedFrom: null, features: [], modules: [], hash: null };
  const text = readFileSync(file, 'utf8');
  const features = [];
  const modules = [];
  let section = null;
  for (const rawLine of text.split('\n')) {
    const line = rawLine.trim();
    if (line === 'features: [') { section = 'features'; continue; }
    if (line === 'modules: [') { section = 'modules'; continue; }
    if (line === '],') { section = null; continue; }
    if (section && line.startsWith('{')) {
      const clean = line.endsWith(',') ? line.slice(0, -1) : line;
      const obj = JSON.parse(clean);
      if (section === 'features') features.push(obj);
      else modules.push(obj);
    }
  }
  const genFromMatch = /generatedFrom:\s*"([^"]+)"/.exec(text);
  const hashMatch = /hash:\s*"([^"]+)"/.exec(text);
  return {
    version: 1,
    generatedFrom: genFromMatch?.[1] ?? null,
    features,
    modules,
    hash: hashMatch?.[1] ?? null,
  };
}

/** Extracts { id, ps, path, code, title } from planning/modules.yaml flow lines using zero external dependencies. */
export function loadModuleCatalog(root = DEFAULT_ROOT) {
  const file = join(root, MODULES_YAML_PATH);
  if (!existsSync(file)) return [];
  const out = [];
  for (const line of readFileSync(file, 'utf8').split('\n')) {
    if (!line.startsWith('- {')) continue;
    const id = /\bid:\s*([A-Z0-9.]+)/.exec(line)?.[1];
    const ps = /\bps:\s*(PS-\d+)/.exec(line)?.[1];
    const modPath = /\bpath:\s*([^,}]+)/.exec(line)?.[1]?.trim();
    const code = /\bcode:\s*([^,}]+)/.exec(line)?.[1]?.trim();
    const title = /\btitle:\s*"([^"]+)"/.exec(line)?.[1];
    if (id) out.push({ id, ps: ps ?? null, path: modPath ?? null, code: code ?? null, title: title ?? null });
  }
  return out;
}

/** Extracts LAYERS map from tools/deps/deps.mjs without importing external dependencies. */
export function loadLayers(root = DEFAULT_ROOT) {
  const file = join(root, DEPS_PATH);
  if (!existsSync(file)) return {};
  const text = readFileSync(file, 'utf8');
  const block = /export const LAYERS = \{([\s\S]*?)\};/.exec(text)?.[1];
  if (!block) return {};
  const stripped = block.replace(/\/\/[^\n]*/g, '');
  const layers = {};
  for (const m of stripped.matchAll(/(?:'([a-z0-9-]+)'|([a-z0-9-]+))\s*:\s*(\d+)/g)) {
    layers[m[1] || m[2]] = Number(m[3]);
  }
  return layers;
}

function loadRustCrates(root = DEFAULT_ROOT) {
  const cratesDir = join(root, 'sdk/rust/crates');
  const crates = existsSync(cratesDir)
    ? readdirSync(cratesDir, { withFileTypes: true }).filter((d) => d.isDirectory()).map((d) => d.name).sort(compare)
    : [];
  const hasWasm = existsSync(join(root, 'sdk/rust/wasm/Cargo.toml'));
  const hasFuzz = existsSync(join(root, 'sdk/rust/fuzz/Cargo.toml'));
  return { crates, hasWasm, hasFuzz };
}

function parseCargoInternalDeps(tomlText) {
  const deps = new Set();
  const devDeps = new Set();
  const buildDeps = new Set();
  let section = '';
  let publish = null;
  for (const rawLine of tomlText.split('\n')) {
    const line = rawLine.replace(/#.*$/, '').trim();
    if (!line) continue;
    const secMatch = /^\[+([^\]]+)\]+$/.exec(line);
    if (secMatch) {
      section = secMatch[1].trim();
      continue;
    }
    if (section === 'package' && /^publish(?:\.workspace)?\s*=/.test(line)) {
      if (/publish\.workspace\s*=\s*true/.test(line)) publish = 'workspace';
      else if (/publish\s*=\s*false/.test(line)) publish = false;
      else if (/publish\s*=\s*true/.test(line)) publish = true;
    }
    const depMatch = /^(classrupted-[a-z0-9-]+)(?:\.workspace)?\s*=/.exec(line);
    if (!depMatch) continue;
    const name = depMatch[1];
    if (section === 'dependencies' || section.endsWith('.dependencies')) deps.add(name);
    else if (section === 'dev-dependencies' || section.endsWith('.dev-dependencies')) devDeps.add(name);
    else if (section === 'build-dependencies' || section.endsWith('.build-dependencies')) buildDeps.add(name);
  }
  return {
    publish,
    deps: [...deps].sort(compare),
    devDeps: [...devDeps].sort(compare),
    buildDeps: [...buildDeps].sort(compare),
  };
}

function loadRustCrateGraph(root = DEFAULT_ROOT) {
  const { crates, hasWasm, hasFuzz } = loadRustCrates(root);
  const wsToml = join(root, 'sdk/rust/Cargo.toml');
  const workspacePublish = existsSync(wsToml)
    ? !/publish\s*=\s*false/.test(readFileSync(wsToml, 'utf8'))
    : null;
  const entries = [];
  for (const name of crates) {
    const rel = `sdk/rust/crates/${name}`;
    const tomlPath = join(root, rel, 'Cargo.toml');
    const parsed = existsSync(tomlPath) ? parseCargoInternalDeps(readFileSync(tomlPath, 'utf8')) : { publish: null, deps: [], devDeps: [], buildDeps: [] };
    entries.push({
      name,
      path: rel,
      kind: 'workspace',
      publish: parsed.publish === 'workspace' ? workspacePublish : parsed.publish,
      deps: parsed.deps,
      devDeps: parsed.devDeps,
      buildDeps: parsed.buildDeps,
    });
  }
  if (hasWasm) {
    const tomlPath = join(root, 'sdk/rust/wasm/Cargo.toml');
    const parsed = parseCargoInternalDeps(readFileSync(tomlPath, 'utf8'));
    entries.push({
      name: 'classrupted-wasm',
      path: 'sdk/rust/wasm',
      kind: 'standalone',
      publish: parsed.publish,
      deps: parsed.deps,
      devDeps: parsed.devDeps,
      buildDeps: parsed.buildDeps,
    });
  }
  if (hasFuzz) {
    const tomlPath = join(root, 'sdk/rust/fuzz/Cargo.toml');
    const parsed = parseCargoInternalDeps(readFileSync(tomlPath, 'utf8'));
    entries.push({
      name: 'classrupted-fuzz',
      path: 'sdk/rust/fuzz',
      kind: 'standalone',
      publish: parsed.publish,
      deps: parsed.deps,
      devDeps: parsed.devDeps,
      buildDeps: parsed.buildDeps,
    });
  }
  return entries;
}

function loadTsPackageDeps(root = DEFAULT_ROOT, layers = loadLayers(root)) {
  const out = [];
  for (const pkg of Object.keys(layers).sort(compare)) {
    const pkgJson = readJsonIfExists(join(root, `packages/${pkg}/package.json`));
    const depNames = Object.keys(pkgJson?.dependencies ?? {})
      .filter((d) => d.startsWith('@classrup/'))
      .map((d) => d.slice('@classrup/'.length))
      .sort(compare);
    out.push({ name: pkg, layer: layers[pkg], deps: depNames });
  }
  return out.sort((a, b) => a.layer - b.layer || compare(a.name, b.name));
}

/** Builds a compact, live dependency and boundary graph across TS packages and Rust crates. */
export function dependencyGraph({ root = DEFAULT_ROOT } = {}) {
  const layers = loadLayers(root);
  const tsPackages = loadTsPackageDeps(root, layers);
  const rustCrates = loadRustCrateGraph(root);
  const boundaryRules = readJsonIfExists(join(root, BOUNDARY_RULES_PATH));
  const patchesDir = join(root, STAGED_PATCHES_DIR);
  const stagedPatches = existsSync(patchesDir)
    ? readdirSync(patchesDir).filter((f) => f.endsWith('.patch')).sort(compare).map((f) => `${STAGED_PATCHES_DIR}/${f}`)
    : [];

  return {
    typescript: {
      packageCount: tsPackages.length,
      packages: tsPackages,
    },
    rust: {
      crateCount: rustCrates.length,
      crates: rustCrates,
    },
    boundaries: {
      parserApi: {
        rule: 'CRP-IP-001',
        crate: 'classrupted-parser-api',
        allowedDeps: ['classrupted-types'],
        forbiddenConsumers: ['classrupted-types', 'classrupted-codec', 'classrupted-crypto', 'classrupted-core', 'classrupted-matching'],
      },
      verifier: boundaryRules?.rust ?? null,
      tsEvidence: boundaryRules?.typescript ?? null,
    },
    stagedOwnerPatches: stagedPatches,
  };
}

function loadOwnershipSafe(root = DEFAULT_ROOT) {
  const file = join(root, OWNERSHIP_FILE);
  if (!existsSync(file)) return [];
  return parseOwnership(readFileSync(file, 'utf8'));
}

function resolveExisting(root, paths) {
  return [...new Set(paths)].filter((p) => existsSync(join(root, p)));
}

function formatContractPath(root, c) {
  const rel = `planning/contracts/${c}.md`;
  return existsSync(join(root, rel)) ? rel : c;
}

function formatAdrPath(root, a) {
  const rel = `planning/adr/${a}.md`;
  return existsSync(join(root, rel)) ? rel : a;
}

function matchQuery(query, { registry, catalog, layers }) {
  const q = String(query ?? '').trim();
  if (!q) throw new UsageError('expected a subsystem, feature, module, package, crate, or app query');
  const ql = q.toLowerCase().replace(/\/+$/, '');

  // 0. Explicit path-prefixed queries bypass alias ambiguity (packages/<pkg>, sdk/rust/..., apps/<app>)
  if (ql.startsWith('packages/')) {
    const pkgName = ql.slice('packages/'.length).split('/')[0];
    if (Object.hasOwn(layers, pkgName)) {
      const subs = SUBSYSTEMS.filter((s) => s.packages.includes(pkgName));
      return { kind: 'package', pkg: pkgName, subsystem: subs[0] ?? null, relatedSubsystems: subs.map((s) => s.id) };
    }
  }
  if (ql.startsWith('sdk/rust/')) {
    const crateName = ql === 'sdk/rust/wasm'
      ? 'classrupted-wasm'
      : ql.replace(/^sdk\/rust\/crates\//, '').replace(/^sdk\/rust\//, '').split('/')[0];
    const subs = SUBSYSTEMS.filter((s) => s.rustCrates.some((c) => c.toLowerCase() === crateName));
    if (subs.length) {
      const primary = subs.find((s) => s.id !== 'rust-sdk') ?? subs[0];
      return { kind: 'rust_crate', crate: crateName, subsystem: primary, relatedSubsystems: subs.map((s) => s.id) };
    }
  }
  if (ql.startsWith('apps/')) {
    const appName = ql.slice('apps/'.length).split('/')[0];
    const subs = SUBSYSTEMS.filter((s) => s.apps.some((a) => a.toLowerCase() === appName));
    if (subs.length) {
      const primary = SUBSYSTEMS.find((s) => s.aliases.some((a) => a.toLowerCase() === ql)) ?? subs[0];
      return { kind: 'app', app: appName, subsystem: primary, relatedSubsystems: subs.map((s) => s.id) };
    }
  }

  // 1. Exact or alias subsystem match
  const subExact = SUBSYSTEMS.find((s) => s.id === ql || s.name.toLowerCase() === ql || s.aliases.some((a) => a.toLowerCase() === ql));
  if (subExact) {
    const crateSubs = SUBSYSTEMS.filter((s) => s.rustCrates.some((c) => c.toLowerCase() === ql));
    const pkgSubs = Object.hasOwn(layers, ql) ? SUBSYSTEMS.filter((s) => s.packages.includes(ql)) : [];
    const related = [...new Set([...crateSubs.map((s) => s.id), ...pkgSubs.map((s) => s.id)])];
    return {
      kind: 'subsystem',
      subsystem: subExact,
      crate: crateSubs.length ? ql : null,
      relatedSubsystems: related.length > 1 ? related : [],
    };
  }

  // 2. Module ID (Fxx.Syy.Mzz) or PS-nnn
  const modHit = catalog.find((m) => m.id.toLowerCase() === ql || (m.ps && m.ps.toLowerCase() === ql));
  if (modHit) return { kind: 'module', module: modHit };

  // 3. Feature ID (Fxx) or slug
  const featHit = registry.features.find((f) => f.id.toLowerCase() === ql || f.slug.toLowerCase() === ql || f.title.toLowerCase() === ql);
  if (featHit) {
    const subs = SUBSYSTEMS.filter((s) => s.features.includes(featHit.id));
    const subForFeat = subs.find((s) => s.packages.includes(featHit.slug)) ?? subs[0] ?? null;
    return { kind: 'feature', feature: featHit, subsystem: subForFeat, relatedSubsystems: subs.map((s) => s.id) };
  }

  // 4. Package name (<pkg>)
  if (Object.hasOwn(layers, ql)) {
    const subs = SUBSYSTEMS.filter((s) => s.packages.includes(ql));
    return { kind: 'package', pkg: ql, subsystem: subs[0] ?? null, relatedSubsystems: subs.map((s) => s.id) };
  }

  // 5. Rust crate or app
  const crateSubs = SUBSYSTEMS.filter((s) => s.rustCrates.some((c) => c.toLowerCase() === ql));
  if (crateSubs.length) {
    const primary = crateSubs.find((s) => s.id !== 'rust-sdk') ?? crateSubs[0];
    return { kind: 'rust_crate', crate: ql, subsystem: primary, relatedSubsystems: crateSubs.map((s) => s.id) };
  }

  const appSubs = SUBSYSTEMS.filter((s) => s.apps.some((a) => a.toLowerCase() === ql));
  if (appSubs.length) return { kind: 'app', app: ql, subsystem: appSubs[0], relatedSubsystems: appSubs.map((s) => s.id) };

  // 6. Substring fallback across subsystems and modules
  const subPartial = SUBSYSTEMS.find((s) => s.id.includes(ql) || s.name.toLowerCase().includes(ql) || s.aliases.some((a) => a.toLowerCase().includes(ql)));
  if (subPartial) return { kind: 'subsystem', subsystem: subPartial };

  return null;
}

/** Looks up a feature, subsystem, module, package, crate, or app. */
export function locate({ root = DEFAULT_ROOT, query, mode = 'auto' } = {}) {
  const registry = loadRegistryIfValid(root);
  const catalog = loadModuleCatalog(root);
  const layers = loadLayers(root);
  const areas = loadOwnershipSafe(root);
  const regById = new Map(registry.modules.map((m) => [m.id, m]));
  const catById = new Map(catalog.map((m) => [m.id, m]));

  let hit;
  if (mode === 'subsystem') {
    const ql = String(query ?? '').trim().toLowerCase();
    if (!ql) throw new UsageError('--subsystem requires a value');
    const sub = SUBSYSTEMS.find((s) => s.id === ql || s.name.toLowerCase() === ql || s.aliases.some((a) => a.toLowerCase() === ql));
    hit = sub ? { kind: 'subsystem', subsystem: sub } : null;
  } else if (mode === 'feature') {
    const ql = String(query ?? '').trim().toLowerCase();
    if (!ql) throw new UsageError('--feature requires a value');
    const feat = registry.features.find((f) => f.id.toLowerCase() === ql || f.slug.toLowerCase() === ql);
    hit = feat ? { kind: 'feature', feature: feat, subsystem: SUBSYSTEMS.find((s) => s.features.includes(feat.id)) ?? null } : null;
  } else {
    hit = matchQuery(query, { registry, catalog, layers });
  }

  if (!hit) return { found: false, query };

  const sub = hit.subsystem ?? null;
  let modIds = [];
  if (hit.kind === 'module') modIds = [hit.module.id];
  else if (hit.kind === 'feature') modIds = registry.modules.filter((m) => m.feature === hit.feature.id).map((m) => m.id);
  else if (sub) {
    modIds = sub.modules.length
      ? sub.modules
      : registry.modules.filter((m) => sub.features.includes(m.feature)).map((m) => m.id);
  } else if (hit.kind === 'package') {
    modIds = catalog.filter((m) => m.code && m.code.startsWith(`packages/${hit.pkg}/`)).map((m) => m.id);
  }

  const modules = modIds.map((id) => {
    const reg = regById.get(id);
    const cat = catById.get(id);
    return {
      id,
      ps: cat?.ps ?? null,
      title: reg?.title ?? cat?.title ?? null,
      scope: reg?.scope ?? null,
      defaultState: reg?.defaultState ?? null,
      specPath: cat?.path ?? null,
      codePath: cat?.code ?? null,
      contracts: reg?.contracts ?? [],
    };
  });

  const contractSet = new Set(sub?.contracts ?? []);
  for (const m of modules) for (const c of m.contracts) contractSet.add(c);

  const specs = resolveExisting(root, [
    ...(sub?.specs ?? []),
    ...modules.map((m) => m.specPath).filter(Boolean),
  ]);
  const contracts = [...contractSet].sort(compare).map((c) => formatContractPath(root, c));
  const adrs = (sub?.adrs ?? []).map((a) => formatAdrPath(root, a));
  const tsPaths = resolveExisting(root, [
    ...(sub?.tsPaths ?? []),
    ...(hit.kind === 'package' ? [`packages/${hit.pkg}/src/index.ts`, `packages/${hit.pkg}/src`] : []),
    ...modules.map((m) => m.codePath).filter(Boolean),
  ]);
  const rawCrates = hit.kind === 'rust_crate'
    ? [...new Set([hit.crate, ...(sub?.rustCrates ?? [])])]
    : (sub?.rustCrates ?? []);
  const rustCrates = rawCrates.map((c) => {
    if (c === 'classrupted-wasm') return existsSync(join(root, 'sdk/rust/wasm')) ? 'sdk/rust/wasm' : c;
    return existsSync(join(root, `sdk/rust/crates/${c}`)) ? `sdk/rust/crates/${c}` : c;
  });

  let crateDeps = null;
  const targetCrate = hit.crate ?? null;
  if (targetCrate) {
    const graphEntry = loadRustCrateGraph(root).find((c) => c.name === targetCrate);
    if (graphEntry) crateDeps = { deps: graphEntry.deps, devDeps: graphEntry.devDeps, buildDeps: graphEntry.buildDeps, publish: graphEntry.publish };
  }

  const pkgNames = hit.kind === 'package'
    ? [...new Set([hit.pkg, ...(sub?.packages ?? [])])]
    : (sub?.packages ?? []);
  const packageLayers = Object.fromEntries(pkgNames.filter((p) => Object.hasOwn(layers, p)).map((p) => [p, layers[p]]));
  const samplePaths = [...tsPaths, ...rustCrates, ...(sub?.apps ?? []).map((a) => `apps/${a}/src`)];
  const ownershipMatches = new Set();
  for (const a of areas) {
    for (const p of samplePaths) {
      if (a.paths.some((g) => g.match.test(p) || g.match.test(`${p}/x`))) {
        ownershipMatches.add(`${a.name} (${a.status})`);
      }
    }
  }

  const relatedSubsystems = (hit.relatedSubsystems ?? []).filter((id) => !sub || id !== sub.id);

  return {
    found: true,
    query,
    matchKind: hit.kind,
    subsystem: sub ? { id: sub.id, name: sub.name } : null,
    relatedSubsystems,
    feature: hit.feature ?? (sub?.features?.length ? registry.features.filter((f) => sub.features.includes(f.id)) : null),
    packageLayers,
    ownership: [...ownershipMatches].sort(compare),
    specs,
    contracts,
    adrs,
    tsPaths,
    rustCrates,
    crateDeps,
    tests: resolveExisting(root, sub?.tests ?? []),
    commands: sub?.commands ?? (hit.kind === 'package' ? [`corepack pnpm exec vitest run packages/${hit.pkg}`] : []),
    ownerDecisions: sub?.ownerDecisions ?? [],
    modules,
  };
}

function loadRegistryIfValid(root) {
  return loadGeneratedRegistry(root);
}

/** Collects changed paths from working tree or against merge-base with --base. */
function gitChangedFiles(root, base) {
  if (base) {
    let mergeBase;
    try {
      mergeBase = git(root, ['merge-base', resolveCommit(root, base), 'HEAD']).trim();
    } catch (err) {
      if (err instanceof GitError && err.status === 1) throw new Error(`no merge base between ${base} and HEAD`);
      throw err;
    }
    const tracked = nulList(git(root, ['diff', '--name-only', '--no-renames', '--no-ext-diff', '-z', mergeBase]));
    const untracked = nulList(git(root, ['ls-files', '--others', '--exclude-standard', '-z']));
    return [...new Set([...tracked, ...untracked])].sort(compare);
  }
  const tracked = nulList(git(root, ['diff', '--name-only', '--no-renames', '--no-ext-diff', '-z', 'HEAD']));
  const untracked = nulList(git(root, ['ls-files', '--others', '--exclude-standard', '-z']));
  return [...new Set([...tracked, ...untracked])].sort(compare);
}

/** Analyzes changed files to produce affected packages, crates, ownership areas, CI matrix, and targeted commands. */
export function changedImpact({ root = DEFAULT_ROOT, files = null, base = null } = {}) {
  const rawFiles = files !== null ? files : gitChangedFiles(root, base);
  const changed = [...new Set(rawFiles.map((f) => posix.normalize(String(f).trim().replaceAll('\\', '/'))).filter((f) => f && f !== '.'))].sort(compare);

  const layers = loadLayers(root);
  const areas = loadOwnershipSafe(root);
  const packages = new Set();
  const apps = new Set();
  const rustCrates = new Set();
  let rustWasm = false;
  let rustFuzz = false;
  let rustWorkspace = false;
  let touchesSpecs = false;
  let touchesContractsOrDocs = false;
  let touchesTooling = false;
  let touchesCli = false;
  let touchesBrowserTests = false;
  let touchesVerifier = false;
  let touchesProtocol = false;
  let touchesVectors = false;
  let touchesStagedPatches = false;
  let touchesWorkflows = false;
  let touchesMoney = false;

  for (const f of changed) {
    if (f.startsWith('packages/')) {
      const pkg = f.split('/')[1];
      if (pkg) packages.add(pkg);
      if (f.startsWith('packages/commerce/src/valuation/precision') || f.startsWith('packages/commerce/test/')) touchesMoney = true;
      if (f.startsWith('packages/security/src/authz/authorization/') || f.startsWith('packages/security/scripts/')) touchesVerifier = true;
    } else if (f.startsWith('apps/')) {
      const app = f.split('/')[1];
      if (app) apps.add(app);
    } else if (f.startsWith('sdk/rust/crates/')) {
      const crate = f.split('/')[3];
      if (crate) rustCrates.add(crate);
      if (crate === 'classrupted-audit' || crate === 'classrupted-verify') touchesVerifier = true;
    } else if (f.startsWith('sdk/rust/wasm/')) {
      rustWasm = true;
    } else if (f.startsWith('sdk/rust/fuzz/')) {
      rustFuzz = true;
    } else if (f.startsWith('sdk/rust/')) {
      rustWorkspace = true;
      if (f === 'sdk/rust/Cargo.toml' || f === 'sdk/rust/Cargo.lock' || f === 'sdk/rust/rust-toolchain.toml' || f === 'sdk/rust/deny.toml') {
        touchesVerifier = true;
      }
    } else if (/^(0[1-9]|1[0-9])_/.test(f) || f === 'planning/modules.yaml') {
      touchesSpecs = true;
    } else if (f.startsWith('planning/contracts/') || f.startsWith('planning/compliance/') || f.startsWith('docs/protocol/') || f.startsWith('docs/compliance/') || f.startsWith('tools/contracts/')) {
      touchesContractsOrDocs = true;
    } else if (f.startsWith(`${STAGED_PATCHES_DIR}/`)) {
      touchesStagedPatches = true;
    } else if (f.startsWith('.github/workflows/')) {
      touchesWorkflows = true;
      touchesTooling = true;
    } else if (f.startsWith('tools/cli/') || f.startsWith('tests/cli/')) {
      touchesCli = true;
      touchesTooling = true;
    } else if (f.startsWith('tools/') || f.startsWith('tests/tooling/')) {
      touchesTooling = true;
      if (f.startsWith('tools/boundary/') || f.startsWith('tools/toolchain/')) touchesVerifier = true;
    } else if (f.startsWith('tests/browser/')) {
      touchesBrowserTests = true;
    } else if (f.startsWith('protocol/')) {
      touchesProtocol = true;
      if (f.startsWith('protocol/test-vectors/') || f.startsWith('protocol/tools/')) touchesVectors = true;
    }
  }

  const ownershipAreas = [];
  for (const a of areas) {
    const matched = changed.filter((f) => a.paths.some((g) => g.match.test(f)));
    if (matched.length) ownershipAreas.push({ name: a.name, status: a.status, files: matched });
  }

  const affectedSubsystems = SUBSYSTEMS.filter((s) =>
    s.packages.some((p) => packages.has(p))
    || s.apps.some((a) => apps.has(a))
    || s.rustCrates.some((c) => rustCrates.has(c) || (rustWasm && c === 'classrupted-wasm'))
    || (s.id === 'rust-sdk' && (rustWorkspace || rustFuzz || touchesProtocol || touchesStagedPatches))
    || (s.id === 'federation' && (touchesProtocol || touchesStagedPatches))
    || (s.id === 'parser-api' && changed.some((f) => f.includes('IP-BOUNDARY') || f.includes('check-ip-boundary')))
  ).map((s) => s.id);

  const touches = (patterns) => changed.some((f) => patterns.some((re) => re.test(f)));
  const ciPlan = {
    os: changed.length && !touches(OS_SENSITIVE_RE) ? ['ubuntu-latest'] : ['ubuntu-latest', 'windows-latest', 'macos-latest'],
    browsers: changed.length && !touches(ENGINE_SENSITIVE_RE) ? ['chromium'] : ['chromium', 'firefox', 'webkit'],
  };

  const commands = [];
  if (changed.length > 0) {
    if (packages.size || apps.size) commands.push('corepack pnpm typecheck');
    if (packages.size) {
      commands.push(`corepack pnpm exec vitest run ${[...packages].sort(compare).map((p) => `packages/${p}`).join(' ')}`);
      commands.push('corepack pnpm deps:check');
    }
    if (apps.has('relay')) commands.push('corepack pnpm exec vitest run apps/relay --maxWorkers=1');
    if (apps.has('pwa') || touchesBrowserTests) commands.push('corepack pnpm build', 'node tools/contracts/app-boundary.mjs');
    if (touchesSpecs || packages.has('platform')) commands.push('corepack pnpm spec:check', 'corepack pnpm registry:check');
    if (touchesContractsOrDocs || touchesVectors || packages.has('protocol-port') || packages.has('federation') || apps.has('pwa')) commands.push('corepack pnpm contracts:check');
    if (touchesTooling) commands.push('corepack pnpm run test:tooling');
    if (touchesStagedPatches) commands.push('node --test tests/tooling/staged-patches.test.mjs');
    if (touchesCli) commands.push('corepack pnpm run test:cli');
    if (touchesMoney) commands.push('python3 -I packages/commerce/test/check_money_vectors.py', 'node packages/commerce/test/check_money_bundle.mjs');
    if (rustWorkspace) {
      commands.push('cargo test --locked --workspace --all-features (in sdk/rust)');
    } else if (rustCrates.size) {
      const flags = [...rustCrates].sort(compare).map((c) => `-p ${c}`).join(' ');
      commands.push(`cargo test --locked ${flags} (in sdk/rust)`);
    }
    if (rustWasm) commands.push('node --test sdk/rust/wasm/tests/node-wasm.test.mjs');
    if (rustFuzz) commands.push('cargo test --locked --no-default-features --release --manifest-path sdk/rust/fuzz/Cargo.toml');
    if (rustCrates.size || rustWasm || rustWorkspace || touchesProtocol) commands.push('node protocol/tools/check-ip-boundary.mjs');
    if (touchesVectors) commands.push('bash protocol/tools/check-vector-drift.sh --regen');
    if (touchesVerifier || touchesWorkflows) commands.push('corepack pnpm toolchain:check');
    if (touchesVerifier) commands.push('node tools/boundary/check.mjs');
    commands.push('corepack pnpm run secrets:scan -- --all');
  }

  return {
    files: changed,
    affectedPackages: [...packages].sort(compare).map((p) => ({ name: `@classrup/${p}`, layer: layers[p] ?? null })),
    affectedApps: [...apps].sort(compare),
    affectedRustCrates: [...rustCrates].sort(compare),
    rustWasm,
    rustFuzz,
    rustWorkspace,
    affectedSubsystems,
    ownershipAreas,
    ciPlan,
    commands: [...new Set(commands)],
  };
}

/** Produces a compact machine-readable + human-readable repository inventory summary. */
export function repoSummary({ root = DEFAULT_ROOT } = {}) {
  const registry = loadGeneratedRegistry(root);
  const layers = loadLayers(root);
  const areas = loadOwnershipSafe(root);
  const rust = loadRustCrates(root);
  const matrix = readJsonIfExists(join(root, MATRIX_PATH));
  const vecManifest = readJsonIfExists(join(root, VECTOR_MANIFEST_PATH));

  const appsDir = join(root, 'apps');
  const apps = existsSync(appsDir)
    ? readdirSync(appsDir, { withFileTypes: true }).filter((d) => d.isDirectory()).map((d) => d.name).sort(compare)
    : [];

  const layersSummary = {};
  for (const [pkg, layer] of Object.entries(layers)) {
    const k = `L${layer}`;
    if (!layersSummary[k]) layersSummary[k] = [];
    layersSummary[k].push(pkg);
  }
  for (const k of Object.keys(layersSummary)) layersSummary[k].sort(compare);

  const compliance = matrix
    ? {
      total: matrix.entries?.length ?? 0,
      ctr: (matrix.entries ?? []).filter((e) => String(e.requirement_id).startsWith('CTR-')).length,
      div: (matrix.entries ?? []).filter((e) => String(e.requirement_id).startsWith('DIV-')).length,
      compliant: (matrix.entries ?? []).filter((e) => e.compliance_status === 'compliant').length,
    }
    : null;

  const edges = registry.modules.reduce((n, m) => n + (m.dependsOn?.length ?? 0), 0);
  const vectorCases = vecManifest?.vectors?.reduce((n, v) => n + (v.caseCount ?? v.cases ?? 0), 0) ?? null;

  return {
    registry: {
      features: registry.features.length,
      modules: registry.modules.length,
      edges,
      hash: registry.hash,
    },
    subsystems: SUBSYSTEMS.length,
    packages: {
      count: Object.keys(layers).length,
      byLayer: layersSummary,
    },
    apps,
    rust: {
      workspaceCrates: rust.crates.length,
      crates: rust.crates,
      wasm: rust.hasWasm,
      fuzz: rust.hasFuzz,
    },
    ownership: areas.map((a) => ({ name: a.name, status: a.status })),
    compliance,
    protocolVectors: vecManifest ? { files: vecManifest.vectors?.length ?? 0, cases: vectorCases } : null,
  };
}

const MD_LINK_RE = /\[[^\]]*\]\(([^)\s]+)(?:\s+"[^"]*")?\)/g;
const BACKTICK_PATH_RE = /`((?:packages|apps|tools|tests|docs|planning|protocol|sdk|\.github|0[1-9]_[A-Za-z0-9_]+|1[0-9]_[A-Za-z0-9_]+)\/[A-Za-z0-9_./-]+?)(?::(\d+)(?:-(\d+))?)?`/g;
const SKIP_TARGET_RE = /^(?:https?:|mailto:|#)|[*{}<>$]|\.\.\./;

/** Validates markdown links and backticked repo paths in the specified markdown files. */
export function checkDocLinks({ root = DEFAULT_ROOT, files = DEFAULT_LINK_DOCS } = {}) {
  const checked = [];
  const failures = [];
  const absRoot = resolve(root);

  const verifyPath = (doc, line, ref, targetAbs, lineRef, endRef) => {
    const rel = relative(absRoot, targetAbs).split('\\').join('/');
    if (rel === '' || rel.startsWith('..') || rel.split('/').includes('..')) {
      failures.push({ doc, line, ref, reason: 'path escapes repository root' });
      return;
    }
    if (!existsSync(targetAbs)) {
      failures.push({ doc, line, ref, reason: 'target does not exist' });
      return;
    }
    if (lstatSync(targetAbs).isSymbolicLink()) {
      failures.push({ doc, line, ref, reason: 'target is a symbolic link' });
      return;
    }
    if (lineRef !== null) {
      if (!statSync(targetAbs).isFile()) {
        failures.push({ doc, line, ref, reason: 'line reference on non-file' });
        return;
      }
      if (endRef !== null && endRef < lineRef) {
        failures.push({ doc, line, ref, reason: `reversed line range ${lineRef}-${endRef}` });
        return;
      }
      const txt = readFileSync(targetAbs, 'utf8');
      const len = txt.endsWith('\n') ? txt.split('\n').length - 1 : txt.split('\n').length;
      const top = endRef ?? lineRef;
      if (lineRef < 1 || top > len) {
        failures.push({ doc, line, ref, reason: `line ${top} > file length ${len}` });
      }
    }
  };

  for (const relDoc of files) {
    const absDoc = resolve(absRoot, relDoc);
    if (!existsSync(absDoc) || !statSync(absDoc).isFile()) {
      failures.push({ doc: relDoc, line: 0, ref: relDoc, reason: 'doc file does not exist' });
      continue;
    }
    checked.push(relDoc);
    const lines = readFileSync(absDoc, 'utf8').split('\n');
    const docDir = dirname(absDoc);
    lines.forEach((text, i) => {
      const lineNo = i + 1;
      for (const m of text.matchAll(MD_LINK_RE)) {
        const rawTarget = m[1];
        if (SKIP_TARGET_RE.test(rawTarget)) continue;
        const clean = rawTarget.split('#')[0];
        if (!clean) continue;
        const lineMatch = /^(.*?):(\d+)(?:-(\d+))?$/.exec(clean);
        const filePart = lineMatch ? lineMatch[1] : clean;
        const lineRef = lineMatch ? Number(lineMatch[2]) : null;
        const endRef = lineMatch && lineMatch[3] ? Number(lineMatch[3]) : null;
        verifyPath(relDoc, lineNo, rawTarget, resolve(docDir, filePart), lineRef, endRef);
      }
      for (const m of text.matchAll(BACKTICK_PATH_RE)) {
        const p = m[1];
        if (SKIP_TARGET_RE.test(p)) continue;
        const lineRef = m[2] === undefined ? null : Number(m[2]);
        const endRef = m[3] === undefined ? null : Number(m[3]);
        verifyPath(relDoc, lineNo, m[0], resolve(absRoot, p), lineRef, endRef);
      }
    });
  }

  return { ok: failures.length === 0, checked, failures };
}

function renderLocate(res) {
  if (!res.found) return [`not found: ${res.query}`];
  const out = [];
  const head = res.subsystem ? `${res.subsystem.name} (${res.subsystem.id})` : res.query;
  out.push(`${head} [${res.matchKind}]`);
  if (res.relatedSubsystems?.length) out.push(`  related subsystems: ${res.relatedSubsystems.join(', ')}`);
  if (Object.keys(res.packageLayers).length) {
    out.push(`  layers: ${Object.entries(res.packageLayers).map(([k, v]) => `${k}=L${v}`).join(', ')}`);
  }
  if (res.ownership.length) out.push(`  ownership: ${res.ownership.join(', ')}`);
  if (res.specs.length) out.push(`  specs: ${res.specs.join(', ')}`);
  if (res.contracts.length) out.push(`  contracts: ${res.contracts.join(', ')}`);
  if (res.adrs.length) out.push(`  adrs: ${res.adrs.join(', ')}`);
  if (res.tsPaths.length) out.push(`  ts: ${res.tsPaths.join(', ')}`);
  if (res.rustCrates.length) out.push(`  rust: ${res.rustCrates.join(', ')}`);
  if (res.crateDeps) {
    const depStr = res.crateDeps.deps.length ? res.crateDeps.deps.join(', ') : '(none)';
    out.push(`  crate deps: ${depStr}${res.crateDeps.devDeps.length ? ` (dev: ${res.crateDeps.devDeps.join(', ')})` : ''}`);
  }
  if (res.tests.length) out.push(`  tests: ${res.tests.join(', ')}`);
  if (res.ownerDecisions.length) out.push(`  owner decisions: ${res.ownerDecisions.join(', ')}`);
  if (res.commands.length) out.push(`  verify: ${res.commands.join(' && ')}`);
  if (res.modules.length) {
    out.push(`  modules (${res.modules.length}): ${res.modules.slice(0, 10).map((m) => `${m.id} (${m.scope})`).join(', ')}${res.modules.length > 10 ? ` +${res.modules.length - 10} more` : ''}`);
  }
  return out;
}

function renderChanged(res) {
  const out = [`${res.files.length} changed file(s)`];
  if (res.affectedPackages.length) out.push(`  packages: ${res.affectedPackages.map((p) => `${p.name}(L${p.layer ?? '?'})`).join(', ')}`);
  if (res.affectedApps.length) out.push(`  apps: ${res.affectedApps.join(', ')}`);
  if (res.affectedRustCrates.length) out.push(`  rust crates: ${res.affectedRustCrates.join(', ')}`);
  if (res.rustWorkspace) out.push('  rust workspace: sdk/rust (workspace config/docs)');
  if (res.rustWasm) out.push('  rust wasm: sdk/rust/wasm');
  if (res.rustFuzz) out.push('  rust fuzz: sdk/rust/fuzz');
  if (res.affectedSubsystems.length) out.push(`  subsystems: ${res.affectedSubsystems.join(', ')}`);
  if (res.ownershipAreas.length) out.push(`  ownership: ${res.ownershipAreas.map((a) => `${a.name}(${a.status})`).join(', ')}`);
  out.push(`  ci matrix: os=${res.ciPlan.os.join(',')} browsers=${res.ciPlan.browsers.join(',')}`);
  if (res.commands.length) {
    out.push('  recommended checks:');
    for (const c of res.commands) out.push(`    ${c}`);
  }
  return out;
}

function renderSummary(s) {
  const out = [
    `ClassRupted inventory summary`,
    `  registry: ${s.registry.features} features, ${s.registry.modules} modules, ${s.registry.edges} edges (${s.registry.hash ?? 'no hash'})`,
    `  subsystems: ${s.subsystems} indexed`,
    `  packages: ${s.packages.count} (${Object.entries(s.packages.byLayer).map(([l, ps]) => `${l}: ${ps.join(',')}`).join(' | ')})`,
    `  apps: ${s.apps.join(', ')}`,
    `  rust: ${s.rust.workspaceCrates} workspace crates${s.rust.wasm ? ' + wasm' : ''}${s.rust.fuzz ? ' + fuzz' : ''}`,
    `  ownership: ${s.ownership.map((a) => `${a.name}(${a.status})`).join(', ')}`,
  ];
  if (s.compliance) out.push(`  compliance matrix: ${s.compliance.total} entries (${s.compliance.ctr} CTR, ${s.compliance.div} DIV, ${s.compliance.compliant} compliant)`);
  if (s.protocolVectors) out.push(`  protocol vectors: ${s.protocolVectors.files} files, ${s.protocolVectors.cases} cases`);
  return out;
}

function renderGraph(g) {
  const out = [
    `ClassRupted dependency & boundary graph`,
    `  Rust crates (${g.rust.crateCount}):`,
  ];
  for (const c of g.rust.crates) {
    const deps = c.deps.length ? c.deps.join(', ') : '(none)';
    const dev = c.devDeps.length ? ` [dev: ${c.devDeps.join(', ')}]` : '';
    const pub = c.publish === false ? ' [publish=false]' : '';
    out.push(`    ${c.name} (${c.kind})${pub} -> ${deps}${dev}`);
  }
  out.push(`  TypeScript packages (${g.typescript.packageCount}):`);
  for (const p of g.typescript.packages) {
    out.push(`    L${p.layer} ${p.name} -> ${p.deps.length ? p.deps.join(', ') : '(none)'}`);
  }
  out.push(`  Hard boundaries:`);
  out.push(`    CRP-IP-001: ${g.boundaries.parserApi.crate} -> [${g.boundaries.parserApi.allowedDeps.join(', ')}] only; forbidden in [${g.boundaries.parserApi.forbiddenConsumers.join(', ')}]`);
  if (g.boundaries.verifier) {
    out.push(`    Verifier isolation: forbidden [${g.boundaries.verifier.forbidden.join(', ')}]`);
  }
  if (g.stagedOwnerPatches.length) {
    out.push(`  Staged owner-decision patches (${g.stagedOwnerPatches.length}): ${g.stagedOwnerPatches.map((p) => p.split('/').pop()).join(', ')}`);
  }
  return out;
}

function main(argv) {
  const rest = [...argv];
  let positional;
  if (rest[0] && !rest[0].startsWith('--')) positional = rest.shift();
  const { root, flags, values } = parseArgs(rest, {
    flags: ['json', 'changed', 'summary', 'graph', 'check-links'],
    values: ['subsystem', 'feature', 'files', 'base'],
    fallback: process.cwd(),
  });
  const json = flags.has('json');
  const modes = [flags.has('summary'), flags.has('graph'), flags.has('changed'), flags.has('check-links'), values.has('files') && !flags.has('check-links'), values.has('subsystem'), values.has('feature'), Boolean(positional)].filter(Boolean);
  if (modes.length > 1) throw new UsageError('specify only one query mode (--summary, --graph, --changed, --files, --check-links, --subsystem, --feature, or <query>)');
  if (modes.length === 0) throw new UsageError('expected <query>, --subsystem, --feature, --changed, --files, --summary, --graph, or --check-links');

  if (flags.has('summary')) {
    const res = repoSummary({ root });
    console.log(json ? JSON.stringify(res, null, 2) : renderSummary(res).join('\n'));
    return 0;
  }

  if (flags.has('graph')) {
    const res = dependencyGraph({ root });
    console.log(json ? JSON.stringify(res, null, 2) : renderGraph(res).join('\n'));
    return 0;
  }

  if (flags.has('check-links')) {
    const files = values.has('files')
      ? values.get('files').split(',').map((s) => s.trim()).filter(Boolean)
      : DEFAULT_LINK_DOCS;
    if (!files.length) throw new UsageError('--files requires at least one path');
    const res = checkDocLinks({ root, files });
    if (json) {
      console.log(JSON.stringify(res, null, 2));
    } else {
      console.log(`${res.ok ? 'PASS' : 'FAIL'} check-links: checked ${res.checked.length} doc(s), ${res.failures.length} failure(s)`);
      for (const f of res.failures) console.log(`  ${f.doc}:${f.line} ${f.ref} -> ${f.reason}`);
    }
    return res.ok ? 0 : 1;
  }

  if (flags.has('changed') || values.has('files')) {
    const files = values.has('files')
      ? values.get('files').split(',').map((s) => s.trim()).filter(Boolean)
      : null;
    if (values.has('files') && !files.length) throw new UsageError('--files requires at least one path');
    const res = changedImpact({ root, files, base: values.get('base') ?? null });
    console.log(json ? JSON.stringify(res, null, 2) : renderChanged(res).join('\n'));
    return 0;
  }

  const mode = values.has('subsystem') ? 'subsystem' : values.has('feature') ? 'feature' : 'auto';
  const query = values.get('subsystem') ?? values.get('feature') ?? positional;
  const res = locate({ root, query, mode });
  console.log(json ? JSON.stringify(res, null, 2) : renderLocate(res).join('\n'));
  return res.found ? 0 : 1;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  process.exitCode = runTool(main, process.argv.slice(2));
}
