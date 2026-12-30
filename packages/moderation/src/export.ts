// F10.S01.M03 export sections of moderation (CTR-IOX-001 IOX-5): what is recorded about the owner and what the owner
// authored. Also registers the governance section, which cannot register itself (same layer as privacy).
import { governanceExports } from '@classrup/governance';
import { dataExport } from '@classrup/privacy';
import { accountLimitRepo } from './antifraud/limits/index.ts';
import { riskAssessmentRepo, riskPrincipalCreatedRepo } from './antifraud/risk/index.ts';
import { signalRepo, signalRollupRepo } from './antifraud/signals/index.ts';
import { spamFoldedRepo } from './policy/spam/index.ts';

type Data = Record<string, unknown>;
const about = (field: string) => (data: Data, { ownerDid }: { ownerDid: string }): boolean => data[field] === ownerDid;

const section = dataExport.recordSection;

export const moderationExportSections = [
  section({ name: 'moderation.signals', moduleId: 'F12.S03.M02', records: [
    { repo: signalRepo, schema: 'classrup.moderation.signal/v1', class: 'P2',
      mine: (data, { ownerDid }) => data['subjectKey'] === ownerDid || data['authorKey'] === ownerDid,
      // A signal about the owner written by someone else keeps its effect, not its author or their words.
      project: (data, { ownerDid }) => {
        if (data['authorKey'] === ownerDid) return data;
        const { authorKey: _author, reason: _reason, sourceKey: _key, sourceEventId: _event, evidenceRef: _ref, ...rest } = data;
        return rest;
      } },
    { repo: signalRollupRepo, schema: 'classrup.moderation.signal_rollup/v1', class: 'P2', mine: about('subjectKey') },
  ] }),
  section({ name: 'moderation.risk', moduleId: 'F12.S03.M01', records: [
    { repo: riskAssessmentRepo, schema: 'classrup.moderation.riskassessment/v1', class: 'P2', mine: about('subjectRef') },
    { repo: riskPrincipalCreatedRepo, schema: 'classrup.moderation.principal_created/v1', class: 'P2', mine: about('principalKey') },
  ], excluded: { 'moderation.risk_hysteresis': 'derived scoring state', 'moderation.risk_first_seen': 'salted hashes of peers', 'moderation.risk_pending': 'work queue' } }),
  section({ name: 'moderation.folded', moduleId: 'F12.S02.M02', records: [{ repo: spamFoldedRepo, schema: 'classrup.moderation.spam_folded/v1', class: 'P3', mine: about('ownerKey') }],
    excluded: { 'moderation.spam_fingerprint': "hashes of other users' content", 'moderation.spam_key_obs': 'hashed observations of peers' } }),
  section({ name: 'moderation.limits', moduleId: 'F12.S03.M04', records: [{ repo: accountLimitRepo, schema: 'classrup.moderation.accountlimit/v1', class: 'P2', mine: about('subjectKey') }] }),
  // The rate and relay-side moderation modules keep service policy, encrypted evidence, or relay case state.
  { name: 'moderation.rate', moduleId: 'F12.S03.M03', recordTypes: [], excluded: {
    'moderation.ratepolicy': 'service policy configuration',
    'moderation.action': 'relay moderation enforcement action ledger',
    'moderation.action_quarantine': 'rejected inbound enforcement statements',
    'moderation.advisory_subscription': 'local advisory feed subscription settings',
    'moderation.appeal': 'moderation appeal case record',
    'moderation.appeal_action_meta': 'derived appeal linkage metadata',
    'moderation.appeal_quarantine': 'rejected inbound appeal statements',
    'moderation.case': 'relay moderation case queue',
    'moderation.evidence_access': 'relay moderator evidence access audit log',
    'moderation.evidence_blob': 'encrypted reporter-disclosed evidence blob (PRV-9)',
    'moderation.evidence_preview': 'ephemeral pre-consent disclosure preview',
    'moderation.evidence_snapshot': 'relay moderation evidence snapshot metadata',
    'moderation.key': 'relay moderation sealing key registry',
    'moderation.local_hide': 'private local hide list (P3)',
    'moderation.policy_gov_draft': 'governance-proposed abuse policy draft',
    'moderation.policy_review': 'relay abuse policy review queue',
    'moderation.policy_rule': 'published relay abuse policy rulebook',
    'moderation.report': 'content flag / moderation report record',
    'moderation.report_quarantine': 'rejected inbound report statements',
    'moderation.counted_completion': 'relay-local account-limit completion dedupe and pair cooldown ledger',
  } },
];

moderationExportSections.forEach(dataExport.registerExportSection);
governanceExports.map(dataExport.recordSection).forEach(dataExport.registerExportSection);
