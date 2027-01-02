// F11.S03.M02 Federation Blocklists (PS-089): domain schema, state machine, validation, pure evaluator.
import {
  codePointLength,
  defineEvent,
  defineMachine,
  defineRepo,
  timestamp,
  z,
  type ReadRepo,
  type StoredRecord,
} from '@classrup/kernel';
import { decodeBase64url, didKeyDecode } from '../../protocol/signatures/index.ts';

export const BLOCKLISTS_MODULE = 'F11.S03.M02';
export const MAX_BLOCKLIST_IMPORT_ENTRIES = 10_000;
export const MAX_BLOCK_RULES_PER_TENANT = 100_000;
export const MAX_BLOCK_REVIEW_BATCH = 500;
export const MAX_BLOCKLIST_IMPORTS_PER_DAY = 5;
export const MAX_BLOCK_NOTE_CODE_POINTS = 280;
export const MAX_BLOCKLIST_TITLE_CODE_POINTS = 80;
export const IMPORTED_RULE_DEFAULT_TTL_MS = 180 * 86_400_000;
export const PENDING_REVIEW_TTL_MS = 30 * 86_400_000;

export const BLOCK_RULE_TYPES = ['peer', 'author', 'cid', 'content_hash'] as const;
export type BlockRuleType = (typeof BLOCK_RULE_TYPES)[number];
export const BLOCK_ACTIONS = ['reject', 'hide'] as const;
export type BlockAction = (typeof BLOCK_ACTIONS)[number];
export const BLOCK_REASONS = ['spam', 'scam', 'harassment', 'illegal', 'malware', 'other'] as const;
export type BlockReason = (typeof BLOCK_REASONS)[number];
export const BLOCK_SOURCES = ['local', 'personal_block', 'imported'] as const;
export type BlockSource = (typeof BLOCK_SOURCES)[number];
export const BLOCK_STATUSES = ['created', 'pending_review', 'active', 'disabled', 'expired', 'removed'] as const;
export type BlockStatus = (typeof BLOCK_STATUSES)[number];
export const BLOCK_CHANGES = ['added', 'activated', 'disabled', 'expired', 'removed'] as const;
export type BlockChange = (typeof BLOCK_CHANGES)[number];

/** Deletion and move propagation bypass author, cid, and content_hash rules (peer rules still apply). */
export const BLOCK_BYPASS_STATEMENT_TYPES: ReadonlySet<string> = new Set([
  'classrup.federation.tombstone/v1',
  'classrup.federation.move/v1',
  'classrup.federation.move_cancel/v1',
]);

export const blockRuleRecordSchema = z.strictObject({
  id: z.string().min(1).max(128),
  tenantId: z.string().min(1).max(128),
  ruleType: z.enum(BLOCK_RULE_TYPES),
  value: z.string().min(1).max(200),
  action: z.enum(BLOCK_ACTIONS),
  reason: z.enum(BLOCK_REASONS),
  note: z.string().max(1120).optional(),
  source: z.enum(BLOCK_SOURCES),
  listCid: z.string().max(200).optional(),
  publisher: z.string().max(200).optional(),
  status: z.enum(BLOCK_STATUSES),
  expiresAt: timestamp().optional(),
  createdBy: z.string().min(1).max(200),
  createdAt: timestamp(),
  updatedAt: timestamp(),
});
export type BlockRuleRecord = z.output<typeof blockRuleRecordSchema>;

export const blockImportLedgerSchema = z.strictObject({
  listCid: z.string().min(1).max(200),
  publisher: z.string().min(1).max(200),
  imported: z.int().min(0),
  duplicates: z.int().min(0),
  importedAt: timestamp(),
});
export type BlockImportLedger = z.output<typeof blockImportLedgerSchema>;

export const blockRuleRepo = defineRepo({
  type: 'federation.block_rule',
  schema: blockRuleRecordSchema,
  indexes: {
    status: (d) => d.status,
    ruleType: (d) => d.ruleType,
    typeValue: (d) => `${d.ruleType}:${d.value}`,
    source: (d) => d.source,
  },
});

export const blockImportRepo = defineRepo({
  type: 'federation.block_import',
  schema: blockImportLedgerSchema,
  indexes: {
    importedAt: (d) => d.importedAt,
  },
});

export const blockRuleMachine = defineMachine({
  initial: 'created',
  terminal: ['expired', 'removed'],
  transitions: [
    { from: 'created', to: 'active', on: 'activate_local' },
    { from: 'created', to: 'pending_review', on: 'stage_import' },
    { from: 'pending_review', to: 'active', on: 'approve' },
    { from: 'pending_review', to: 'removed', on: 'reject' },
    { from: 'active', to: 'disabled', on: 'disable' },
    { from: 'disabled', to: 'active', on: 'enable' },
    { from: 'active', to: 'expired', on: 'expire' },
    { from: 'active', to: 'removed', on: 'remove' },
    { from: 'disabled', to: 'removed', on: 'remove' },
  ],
});

