// F12.S02.M03 (PS-095) Community & hosting policy rules: versioned immutable rules with stable IDs,
// 14-day restrictive notice period, relay-signed policy statements, in-process citability checks,
// and relay-scope governance integration (F18.S01.M02 & F18.S02.M01).
import {
  appError, boundedString, defineCommand, defineErrors, defineEvent, defineMachine, defineQuery, defineRepo,
  defineSubscriber, decodableDid, err, ok, timestamp, uuidv7String, z,
  type AppError, type CommandContext, type ConsumerContext, type MetricsRegistry, type ReadScope, type Result,
  type StoredRecord, type WriteScope,
} from '@classrup/kernel';
import {
  decodeBase64url, ed25519VerifyStrict, encodeBase64url, jcs, publicKeyFromDid, sha256, sha256Base64url,
  type StatementSigner,
} from '@classrup/security';
import { prohibited } from '@classrup/governance';

export const POLICY_ABUSE_MODULE = 'F12.S02.M03';
export const POLICY_STATEMENT_TYPE = 'classrup.moderation.policy/v1';

const DAY_MS = 86_400_000;
export const RESTRICTIVE_NOTICE_MS = 14 * DAY_MS;
const encoder = new TextEncoder();

export const policyRuleErrors = defineErrors({
  MODERATION_POLICY_NOTICE_TOO_SHORT: { status: 422, retryable: false },
  MODERATION_POLICY_RETIRED: { status: 409, retryable: false },
});

export const POLICY_FAMILIES = [
  'spam',
  'fraud',
  'prohibited_goods',
  'harassment',
  'hate',
  'sexual_content',
  'violence',
  'privacy',
  'impersonation',
  'counterfeit',
  'minor_safety',
  'platform_manipulation',
] as const;
export type PolicyFamily = (typeof POLICY_FAMILIES)[number];

export const POLICY_SEVERITIES = ['low', 'medium', 'high', 'imminent_harm'] as const;
export type PolicySeverity = (typeof POLICY_SEVERITIES)[number];

export const SEVERITY_RANK: Readonly<Record<PolicySeverity, number>> = Object.freeze({
  low: 0,
  medium: 1,
  high: 2,
  imminent_harm: 3,
});

export const POLICY_ACTION_KINDS = [
  'warn',
  'remove_from_index',
  'restrict_feature',
  'suspend_relay_access',
] as const;
export type PolicyActionKind = (typeof POLICY_ACTION_KINDS)[number];

export const POLICY_CHANGE_TYPES = ['initial', 'restrictive', 'non_restrictive'] as const;
export type PolicyChangeType = (typeof POLICY_CHANGE_TYPES)[number];

export const RULE_ID_RE = /^POL-[A-Z]+-[0-9]{3}$/;
export const RULE_REF_RE = /^POL-[A-Z]+-[0-9]{3}@[1-9][0-9]*$/;
const PROHIBITED_RULE_KEY_RE = /^[a-z0-9_]{3,40}$/;
const LOCALE_RE = /^[a-z]{2,3}(?:-[A-Za-z0-9]{2,8})*$/;

const FAMILY_CODE: Readonly<Record<PolicyFamily, string>> = Object.freeze({
  spam: 'SPAM',
  fraud: 'FRAUD',
  prohibited_goods: 'PROH',
  harassment: 'HARASS',
  hate: 'HATE',
  sexual_content: 'SEXUAL',
  violence: 'VIOLENCE',
  privacy: 'PRIVACY',
  impersonation: 'IMPERSON',
  counterfeit: 'COUNTERFEIT',
  minor_safety: 'MINOR',
  platform_manipulation: 'MANIP',
});

// ---------------------------------------------------------------------------------------------- state machines

export type PolicyRuleStatus = 'draft' | 'published' | 'retired';
export type PolicyRuleEvent = 'publish' | 'retire';
export const policyRuleMachine = defineMachine<PolicyRuleStatus, PolicyRuleEvent>({
  initial: 'draft',
  terminal: ['retired'],
  transitions: [
    { from: 'draft', to: 'published', on: 'publish' },
    { from: 'published', to: 'retired', on: 'retire' },
    { from: 'draft', to: 'retired', on: 'retire' },
  ],
});

export type PolicyInForceState = 'scheduled' | 'in_force' | 'superseded';
export type PolicyInForceEvent = 'activate' | 'supersede' | 'retire';
export const policyInForceMachine = defineMachine<PolicyInForceState, PolicyInForceEvent>({
  initial: 'scheduled',
  terminal: ['superseded'],
  transitions: [
    { from: 'scheduled', to: 'in_force', on: 'activate' },
    { from: 'in_force', to: 'superseded', on: 'supersede' },
    { from: 'in_force', to: 'superseded', on: 'retire' },
    { from: 'scheduled', to: 'superseded', on: 'retire' },
  ],
});

export type CitableInForceState = 'scheduled' | 'in_force' | 'superseded' | 'retired' | 'unknown';

// ---------------------------------------------------------------------------------------------- schemas & repos

export const policyLocaleTextSchema = z.strictObject({
  title: boundedString({ min: 1, max: 120 }),
  summary: boundedString({ min: 1, max: 400 }),
  body: boundedString({ min: 1, max: 4000 }),
});
export type PolicyLocaleText = z.output<typeof policyLocaleTextSchema>;

export const policyTextsSchema = z.record(z.string().regex(LOCALE_RE), policyLocaleTextSchema)
  .refine((t) => Object.keys(t).length >= 1 && Object.keys(t).length <= 32, {
    params: { code: 'LOCALE_REQUIRED' },
  });

export const prohibitedRuleRefSchema = z.strictObject({
  publisherId: decodableDid(),
  ruleKey: z.string().regex(PROHIBITED_RULE_KEY_RE),
  ruleId: uuidv7String().optional(),
});
export type ProhibitedRuleRef = z.output<typeof prohibitedRuleRefSchema>;

export const governanceRefSchema = z.strictObject({
  proposalId: z.string().min(1).max(128),
  publisherId: decodableDid(),
  proposalStatementCid: z.string().min(1).max(200),
  decisionCid: z.string().min(1).max(200),
  changeDigest: z.string().min(1).max(128),
});
export type GovernanceRef = z.output<typeof governanceRefSchema>;

export const policyStatementSchema = z.strictObject({
  v: z.literal(1),
  type: z.literal(POLICY_STATEMENT_TYPE),
  relayId: decodableDid(),
  ruleId: z.string().regex(RULE_ID_RE),
  version: z.int().min(1),
  family: z.enum(POLICY_FAMILIES),
  severity: z.enum(POLICY_SEVERITIES),
  allowedActions: z.array(z.enum(POLICY_ACTION_KINDS)).min(1).max(4),
  changeType: z.enum(POLICY_CHANGE_TYPES),
  texts: policyTextsSchema,
  prohibitedRuleRef: prohibitedRuleRefSchema.optional(),
  changelog: boundedString({ min: 10, max: 1000 }),
  publishedAt: timestamp(),
  effectiveAt: timestamp(),
  retiredAt: timestamp().optional(),
  retireReason: boundedString({ min: 1, max: 500 }).optional(),
  cid: z.string().min(1).max(200),
  sig: z.string().min(1).max(200),
});
export type PolicyStatement = z.output<typeof policyStatementSchema>;

