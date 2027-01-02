// F10.S01.M03 export section of governance (CTR-IOX-001 IOX-5): the owner's policy choices and the policy records the
// owner published. Plain data: governance shares a layer with privacy, so moderation registers it.
import { categoryRepo, packRepo as taxonomyPackRepo, stagedRepo, stateRepo as taxonomyStateRepo, trustRepo as taxonomyTrustRepo } from './policy/goods/index.ts';
import { profileRepo, selectionRepo } from './policy/jurisdictions/index.ts';
import { packRepo as rulePackRepo, ruleRepo, trustRepo as ruleTrustRepo } from './policy/prohibited/index.ts';

// Cached public policy from other publishers is reference data, not the owner's.
const published = (data: Record<string, unknown>, { ownerDid }: { ownerDid: string }): boolean => data['publisherId'] === ownerDid;

export const governanceExports = [
  { name: 'governance.profile_selection', moduleId: 'F18.S01.M01', records: [
    { repo: selectionRepo, schema: 'classrup.governance.profile_selection/v1', class: 'P3' as const },
  ] },
  { name: 'governance.policy', moduleId: 'F18.S01.M01', records: [
    { repo: taxonomyTrustRepo, schema: 'classrup.governance.taxonomy_trust/v1', class: 'P3' as const },
    { repo: ruleTrustRepo, schema: 'classrup.governance.rule_trust/v1', class: 'P3' as const },
    { repo: taxonomyStateRepo, schema: 'classrup.governance.taxonomy_state/v1', class: 'P3' as const },
    { repo: profileRepo, schema: 'classrup.governance.jurisdiction_profile/v1', class: 'P0' as const, mine: published },
    { repo: categoryRepo, schema: 'classrup.governance.category/v1', class: 'P0' as const, mine: published },
    { repo: stagedRepo, schema: 'classrup.governance.category_staged/v1', class: 'P3' as const, mine: published },
    { repo: taxonomyPackRepo, schema: 'classrup.governance.taxonomy_pack/v1', class: 'P0' as const, opaque: ['envelope'], mine: published },
    { repo: ruleRepo, schema: 'classrup.governance.prohibited_rule/v1', class: 'P0' as const, mine: published },
    { repo: rulePackRepo, schema: 'classrup.governance.rule_pack/v1', class: 'P0' as const, opaque: ['envelope'], mine: published },
  ], excluded: {
    'governance.jurisdiction_decision_history': 'public decision cache',
    'governance.jurisdiction_pending': 'inbound public statements awaiting a decision',
    'governance.jurisdiction_relay': 'relay-side public cache',
    'governance.jurisdiction_relay_log': 'relay rate counter',
    'governance.rule_state': 'apply counter',
    'governance.rule_relay': 'relay-side public rule pack cache',
    'governance.rule_relay_log': 'relay rule pack rate counter',
    'governance.taxonomy_relay': 'relay-side public taxonomy pack cache',
    'governance.taxonomy_relay_log': 'relay taxonomy pack rate counter',
    'governance.policy_proposal': 'public policy proposal mirror',
    'governance.policy_comment': 'community policy comment mirror',
    'governance.policy_cosign': 'public policy co-signature cache',
    'governance.authority_list': 'public publisher authority list mirror',
    'governance.trusted_publisher': 'local owner publisher trust list',
    'governance.pending_statement': 'inbound public statements awaiting owner action',
    'governance.community_relay_statement': 'relay-side public governance statement cache',
    'governance.community_relay_log': 'relay community governance rate counter',
    'governance.community_deletion_pause': 'reversible local deletion pause flag',
    'governance.transparency_report': 'public transparency report mirror',
    'governance.transparency_counter': 'relay-local operational transparency counter',
    'governance.transparency_checkpoint': 'relay-local hourly processing checkpoint',
    'governance.transparency_snapshot': 'operator imported counter snapshot cache',
    'governance.transparency_relay_log': 'relay transparency rate counter',
  } },
];