export const blockRuleChangedEvent = defineEvent(
  'federation.block_rule.changed',
  1,
  'P3',
  z.strictObject({
    ruleId: z.string(),
    ruleType: z.enum(BLOCK_RULE_TYPES),
    value: z.string(),
    action: z.enum(BLOCK_ACTIONS),
    change: z.enum(BLOCK_CHANGES),
  }),
);

const RELAY_ID_RE = /^[a-zA-Z0-9._:/-]{1,200}$/;
const SHA_TOKEN_RE = /^sha256-([A-Za-z0-9_-]{43})$/;
const CONTENT_HASH_RE = /^(?:blob:)?sha256-([A-Za-z0-9_-]{43})$/;

function decodesTo32Bytes(encoded: string): boolean {
  try {
    return decodeBase64url(encoded, 32).length === 32;
  } catch {
    return false;
  }
}

/** V01: strict format check per ruleType. */
export function isValidBlockRuleValue(ruleType: BlockRuleType, value: string): boolean {
  if (typeof value !== 'string' || value.length === 0 || value.length > 200) return false;
  switch (ruleType) {
    case 'peer':
      return RELAY_ID_RE.test(value);
    case 'author':
      return didKeyDecode(value).ok;
    case 'cid': {
      const m = SHA_TOKEN_RE.exec(value);
      return m !== null && m[1] !== undefined && decodesTo32Bytes(m[1]);
    }
    case 'content_hash': {
      const m = CONTENT_HASH_RE.exec(value);
      return m !== null && m[1] !== undefined && decodesTo32Bytes(m[1]);
    }
  }
}

/** V06: plain text note <= 280 code points without control chars or HTML markup. */
export function isValidBlockNote(note: string | undefined): boolean {
  if (note === undefined) return true;
  if (codePointLength(note) > MAX_BLOCK_NOTE_CODE_POINTS) return false;
  if (/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/.test(note)) return false;
  return true;
}

export interface EvaluateBlockInput {
  readonly peerRelayId?: string;
  readonly author: string;
  readonly cid: string;
  readonly contentHashes: readonly string[];
  readonly type: string;
}

export interface EvaluateBlockOutput {
  readonly decision: 'allow' | 'reject' | 'hide';
  readonly matchedRuleIds: readonly string[];
  readonly bypassed: boolean;
}

/**
 * Pure O(1)-indexed evaluation over a snapshot of block rules.
 * Precedence: peer > author > cid > content_hash, and reject > hide.
 * V08: tombstone, move, and move_cancel statements bypass author, cid, and content_hash rules; peer rules still apply.
 */
export function evaluateBlockRules(
  rules: readonly BlockRuleRecord[],
  input: EvaluateBlockInput,
  nowMs: number,
): EvaluateBlockOutput {
  const activeByType: Record<BlockRuleType, Map<string, BlockRuleRecord>> = {
    peer: new Map(),
    author: new Map(),
    cid: new Map(),
    content_hash: new Map(),
  };

  for (const rule of rules) {
    if (rule.status !== 'active') continue;
    if (rule.expiresAt !== undefined && Date.parse(rule.expiresAt) <= nowMs) continue;
    activeByType[rule.ruleType].set(rule.value, rule);
  }

  const peerMatch = input.peerRelayId !== undefined ? activeByType.peer.get(input.peerRelayId) : undefined;
  const authorMatch = activeByType.author.get(input.author);
  const cidMatch = activeByType.cid.get(input.cid);
  const contentMatches: BlockRuleRecord[] = [];
  for (const hash of input.contentHashes) {
    const hit = activeByType.content_hash.get(hash);
    if (hit) contentMatches.push(hit);
  }

  const bypassableType = BLOCK_BYPASS_STATEMENT_TYPES.has(input.type);
  const nonPeerHits = [authorMatch, cidMatch, ...contentMatches].filter((r): r is BlockRuleRecord => r !== undefined);

  if (bypassableType) {
    if (peerMatch) {
      return { decision: peerMatch.action, matchedRuleIds: [peerMatch.id], bypassed: false };
    }
    return { decision: 'allow', matchedRuleIds: [], bypassed: nonPeerHits.length > 0 || bypassableType };
  }

  const matched = [peerMatch, ...nonPeerHits].filter((r): r is BlockRuleRecord => r !== undefined);
  if (matched.length === 0) {
    return { decision: 'allow', matchedRuleIds: [], bypassed: false };
  }
  const decision: 'reject' | 'hide' = matched.some((r) => r.action === 'reject') ? 'reject' : 'hide';
  return {
    decision,
    matchedRuleIds: matched.map((r) => r.id),
    bypassed: false,
  };
}

export function collectAllBlockRules(
  repo: ReadRepo<BlockRuleRecord, 'status' | 'ruleType' | 'typeValue' | 'source'>,
): StoredRecord<BlockRuleRecord>[] {
  const out: StoredRecord<BlockRuleRecord>[] = [];
  let cursor: string | undefined;
  for (;;) {
    const page = repo.query({ limit: 500, ...(cursor ? { cursor } : {}) });
    if (!page.ok) break;
    out.push(...page.value.items);
    if (!page.value.nextCursor) break;
    cursor = page.value.nextCursor;
  }
  return out;
}