export const policyRuleSchema = z.strictObject({
  tenantId: z.string().min(1).max(128),
  ruleId: z.string().regex(RULE_ID_RE),
  version: z.int().min(1),
  family: z.enum(POLICY_FAMILIES),
  severity: z.enum(POLICY_SEVERITIES),
  allowedActions: z.array(z.enum(POLICY_ACTION_KINDS)).min(1).max(4),
  changeType: z.enum(POLICY_CHANGE_TYPES),
  texts: policyTextsSchema,
  prohibitedRuleRef: prohibitedRuleRefSchema.optional(),
  governanceRef: governanceRefSchema.optional(),
  changelog: boundedString({ min: 10, max: 1000 }),
  publishedAt: timestamp().optional(),
  effectiveAt: timestamp(),
  retiredAt: timestamp().optional(),
  retireReason: boundedString({ min: 1, max: 500 }).optional(),
  status: z.enum(['draft', 'published', 'retired']),
  statementCid: z.string().min(1).max(200).optional(),
  statement: policyStatementSchema.optional(),
  createdAt: timestamp(),
  updatedAt: timestamp(),
});
export type PolicyRuleRecord = z.output<typeof policyRuleSchema>;

export const policyRuleRepo = defineRepo({
  type: 'moderation.policy_rule',
  schema: policyRuleSchema,
  indexes: {
    ruleId: (d) => d.ruleId,
    ruleVersion: (d) => `${d.ruleId}@${d.version}`,
    family: (d) => d.family,
    status: (d) => d.status,
  },
});

export const policyReviewSchema = z.strictObject({
  tenantId: z.string().min(1).max(128),
  ruleId: z.string().regex(RULE_ID_RE),
  version: z.int().min(1),
  flag: z.enum(['prohibited_rule_changed', 'governance_conflicted']),
  prohibitedRefStatus: z.enum(['active', 'retired']).optional(),
  sourceEventId: z.string().min(1).max(128),
  flaggedAt: timestamp(),
});
export type PolicyReviewRecord = z.output<typeof policyReviewSchema>;

export const policyReviewRepo = defineRepo({
  type: 'moderation.policy_review',
  schema: policyReviewSchema,
  indexes: {
    ruleVersion: (d) => `${d.ruleId}@${d.version}`,
    flag: (d) => d.flag,
  },
});

export const policyGovDraftSchema = z.strictObject({
  tenantId: z.string().min(1).max(128),
  decisionCid: z.string().min(1).max(200),
  proposalId: z.string().min(1).max(128),
  ruleId: z.string().regex(RULE_ID_RE),
  policyRuleId: z.string().min(1).max(128),
});
export type PolicyGovDraftRecord = z.output<typeof policyGovDraftSchema>;

export const policyGovDraftRepo = defineRepo({
  type: 'moderation.policy_gov_draft',
  schema: policyGovDraftSchema,
  indexes: {
    decisionRule: (d) => `${d.decisionCid}\u0001${d.ruleId}`,
    proposalId: (d) => d.proposalId,
  },
});

// ---------------------------------------------------------------------------------------------- events

export const policyPublishedPayloadSchema = z.strictObject({
  ruleId: z.string().regex(RULE_ID_RE),
  version: z.int().min(1),
  family: z.enum(POLICY_FAMILIES),
  severity: z.enum(POLICY_SEVERITIES),
  changeType: z.enum(POLICY_CHANGE_TYPES),
  effectiveAt: timestamp(),
  statementCid: z.string().min(1).max(200),
  changelog: boundedString({ min: 10, max: 1000 }),
});
export type PolicyPublishedPayload = z.output<typeof policyPublishedPayloadSchema>;

export const policyPublishedEvent = defineEvent('moderation.policy.published', 1, 'P0', policyPublishedPayloadSchema);

// Consumed governance event views (F18.S02.M01 & F18.S01.M02)
const policyProposalDecidedView = defineEvent('governance.policy_proposal.decided', 1, 'P0', z.object({
  scope: z.string().optional(),
  targetType: z.string(),
  outcome: z.enum(['approved', 'rejected', 'conflicted']),
  proposalId: z.string().min(1),
  publisherId: z.string().min(1),
  targetRefs: z.array(z.string()).max(50).optional(),
  proposedChange: z.record(z.string(), z.unknown()).optional(),
  proposedChangeCid: z.string().optional(),
  changeDigest: z.string().min(1),
  proposalStatementCid: z.string().min(1),
  decisionCid: z.string().min(1),
  changelogEntry: z.string().optional(),
}));

const prohibitedRuleChangedView = defineEvent('governance.prohibited_rule.changed', 1, 'P0', z.object({
  scope: z.string().optional(),
  publisherId: z.string().min(1),
  ruleKey: z.string().min(1),
  ruleId: z.string().optional(),
  change: z.enum(['activated', 'retired', 'emergency_expired']),
}));

// ---------------------------------------------------------------------------------------------- seed rule families (12)

export interface SeedPolicyRule {
  readonly ruleId: string;
  readonly family: PolicyFamily;
  readonly severity: PolicySeverity;
  readonly allowedActions: readonly PolicyActionKind[];
  readonly texts: Readonly<Record<string, PolicyLocaleText>>;
  readonly changelog: string;
}

