// CTR-IOX-001 IOX-1: the full classrup-export/v1 bundle of the open vault. Loaded only when the user asks for it.
// Each module index registers its export sections when imported; a missing or uncovered one fails the whole export.
import { dataExport } from '../../../packages/privacy/src/index.ts';
import '../../../packages/bazaar/src/index.ts';
import '../../../packages/blindmatch/src/index.ts';
import '../../../packages/commerce/src/index.ts';
import '../../../packages/comms/src/index.ts';
import '../../../packages/discovery/src/index.ts';
import '../../../packages/identity/src/index.ts';
import '../../../packages/moderation/src/index.ts';
import '../../../packages/mutiny/src/index.ts';
import '../../../packages/notify/src/index.ts';
import { encodeBase64url } from '../../../packages/security/src/index.ts';
import type { UnlockedVault } from '../../../packages/vault/src/index.ts';
import { blockedOwnersRepo } from './barter-runtime.ts';
import { outboundRepo, statementChainRepo } from './market-statements.ts';
import { UiError } from './ui-error.ts';

/** The app's own record types, which no domain module can register. */
const appSection = dataExport.recordSection({ name: 'pwa.statements', moduleId: 'F15.S01.M01', records: [
  { repo: outboundRepo, schema: 'classrup.pwa.outbound_statement/v1', class: 'P2', opaque: ['envelope'] },
  { repo: statementChainRepo, schema: 'classrup.pwa.statement_chain/v1', class: 'P2' },
  { repo: blockedOwnersRepo, schema: 'classrup.pwa.blocked_owners/v1', class: 'P3' },
], excluded: { 'pwa.audit_pepper': 'secret audit pseudonym key' } });

export async function buildUserExport(session: Pick<UnlockedVault, 'principal' | 'identity' | 'storage'>): Promise<string> {
  const failed = () => new UiError('error.privacy_export_section_failed', { retryable: true });
  const sections = await dataExport.userExportSections({ storage: session.storage, tenantId: session.principal, additional: [appSection] });
  if (!sections.ok) throw failed();
  const bundle = await dataExport.buildExportBundle(sections.value, { tenantId: session.principal, accountId: session.principal,
    signer: { principal: session.principal, sign: async (bytes) => encodeBase64url(await session.identity.sign(bytes as Uint8Array<ArrayBuffer>)) } });
  if (!bundle.ok) throw failed();
  return bundle.value.text;
}