export const SEED_POLICY_RULES: readonly SeedPolicyRule[] = Object.freeze([
  {
    ruleId: 'POL-SPAM-001',
    family: 'spam',
    severity: 'low',
    allowedActions: ['warn', 'remove_from_index', 'restrict_feature'],
    texts: { en: { title: 'Spam and repetitive posting', summary: 'No bulk, duplicate, or automated promotional listings.', body: 'Listings and replies must be genuine local offers. Repetitive posting, keyword stuffing, or unsolicited bulk messages may be removed from this relay index or temporarily rate-restricted.' } },
    changelog: 'Initial adoption of community spam policy.',
  },
  {
    ruleId: 'POL-FRAUD-001',
    family: 'fraud',
    severity: 'high',
    allowedActions: ['warn', 'remove_from_index', 'restrict_feature', 'suspend_relay_access'],
    texts: { en: { title: 'Fraud and deceptive listings', summary: 'No scams, advance-fee schemes, or deceptive offers.', body: 'Deceptive listings, bait-and-switch offers, advance-fee schemes, or attempts to defraud counterparties are prohibited on this relay.' } },
    changelog: 'Initial adoption of community fraud policy.',
  },
  {
    ruleId: 'POL-PROH-001',
    family: 'prohibited_goods',
    severity: 'high',
    allowedActions: ['remove_from_index', 'restrict_feature', 'suspend_relay_access'],
    texts: { en: { title: 'Prohibited items and services', summary: 'Items prohibited by the relay applied prohibited-goods pack are not indexed.', body: 'Listings for items restricted under this relay applied prohibited-goods policy pack are removed from the relay index.' } },
    changelog: 'Initial adoption of prohibited goods policy.',
  },
  {
    ruleId: 'POL-HARASS-001',
    family: 'harassment',
    severity: 'medium',
    allowedActions: ['warn', 'remove_from_index', 'restrict_feature', 'suspend_relay_access'],
    texts: { en: { title: 'Harassment and targeted abuse', summary: 'No targeted harassment, stalking, or intimidation.', body: 'Repeated unwanted contact, targeted insults, intimidation, or stalking directed at any member is prohibited on this relay.' } },
    changelog: 'Initial adoption of community harassment policy.',
  },
  {
    ruleId: 'POL-HATE-001',
    family: 'hate',
    severity: 'high',
    allowedActions: ['warn', 'remove_from_index', 'restrict_feature', 'suspend_relay_access'],
    texts: { en: { title: 'Hateful content', summary: 'No slurs, dehumanization, or promotion of hatred.', body: 'Content promoting hatred, discrimination, or violence against protected groups is not indexed by this relay.' } },
    changelog: 'Initial adoption of community hate-speech policy.',
  },
  {
    ruleId: 'POL-SEXUAL-001',
    family: 'sexual_content',
    severity: 'medium',
    allowedActions: ['warn', 'remove_from_index', 'restrict_feature', 'suspend_relay_access'],
    texts: { en: { title: 'Non-consensual or explicit sexual content', summary: 'No sexually explicit listings or non-consensual sexual content.', body: 'Sexually explicit listings, adult solicitation, and any non-consensual sexual material are prohibited on this relay.' } },
    changelog: 'Initial adoption of sexual content policy.',
  },
  {
    ruleId: 'POL-VIOLENCE-001',
    family: 'violence',
    severity: 'imminent_harm',
    allowedActions: ['remove_from_index', 'restrict_feature', 'suspend_relay_access'],
    texts: { en: { title: 'Threats and incitement to violence', summary: 'No credible threats of physical harm or violent incitement.', body: 'Credible threats of violence, instructions for violent harm, or incitement to physical attack are subject to immediate removal and relay suspension.' } },
    changelog: 'Initial adoption of violence and imminent-harm policy.',
  },
  {
    ruleId: 'POL-PRIVACY-001',
    family: 'privacy',
    severity: 'high',
    allowedActions: ['warn', 'remove_from_index', 'restrict_feature', 'suspend_relay_access'],
    texts: { en: { title: 'Personal data disclosure (doxxing)', summary: 'No publishing private addresses, phone numbers, or personal records of others.', body: 'Publishing another person private contact details, home address, or sensitive records without consent is prohibited on this relay.' } },
    changelog: 'Initial adoption of privacy protection policy.',
  },
  {
    ruleId: 'POL-IMPERSON-001',
    family: 'impersonation',
    severity: 'medium',
    allowedActions: ['warn', 'remove_from_index', 'restrict_feature', 'suspend_relay_access'],
    texts: { en: { title: 'Deceptive impersonation', summary: 'No posing as another member, business, or relay operator.', body: 'Impersonating another member, organization, or relay moderator in a way intended to mislead counterparties is prohibited.' } },
    changelog: 'Initial adoption of impersonation policy.',
  },
  {
    ruleId: 'POL-COUNTERFEIT-001',
    family: 'counterfeit',
    severity: 'medium',
    allowedActions: ['warn', 'remove_from_index', 'restrict_feature', 'suspend_relay_access'],
    texts: { en: { title: 'Counterfeit goods', summary: 'No counterfeit items misrepresented as authentic.', body: 'Selling counterfeit goods misrepresented as authentic branded products is prohibited on this relay.' } },
    changelog: 'Initial adoption of counterfeit goods policy.',
  },
  {
    ruleId: 'POL-MINOR-001',
    family: 'minor_safety',
    severity: 'imminent_harm',
    allowedActions: ['remove_from_index', 'suspend_relay_access'],
    texts: { en: { title: 'Child and minor safety', summary: 'Zero tolerance for exploitation or endangerment of minors.', body: 'Any content exploiting, grooming, or endangering minors is subject to immediate removal from this relay index and permanent relay access suspension.' } },
    changelog: 'Initial adoption of minor safety policy.',
  },
  {
    ruleId: 'POL-MANIP-001',
    family: 'platform_manipulation',
    severity: 'high',
    allowedActions: ['warn', 'remove_from_index', 'restrict_feature', 'suspend_relay_access'],
    texts: { en: { title: 'Platform and auction manipulation', summary: 'No shill bidding, sybil brigading, or reputation farming.', body: 'Coordinated shill bidding, artificial reputation inflation, or multi-account manipulation of auctions or moderation queues is prohibited on this relay.' } },
    changelog: 'Initial adoption of platform manipulation policy.',
  },
]);

// ---------------------------------------------------------------------------------------------- crypto & helpers

const HEX_CHARS: readonly string[] = Array.from({ length: 256 }, (_, i) => i.toString(16).padStart(2, '0'));

function bytesToHex(bytes: Uint8Array): string {
  let out = '';
  for (let i = 0; i < bytes.length; i++) out += HEX_CHARS[bytes[i] ?? 0];
  return out;
}

function computeContentCid(value: Record<string, unknown>): string {
  return `sha256-${sha256Base64url(encoder.encode(jcs(value)))}`;
}

function computeHexDigest(value: unknown): string {
  return bytesToHex(sha256(encoder.encode(jcs(value))));
}

function omitUndefined<T extends object>(o: T): T {
  return Object.fromEntries(Object.entries(o).filter(([, v]) => v !== undefined)) as T;
}

function dedupeActions(actions: readonly PolicyActionKind[]): PolicyActionKind[] {
  return [...new Set(actions)];
}

function collectAllRules(tx: ReadScope): StoredRecord<PolicyRuleRecord>[] {
  const out: StoredRecord<PolicyRuleRecord>[] = [];
  let cursor: string | undefined;
  do {
    const page = tx.repo(policyRuleRepo).query({ limit: 500, ...(cursor ? { cursor } : {}) });
    if (!page.ok) break;
    out.push(...page.value.items);
    cursor = page.value.nextCursor;
  } while (cursor);
  return out;
}

function collectRuleVersions(tx: ReadScope, ruleId: string): StoredRecord<PolicyRuleRecord>[] {
  const out: StoredRecord<PolicyRuleRecord>[] = [];
  let cursor: string | undefined;
  do {
    const page = tx.repo(policyRuleRepo).query({ where: { ruleId }, limit: 500, ...(cursor ? { cursor } : {}) });
    if (!page.ok) break;
    out.push(...page.value.items);
    cursor = page.value.nextCursor;
  } while (cursor);
  return out.sort((a, b) => a.data.version - b.data.version);
}

/** Derives the in-force state of one published/retired version at `atMs`. */
export function deriveRuleInForceState(
  allVersions: readonly PolicyRuleRecord[],
  targetVersion: number,
  atMs: number,
): CitableInForceState {
  const target = allVersions.find((v) => v.version === targetVersion);
  if (!target || target.status === 'draft') return 'unknown';
  if (target.status === 'retired') {
    const retiredAtMs = target.retiredAt !== undefined ? Date.parse(target.retiredAt) : Number.NEGATIVE_INFINITY;
    if (retiredAtMs <= atMs) return 'retired';
  }
  const effMs = Date.parse(target.effectiveAt);
  if (effMs > atMs) return 'scheduled';
  // If any later published or retired version of the same ruleId has reached effectiveAt <= atMs, superseded.
  for (const other of allVersions) {
    if (other.version <= target.version || other.status === 'draft') continue;
    if (Date.parse(other.effectiveAt) <= atMs) return 'superseded';
  }
  // If any version retired the entire ruleId on or before atMs, check if target itself wasn't retired yet.
  const anyRetired = allVersions.find((v) => v.status === 'retired' && v.version >= target.version && (v.retiredAt === undefined || Date.parse(v.retiredAt) <= atMs));
  if (anyRetired && anyRetired.version === target.version) return 'retired';
  if (anyRetired) return 'superseded';
  return 'in_force';
}

function hasAnyInForcePolicy(tx: ReadScope, nowMs: number): boolean {
  const all = collectAllRules(tx);
  const byRule = new Map<string, PolicyRuleRecord[]>();
  for (const r of all) {
    if (r.data.status === 'draft') continue;
    const list = byRule.get(r.data.ruleId) ?? [];
    list.push(r.data);
    byRule.set(r.data.ruleId, list);
  }
  for (const versions of byRule.values()) {
    for (const v of versions) {
      if (deriveRuleInForceState(versions, v.version, nowMs) === 'in_force') return true;
    }
  }
  return false;
}

function isRuleRetired(versions: readonly StoredRecord<PolicyRuleRecord>[]): boolean {
  return versions.some((r) => r.data.status === 'retired' && r.data.publishedAt !== undefined);
}

function nextRuleIdForFamily(tx: ReadScope, family: PolicyFamily): string {
  const prefix = `POL-${FAMILY_CODE[family]}-`;
  const all = collectAllRules(tx);
  let maxNum = 0;
  for (const r of all) {
    if (r.data.ruleId.startsWith(prefix)) {
      const n = Number.parseInt(r.data.ruleId.slice(prefix.length), 10);
      if (Number.isFinite(n) && n > maxNum) maxNum = n;
    }
  }
  return `${prefix}${String(maxNum + 1).padStart(3, '0')}`;
}

export function verifyPolicyStatementSignature(statement: PolicyStatement, expectedRelayDid?: string): boolean {
  try {
    if (expectedRelayDid !== undefined && statement.relayId !== expectedRelayDid) return false;
    const { cid, sig, ...unsigned } = statement;
    if (computeContentCid(unsigned) !== cid) return false;
    const pub = publicKeyFromDid(statement.relayId);
    const sigBytes = decodeBase64url(sig, 64);
    if (sigBytes.length !== 64) return false;
    return ed25519VerifyStrict(sigBytes, encoder.encode(jcs({ ...unsigned, cid })), pub);
  } catch {
    return false;
  }
}

export async function signPolicyStatement(
  signer: StatementSigner,
  unsigned: Omit<PolicyStatement, 'cid' | 'sig'>,
): Promise<PolicyStatement> {
  const cid = computeContentCid(unsigned);
  const withCid = { ...unsigned, cid };
  const sigBytes = await signer.sign(encoder.encode(jcs(withCid)));
  return policyStatementSchema.parse({ ...withCid, sig: encodeBase64url(sigBytes) });
}

// ---------------------------------------------------------------------------------------------- citability helper & port

export interface CitableRuleItem {
  readonly ref: string;
  readonly citable: boolean;
  readonly inForce: CitableInForceState;
  readonly allowedActions: readonly PolicyActionKind[];
  readonly severity?: PolicySeverity;
  readonly prohibitedRefStatus?: 'active' | 'retired';
}

export function parseRuleRef(ref: string): { readonly ruleId: string; readonly version: number } | undefined {
  if (!RULE_REF_RE.test(ref)) return undefined;
  const idx = ref.indexOf('@');
  return { ruleId: ref.slice(0, idx), version: Number.parseInt(ref.slice(idx + 1), 10) };
}

function prohibitedRefStatusOf(tx: ReadScope, ruleId: string, version: number, hasProhibitedRef: boolean): 'active' | 'retired' | undefined {
  if (!hasProhibitedRef) return undefined;
  const page = tx.repo(policyReviewRepo).query({ where: { ruleVersion: `${ruleId}@${version}` }, limit: 20 });
  if (!page.ok) return 'active';
  for (const row of page.value.items) {
    if (row.data.prohibitedRefStatus === 'retired') return 'retired';
  }
  return 'active';
}

/**
 * In-process citability check shared by F12.S02.M01 (enforcement) and F12.S01.M03 (appeals).
 * Enforces V10 (decisionAt must not be in the future) and returns whether each `ruleId@version`
 * was in force at `decisionAt` without a retired prohibited-goods reference.
 */
export function checkCitableInStore(
  tx: ReadScope,
  refs: readonly string[],
  decisionAt: string,
  nowMs: number,
): Result<{ readonly items: readonly CitableRuleItem[] }, AppError> {
  const decisionMs = Date.parse(decisionAt);
  if (!Number.isFinite(decisionMs) || decisionMs > nowMs || refs.length < 1 || refs.length > 5) {
    return err(appError('VALIDATION_FAILED'));
  }
  const items: CitableRuleItem[] = [];
  for (const ref of refs) {
    const parsed = parseRuleRef(ref);
    if (!parsed) return err(appError('VALIDATION_FAILED', { fields: [{ path: 'refs', code: 'INVALID_RULE_REF' }] }));
    const versions = collectRuleVersions(tx, parsed.ruleId).map((r) => r.data);
    const target = versions.find((v) => v.version === parsed.version);
    if (!target || target.status === 'draft') {
      items.push({ ref, citable: false, inForce: 'unknown', allowedActions: [] });
      continue;
    }
    const inForce = deriveRuleInForceState(versions, parsed.version, decisionMs);
    const prohibitedRefStatus = prohibitedRefStatusOf(tx, parsed.ruleId, parsed.version, target.prohibitedRuleRef !== undefined);
    const citable = inForce === 'in_force' && prohibitedRefStatus !== 'retired';
    items.push({
      ref,
      citable,
      inForce,
      allowedActions: target.allowedActions,
      severity: target.severity,
      ...(prohibitedRefStatus !== undefined ? { prohibitedRefStatus } : {}),
    });
  }
  return ok({ items });
}

// ---------------------------------------------------------------------------------------------- ports & options

export interface ProhibitedRuleLookupPort {
  /** Checks whether (publisherId, ruleKey) has an active rule in the relay's applied F18.S01.M02 pack, and optionally validates ruleId belongs to that key. */
  hasActiveRule(ref: ProhibitedRuleRef): boolean;
}

export interface PolicyAbuseOptions {
  readonly mode?: 'relay' | 'vault';
  readonly relayId?: string;
  readonly relaySigner?: StatementSigner;
  /** Optional F18.S01.M02 lookup port; falls back to checking governance prohibited.ruleRepo in the same tx when omitted. */
  readonly prohibitedRuleLookup?: ProhibitedRuleLookupPort;
  /** Optional operator DID predicate for governance decision publisher verification (V11). */
  readonly isOperatorKey?: (did: string) => boolean;
  /** Optional stored proposal lookup when governance.policy_proposal.decided carries only proposedChangeCid. */
  readonly lookupProposalChange?: (proposalStatementCid: string) => Record<string, unknown> | undefined;
  readonly metrics?: MetricsRegistry;
}

export const POLICY_ABUSE_ROLES: Readonly<Record<string, readonly string[]>> = Object.freeze({
  'moderation.policyrule.draft': ['operator'],
  'moderation.policyrule.publish': ['operator'],
  'moderation.policyrule.retire': ['operator'],
  'moderation.policyrule.read_public': ['anonymous', 'member', 'moderator', 'operator'],
  'moderation.policyrule.check_citable': ['moderator', 'operator', 'system'],
});

function isOperatorActor(ctx: { readonly actor: { readonly kind: string; readonly roles?: readonly string[] } }): boolean {
  return ctx.actor.kind === 'operator' || ctx.actor.kind === 'system' || (ctx.actor.roles ?? []).includes('operator');
}

function validateProhibitedRefInTx(
  tx: ReadScope,
  ref: ProhibitedRuleRef,
  lookup?: ProhibitedRuleLookupPort,
): boolean {
  if (lookup) return lookup.hasActiveRule(ref);
  const page = tx.repo(prohibited.ruleRepo).query({ where: { pubkey: `${ref.publisherId}|${ref.ruleKey}` }, limit: 100 });
  if (!page.ok || page.value.items.length === 0) return false;
  const hasActive = page.value.items.some((r) => r.data.status === 'active');
  if (!hasActive) return false;
  if (ref.ruleId !== undefined) {
    return page.value.items.some((r) => r.id === ref.ruleId && r.data.publisherId === ref.publisherId && r.data.ruleKey === ref.ruleKey);
  }
  return true;
}

function validateChangeTypeRules(
  tx: ReadScope,
  existingVersions: readonly StoredRecord<PolicyRuleRecord>[],
  changeType: PolicyChangeType,
  family: PolicyFamily,
  severity: PolicySeverity,
  allowedActions: readonly PolicyActionKind[],
  effectiveAt: string,
  nowMs: number,
  checkInitialWindow: boolean,
): Result<void, AppError> {
  const published = existingVersions.filter((r) => r.data.status === 'published');
  const latestPublished = published[published.length - 1]?.data;

  if (changeType === 'initial') {
    if (checkInitialWindow && hasAnyInForcePolicy(tx, nowMs)) {
      return err(appError('VALIDATION_FAILED', { fields: [{ path: 'changeType', code: 'INITIAL_POLICY_EXISTS' }] }));
    }
    if (latestPublished !== undefined) {
      return err(appError('VALIDATION_FAILED', { fields: [{ path: 'changeType', code: 'RULE_ALREADY_PUBLISHED' }] }));
    }
    if (Date.parse(effectiveAt) < nowMs) {
      return err(appError('VALIDATION_FAILED', { fields: [{ path: 'effectiveAt', code: 'BEFORE_PUBLICATION' }] }));
    }
    return ok(undefined);
  }

  if (changeType === 'non_restrictive') {
    if (!latestPublished) {
      return err(appError('VALIDATION_FAILED', { fields: [{ path: 'changeType', code: 'REQUIRES_PREVIOUS_VERSION' }] }));
    }
    if (latestPublished.family !== family) {
      return err(appError('VALIDATION_FAILED', { fields: [{ path: 'family', code: 'FAMILY_CHANGED' }] }));
    }
    if (SEVERITY_RANK[severity] > SEVERITY_RANK[latestPublished.severity]) {
      return err(appError('VALIDATION_FAILED', { fields: [{ path: 'severity', code: 'SEVERITY_INCREASED' }] }));
    }
    const prevActions = new Set<PolicyActionKind>(latestPublished.allowedActions);
    for (const a of allowedActions) {
      if (!prevActions.has(a)) {
        return err(appError('VALIDATION_FAILED', { fields: [{ path: 'allowedActions', code: 'ACTION_ADDED' }] }));
      }
    }
    return ok(undefined);
  }

  return ok(undefined);
}

// ---------------------------------------------------------------------------------------------- definitions

const draftInputSchema = z.strictObject({
  ruleId: z.string().regex(RULE_ID_RE).optional(),
  family: z.enum(POLICY_FAMILIES),
  severity: z.enum(POLICY_SEVERITIES),
  allowedActions: z.array(z.enum(POLICY_ACTION_KINDS)).min(1).max(4),
  changeType: z.enum(POLICY_CHANGE_TYPES),
  texts: policyTextsSchema,
  prohibitedRuleRef: prohibitedRuleRefSchema.optional(),
  changelog: boundedString({ min: 10, max: 1000 }),
  effectiveAt: timestamp(),
});

const governanceChangeEntrySchema = z.strictObject({
  family: z.enum(POLICY_FAMILIES),
  severity: z.enum(POLICY_SEVERITIES),
  allowedActions: z.array(z.enum(POLICY_ACTION_KINDS)).min(1).max(4),
  changeType: z.enum(POLICY_CHANGE_TYPES),
  texts: policyTextsSchema,
  prohibitedRuleRef: prohibitedRuleRefSchema.optional(),
  changelog: boundedString({ min: 10, max: 1000 }).optional(),
  effectiveAt: timestamp(),
});

export function policyAbuseDefinitions(options: PolicyAbuseOptions = {}) {
  const mode = options.mode ?? 'relay';
  const versionsCounter = options.metrics?.counter({ name: 'classrup_moderation_policy_versions_total', help: 'Policy rule versions published or retired.', labels: ['outcome'] });
  const govCounter = options.metrics?.counter({ name: 'classrup_moderation_policy_governance_events_total', help: 'Governance events processed by policy abuse module.', labels: ['outcome'] });

  function createDraftInTx(
    tx: WriteScope,
    tenantId: string,
    nowMs: number,
    nowIso: string,
    id: string,
    input: z.output<typeof draftInputSchema>,
    governanceRef?: GovernanceRef,
  ): Result<{ readonly policyRuleId: string; readonly ruleId: string; readonly version: number; readonly revision: 1 }, AppError> {
    const allowedActions = dedupeActions(input.allowedActions);
    if (allowedActions.length === 0) return err(appError('VALIDATION_FAILED', { fields: [{ path: 'allowedActions', code: 'EMPTY' }] }));

    if (input.family === 'prohibited_goods') {
      if (!input.prohibitedRuleRef || !validateProhibitedRefInTx(tx, input.prohibitedRuleRef, options.prohibitedRuleLookup)) {
        return err(appError('VALIDATION_FAILED', { fields: [{ path: 'prohibitedRuleRef', code: 'INVALID_PROHIBITED_REF' }] }));
      }
    }

    const ruleId = input.ruleId ?? nextRuleIdForFamily(tx, input.family);
    const existing = collectRuleVersions(tx, ruleId);
    if (isRuleRetired(existing)) {
      return err(policyRuleErrors.make('MODERATION_POLICY_RETIRED', { params: { ruleId } }));
    }

    const changeCheck = validateChangeTypeRules(
      tx, existing, input.changeType, input.family, input.severity, allowedActions, input.effectiveAt, nowMs, true,
    );
    if (!changeCheck.ok) return changeCheck;

    const highestPublished = existing
      .filter((r) => r.data.status === 'published')
      .reduce((m, r) => Math.max(m, r.data.version), 0);
    const version = highestPublished + 1;

    const record: PolicyRuleRecord = omitUndefined({
      tenantId,
      ruleId,
      version,
      family: input.family,
      severity: input.severity,
      allowedActions,
      changeType: input.changeType,
      texts: input.texts,
      prohibitedRuleRef: input.prohibitedRuleRef,
      governanceRef,
      changelog: input.changelog,
      effectiveAt: input.effectiveAt,
      status: 'draft' as const,
      createdAt: nowIso,
      updatedAt: nowIso,
    });

    const saved = tx.repo(policyRuleRepo).put(id, record, { expectedRevision: 0 });
    if (!saved.ok) return saved;
    return ok({ policyRuleId: saved.value.id, ruleId, version, revision: 1 as const });
  }

  // 1. moderation.policyrule.draft
  const draft = defineCommand({
    name: 'moderation.policyrule.draft',
    module: POLICY_ABUSE_MODULE,
    capability: 'moderation.policyrule.draft',
    surface: 'relay',
    idempotent: true,
    input: draftInputSchema,
    output: z.strictObject({
      policyRuleId: z.string(),
      ruleId: z.string().regex(RULE_ID_RE),
      version: z.int().min(1),
      revision: z.literal(1),
    }),
    handler(ctx: CommandContext, input) {
      if (!isOperatorActor(ctx)) return err(appError('FORBIDDEN'));
      return createDraftInTx(ctx.tx, ctx.tenantId, ctx.clock.now(), ctx.clock.iso(), ctx.ids.next(), input);
    },
  });

  // 2. moderation.policyrule.publish
  const publish = defineCommand({
    name: 'moderation.policyrule.publish',
    module: POLICY_ABUSE_MODULE,
    capability: 'moderation.policyrule.publish',
    surface: 'relay',
    idempotent: true,
    input: z.strictObject({
      policyRuleId: z.string().min(1).max(128),
      expectedRevision: z.int().min(1),
    }),
    output: z.strictObject({
      policyRuleId: z.string(),
      ruleId: z.string().regex(RULE_ID_RE),
      version: z.int().min(1),
      changeType: z.enum(POLICY_CHANGE_TYPES),
      effectiveAt: timestamp(),
      inForce: z.enum(['scheduled', 'in_force']),
      statementCid: z.string(),
      revision: z.int().min(1),
    }),
    async handler(ctx: CommandContext, input) {
      if (!isOperatorActor(ctx)) return err(appError('FORBIDDEN'));
      const repo = ctx.tx.repo(policyRuleRepo);
      const rec = repo.get(input.policyRuleId);
      if (!rec) return err(appError('NOT_FOUND'));
      if (rec.revision !== input.expectedRevision) return err(appError('CONFLICT_REVISION', { params: { currentRevision: rec.revision } }));

      const nextStatus = policyRuleMachine.next(rec.data.status, 'publish');
      if (!nextStatus.ok) return nextStatus;

      const nowMs = ctx.clock.now();
      const nowIso = ctx.clock.iso();
      const existing = collectRuleVersions(ctx.tx, rec.data.ruleId);
      if (isRuleRetired(existing)) {
        return err(policyRuleErrors.make('MODERATION_POLICY_RETIRED', { params: { ruleId: rec.data.ruleId } }));
      }

      // V05: version equals current published version + 1 (prevents concurrent publish of two drafts at same version)
      const highestPublished = existing
        .filter((r) => r.data.status === 'published')
        .reduce((m, r) => Math.max(m, r.data.version), 0);
      if (rec.data.version !== highestPublished + 1) {
        return err(appError('CONFLICT_REVISION', { params: { expectedVersion: highestPublished + 1, draftVersion: rec.data.version } }));
      }

      // V08/V09 re-check at publication time
      const changeCheck = validateChangeTypeRules(
        ctx.tx, existing, rec.data.changeType, rec.data.family, rec.data.severity, rec.data.allowedActions, rec.data.effectiveAt, nowMs, true,
      );
      if (!changeCheck.ok) return changeCheck;

      // V04: restrictive changes require >= 14 days notice unless severity === imminent_harm
      const effectiveMs = Date.parse(rec.data.effectiveAt);
      if (rec.data.changeType === 'restrictive' && rec.data.severity !== 'imminent_harm' && effectiveMs < nowMs + RESTRICTIVE_NOTICE_MS) {
        return err(policyRuleErrors.make('MODERATION_POLICY_NOTICE_TOO_SHORT', {
          params: { minEffectiveAt: new Date(nowMs + RESTRICTIVE_NOTICE_MS).toISOString() },
        }));
      }

      // V06 re-check for prohibited_goods
      if (rec.data.family === 'prohibited_goods') {
        if (!rec.data.prohibitedRuleRef || !validateProhibitedRefInTx(ctx.tx, rec.data.prohibitedRuleRef, options.prohibitedRuleLookup)) {
          return err(appError('VALIDATION_FAILED', { fields: [{ path: 'prohibitedRuleRef', code: 'INVALID_PROHIBITED_REF' }] }));
        }
      }

      const relayDid = options.relaySigner?.principal ?? options.relayId;
      const unsignedStmt = omitUndefined({
        v: 1 as const,
        type: POLICY_STATEMENT_TYPE as typeof POLICY_STATEMENT_TYPE,
        relayId: relayDid ?? 'did:key:z6MkiTBz1ymuepAQ4HEHYSF1H8quG5GLVVQR3djdX3mDooWp',
        ruleId: rec.data.ruleId,
        version: rec.data.version,
        family: rec.data.family,
        severity: rec.data.severity,
        allowedActions: rec.data.allowedActions,
        changeType: rec.data.changeType,
        texts: rec.data.texts,
        prohibitedRuleRef: rec.data.prohibitedRuleRef,
        changelog: rec.data.changelog,
        publishedAt: nowIso,
        effectiveAt: rec.data.effectiveAt,
      });

      let statementCid: string;
      let signedStatement: PolicyStatement | undefined;
      if (options.relaySigner) {
        try {
          signedStatement = await signPolicyStatement(options.relaySigner, unsignedStmt);
          statementCid = signedStatement.cid;
        } catch {
          return err(appError('DEPENDENCY_UNAVAILABLE'));
        }
      } else {
        statementCid = computeContentCid(unsignedStmt);
      }

      const updated: PolicyRuleRecord = omitUndefined({
        ...rec.data,
        status: nextStatus.value,
        publishedAt: nowIso,
        statementCid,
        statement: signedStatement,
        updatedAt: nowIso,
      });

      const saved = repo.put(rec.id, updated, { expectedRevision: rec.revision });
      if (!saved.ok) return saved;

      ctx.emit(policyPublishedEvent, {
        aggregate: { type: 'policy_rule', id: saved.value.id },
        revision: saved.value.revision,
        payload: {
          ruleId: updated.ruleId,
          version: updated.version,
          family: updated.family,
          severity: updated.severity,
          changeType: updated.changeType,
          effectiveAt: updated.effectiveAt,
          statementCid,
          changelog: updated.changelog,
        },
      });

      const inForce: 'scheduled' | 'in_force' = effectiveMs <= nowMs ? 'in_force' : 'scheduled';
      versionsCounter?.inc({ outcome: 'published' });
      return ok({
        policyRuleId: saved.value.id,
        ruleId: updated.ruleId,
        version: updated.version,
        changeType: updated.changeType,
        effectiveAt: updated.effectiveAt,
        inForce,
        statementCid,
        revision: saved.value.revision,
      });
    },
  });

  // 3. moderation.policyrule.retire
  const retire = defineCommand({
    name: 'moderation.policyrule.retire',
    module: POLICY_ABUSE_MODULE,
    capability: 'moderation.policyrule.retire',
    surface: 'relay',
    idempotent: true,
    input: z.strictObject({
      policyRuleId: z.string().min(1).max(128),
      expectedRevision: z.int().min(1),
      reason: boundedString({ min: 1, max: 500 }),
    }),
    output: z.strictObject({
      policyRuleId: z.string(),
      revision: z.int().min(1),
    }),
    handler(ctx: CommandContext, input) {
      if (!isOperatorActor(ctx)) return err(appError('FORBIDDEN'));
      const repo = ctx.tx.repo(policyRuleRepo);
      const rec = repo.get(input.policyRuleId);
      if (!rec) return err(appError('NOT_FOUND'));
      if (rec.revision !== input.expectedRevision) return err(appError('CONFLICT_REVISION', { params: { currentRevision: rec.revision } }));

      const nextStatus = policyRuleMachine.next(rec.data.status, 'retire');
      if (!nextStatus.ok) return nextStatus;

      const nowIso = ctx.clock.iso();
      const saved = repo.put(rec.id, omitUndefined({
        ...rec.data,
        status: nextStatus.value,
        retiredAt: nowIso,
        retireReason: input.reason,
        updatedAt: nowIso,
      }), { expectedRevision: rec.revision });
      if (!saved.ok) return saved;
      versionsCounter?.inc({ outcome: 'retired' });
      return ok({ policyRuleId: saved.value.id, revision: saved.value.revision });
    },
  });

  // 4. moderation.policyrule.list_public
  const listPublic = defineQuery({
    name: 'moderation.policyrule.list_public',
    module: POLICY_ABUSE_MODULE,
    capability: 'moderation.policyrule.read_public',
    surface: 'both',
    auth: 'public',
    input: z.strictObject({
      family: z.enum(POLICY_FAMILIES).optional(),
      asOf: timestamp().optional(),
      locale: z.string().regex(LOCALE_RE).optional(),
      cursor: z.string().max(256).optional(),
      limit: z.int().min(1).max(100).default(50),
    }),
    handler(ctx, input) {
      const asOfMs = input.asOf !== undefined ? Date.parse(input.asOf) : ctx.clock.now();
      const all = collectAllRules(ctx.tx);
      const byRule = new Map<string, StoredRecord<PolicyRuleRecord>[]>();
      for (const r of all) {
        if (r.data.status === 'draft') continue;
        if (input.family !== undefined && r.data.family !== input.family) continue;
        const list = byRule.get(r.data.ruleId) ?? [];
        list.push(r);
        byRule.set(r.data.ruleId, list);
      }

      const inForceItems: Array<PolicyRuleRecord & { readonly id: string; readonly revision: number; readonly inForce: 'in_force' }> = [];
      for (const records of byRule.values()) {
        const versions = records.map((r) => r.data);
        for (const r of records) {
          if (deriveRuleInForceState(versions, r.data.version, asOfMs) === 'in_force') {
            inForceItems.push({ ...r.data, id: r.id, revision: r.revision, inForce: 'in_force' });
          }
        }
      }
      inForceItems.sort((a, b) => a.ruleId.localeCompare(b.ruleId) || a.version - b.version);

      let start = 0;
      if (input.cursor !== undefined) {
        const idx = inForceItems.findIndex((item) => item.ruleId > input.cursor!);
        start = idx === -1 ? inForceItems.length : idx;
      }
      const page = inForceItems.slice(start, start + input.limit);
      const nextCursor = start + input.limit < inForceItems.length ? page[page.length - 1]?.ruleId : undefined;
      return ok({ items: page, ...(nextCursor !== undefined ? { nextCursor } : {}) });
    },
  });

  // 5. moderation.policyrule.get_version
  const getVersion = defineQuery({
    name: 'moderation.policyrule.get_version',
    module: POLICY_ABUSE_MODULE,
    capability: 'moderation.policyrule.read_public',
    surface: 'both',
    auth: 'public',
    input: z.strictObject({
      ruleId: z.string().regex(RULE_ID_RE),
      version: z.int().min(1),
    }),
    handler(ctx, input) {
      const versions = collectRuleVersions(ctx.tx, input.ruleId);
      const rec = versions.find((r) => r.data.version === input.version);
      if (!rec || rec.data.status === 'draft') return err(appError('NOT_FOUND'));
      const inForce = deriveRuleInForceState(versions.map((v) => v.data), rec.data.version, ctx.clock.now());
      return ok({
        rule: { ...rec.data, id: rec.id, revision: rec.revision, inForce },
        statementCid: rec.data.statementCid ?? '',
      });
    },
  });

  // 6. moderation.policyrule.check_citable (in-process relay call, surface 'vault' => not HTTP-routable)
  const checkCitable = defineQuery({
    name: 'moderation.policyrule.check_citable',
    module: POLICY_ABUSE_MODULE,
    capability: 'moderation.policyrule.check_citable',
    surface: 'vault',
    input: z.strictObject({
      refs: z.array(z.string().regex(RULE_REF_RE)).min(1).max(5),
      decisionAt: timestamp(),
    }),
    handler(ctx, input) {
      return checkCitableInStore(ctx.tx, input.refs, input.decisionAt, ctx.clock.now());
    },
  });

  // Subscriber: governance.policy_proposal.decided (relay runtime, scope relay, targetType platform_policy)
  const onGovernanceProposalDecided = defineSubscriber({
    name: 'moderation.policy_governance_proposal',
    module: POLICY_ABUSE_MODULE,
    events: [policyProposalDecidedView],
    handler(ctx: ConsumerContext, env) {
      const p = env.payload;
      if (mode !== 'relay' || p.scope !== 'relay' || p.targetType !== 'platform_policy') {
        govCounter?.inc({ outcome: 'ignored' });
        return ok(undefined);
      }

      const nowIso = ctx.clock.iso();
      const nowMs = ctx.clock.now();

      if (p.outcome === 'rejected') {
        govCounter?.inc({ outcome: 'ignored' });
        return ok(undefined);
      }

      if (p.outcome === 'conflicted') {
        // Discard unpublished drafts built from this proposal and flag already-published versions.
        const links = ctx.tx.repo(policyGovDraftRepo).query({ where: { proposalId: p.proposalId }, limit: 200 });
        if (!links.ok) return links;
        const ruleRepo = ctx.tx.repo(policyRuleRepo);
        const revRepo = ctx.tx.repo(policyReviewRepo);
        for (const link of links.value.items) {
          const rec = ruleRepo.get(link.data.policyRuleId);
          if (!rec) continue;
          if (rec.data.status === 'draft') {
            const retired = ruleRepo.put(rec.id, omitUndefined({
              ...rec.data,
              status: 'retired' as const,
              retiredAt: nowIso,
              retireReason: 'governance_conflicted',
              updatedAt: nowIso,
            }), { expectedRevision: rec.revision });
            if (!retired.ok) return retired;
            govCounter?.inc({ outcome: 'discarded' });
          } else if (rec.data.status === 'published') {
            const reviewId = `${rec.data.ruleId}@${rec.data.version}:governance_conflicted`;
            const prev = revRepo.get(reviewId);
            const putRev = revRepo.put(reviewId, {
              tenantId: ctx.tenantId,
              ruleId: rec.data.ruleId,
              version: rec.data.version,
              flag: 'governance_conflicted',
              sourceEventId: env.eventId,
              flaggedAt: nowIso,
            }, { expectedRevision: prev?.revision ?? 0 });
            if (!putRev.ok) return putRev;
            govCounter?.inc({ outcome: 'flagged' });
          }
        }
        return ok(undefined);
      }

      // outcome === 'approved': enforce V11
      if (options.isOperatorKey && !options.isOperatorKey(p.publisherId)) {
        govCounter?.inc({ outcome: 'ignored' });
        return ok(undefined);
      }

      const proposedChange = p.proposedChange ?? (p.proposedChangeCid ? options.lookupProposalChange?.(p.proposalStatementCid) : undefined);
      if (!proposedChange || typeof proposedChange !== 'object') {
        govCounter?.inc({ outcome: 'ignored' });
        return ok(undefined);
      }

      let computedDigest: string;
      try {
        computedDigest = computeHexDigest(proposedChange);
      } catch {
        govCounter?.inc({ outcome: 'ignored' });
        return ok(undefined);
      }
      if (computedDigest !== p.changeDigest && `sha256-${sha256Base64url(encoder.encode(jcs(proposedChange)))}` !== p.changeDigest) {
        govCounter?.inc({ outcome: 'ignored' });
        return ok(undefined);
      }

      const refs = p.targetRefs && p.targetRefs.length > 0 ? p.targetRefs : Object.keys(proposedChange);
      if (refs.length === 0 || refs.some((r) => !RULE_ID_RE.test(r))) {
        govCounter?.inc({ outcome: 'ignored' });
        return ok(undefined);
      }

      const govDraftRepo = ctx.tx.repo(policyGovDraftRepo);
      for (const ruleId of refs) {
        const dedupeKey = `${p.decisionCid}\u0001${ruleId}`;
        const dup = govDraftRepo.query({ where: { decisionRule: dedupeKey }, limit: 1 });
        if (!dup.ok) return dup;
        if (dup.value.items.length > 0) continue;

        const rawEntry = proposedChange[ruleId];
        const parsedEntry = governanceChangeEntrySchema.safeParse(rawEntry);
        if (!parsedEntry.success) {
          govCounter?.inc({ outcome: 'ignored' });
          continue;
        }
        const changelog = parsedEntry.data.changelog ?? p.changelogEntry ?? `Governance proposal ${p.proposalId} approved.`;
        const govRef: GovernanceRef = {
          proposalId: p.proposalId,
          publisherId: p.publisherId,
          proposalStatementCid: p.proposalStatementCid,
          decisionCid: p.decisionCid,
          changeDigest: p.changeDigest,
        };
        const created = createDraftInTx(ctx.tx, ctx.tenantId, nowMs, nowIso, ctx.ids.next(), omitUndefined({
          ruleId,
          family: parsedEntry.data.family,
          severity: parsedEntry.data.severity,
          allowedActions: parsedEntry.data.allowedActions,
          changeType: parsedEntry.data.changeType,
          texts: parsedEntry.data.texts,
          prohibitedRuleRef: parsedEntry.data.prohibitedRuleRef,
          changelog,
          effectiveAt: parsedEntry.data.effectiveAt,
        }), govRef);
        if (!created.ok) {
          govCounter?.inc({ outcome: 'ignored' });
          continue;
        }
        const savedLink = govDraftRepo.put(ctx.ids.next(), {
          tenantId: ctx.tenantId,
          decisionCid: p.decisionCid,
          proposalId: p.proposalId,
          ruleId,
          policyRuleId: created.value.policyRuleId,
        }, { expectedRevision: 0 });
        if (!savedLink.ok) return savedLink;
        govCounter?.inc({ outcome: 'drafted' });
      }
      return ok(undefined);
    },
  });

  // Subscriber: governance.prohibited_rule.changed (relay runtime, scope relay only)
  const onProhibitedRuleChanged = defineSubscriber({
    name: 'moderation.policy_prohibited_changed',
    module: POLICY_ABUSE_MODULE,
    events: [prohibitedRuleChangedView],
    handler(ctx: ConsumerContext, env) {
      const p = env.payload;
      if (mode !== 'relay' || p.scope !== 'relay') {
        govCounter?.inc({ outcome: 'ignored' });
        return ok(undefined);
      }
      const nowIso = ctx.clock.iso();
      const all = collectAllRules(ctx.tx);
      const revRepo = ctx.tx.repo(policyReviewRepo);
      for (const rec of all) {
        const ref = rec.data.prohibitedRuleRef;
        if (!ref || ref.publisherId !== p.publisherId || ref.ruleKey !== p.ruleKey) continue;
        const shouldFlagRetired = p.change === 'retired' || p.change === 'emergency_expired';
        const shouldFlagPinned = p.change === 'activated' && ref.ruleId !== undefined && p.ruleId !== undefined && ref.ruleId !== p.ruleId;
        if (!shouldFlagRetired && !shouldFlagPinned) continue;

        const reviewId = `${rec.data.ruleId}@${rec.data.version}:prohibited_rule_changed`;
        const prev = revRepo.get(reviewId);
        const putRev = revRepo.put(reviewId, omitUndefined({
          tenantId: ctx.tenantId,
          ruleId: rec.data.ruleId,
          version: rec.data.version,
          flag: 'prohibited_rule_changed' as const,
          prohibitedRefStatus: shouldFlagRetired ? ('retired' as const) : ('active' as const),
          sourceEventId: env.eventId,
          flaggedAt: nowIso,
        }), { expectedRevision: prev?.revision ?? 0 });
        if (!putRev.ok) return putRev;
        govCounter?.inc({ outcome: 'flagged' });
      }
      return ok(undefined);
    },
  });

  return {
    draft,
    publish,
    retire,
    listPublic,
    getVersion,
    checkCitable,
    onGovernanceProposalDecided,
    onProhibitedRuleChanged,
    all: [
      draft,
      publish,
      retire,
      listPublic,
      getVersion,
      checkCitable,
      onGovernanceProposalDecided,
      onProhibitedRuleChanged,
    ] as const,
  };
}
