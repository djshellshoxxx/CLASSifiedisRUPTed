// Pure TypeScript port interfaces and IOX/retention/deletion/classification adapters (F18.S01.M01).
import {
  err,
  ok,
  type AppError,
  type ReadScope,
  type Result,
  type SignedEnvelope,
  type WriteScope,
} from '@classrup/kernel';
import { collectAll } from '../goods/index.ts';
import {
  BUNDLED_GENERIC_PROFILE,
  BUNDLED_PROJECT_PUBLISHER_ID,
  DATA_CLASSIFICATION,
  JURISDICTION_MODULE,
  JURISDICTION_PROFILE_TYPE,
  KEEP_VERSIONS,
  PENDING_TTL_MS,
  SELECTION_RECORD_ID,
  decisionHistoryRepo,
  isVerifiedProfile,
  jurisdictionProfileSchema,
  pendingRepo,
  profileError,
  profilePayloadSchema,
  profileRefKey,
  profileRepo,
  profileSelectionSchema,
  selectionRepo,
  type JurisdictionProfileData,
  type PendingProfileRecord,
  type ProfileRef,
  type ProfileSelection,
  type RelayReceipt,
} from './model.ts';
import { computeChangeDigest, governedEqual, validateProfileContent } from './validate.ts';

export interface VerifiedStatement {
  readonly type: string;
  readonly author: string;
  readonly cid: string;
  readonly payload: unknown;
  readonly signerKey?: string;
}

export interface ProposalVerificationInput {
  readonly publisherId: string;
  readonly targetType: 'jurisdiction_profile';
  readonly targetRefs: readonly string[];
  readonly changeDigest: string;
  readonly asOf: string;
  readonly asOfSource: 'relay_receipt' | 'publisher_claim';
  readonly proposalId?: string;
  readonly decisionCid?: string;
  readonly decision?: { readonly envelope: unknown; readonly receipt?: unknown };
  readonly priorDecisionCids: readonly string[];
}

export type ProposalVerificationResult =
  | { readonly valid: true; readonly decisionCid: string }
  | {
      readonly valid: false;
      readonly reason?:
        | 'unavailable'
        | 'not_approved'
        | 'expired'
        | 'conflicted'
        | 'digest_mismatch'
        | 'period_not_elapsed'
        | 'reused_decision';
    };

export type TrustStatus = 'trusted' | 'paused' | 'untrusted';
export type KeyStatus = 'active' | 'revoked' | 'unknown';

export interface JurisdictionsOptions {
  /** did:key of the publisher key this vault holds, or undefined when not a publisher vault. */
  readonly localPublisherId: () => string | undefined;
  /** did:key of the relay operator key when running on a relay. */
  readonly relayOperatorId?: () => string | undefined;
  /** Relay identifier used in relay receipts. */
  readonly relayId?: () => string;
  /** Signs a statement with the publisher key (Ed25519 over JCS); never implemented in governance. */
  readonly signStatement: (type: string, payload: unknown, version: number, previousCid: string | null) => Promise<SignedEnvelope>;
  /** Verifies signature and envelope integrity; throws when invalid. */
  readonly verifyStatement: (envelope: unknown) => Promise<VerifiedStatement>;
  /** Optional relay receipt signer for relay_upload. */
  readonly signRelayReceipt?: (cid: string, receivedAt: string) => Promise<RelayReceipt>;
  /** Port to F18.S02.M01 (governance.policy_proposal.verify). */
  readonly verifyProposal: (input: ProposalVerificationInput) => ProposalVerificationResult | Promise<ProposalVerificationResult>;
  /** Port to F18.S02.M01 trusted-publisher list for scope `profiles`. */
  readonly trustStatus?: (publisherId: string, scope: 'profiles') => TrustStatus | Promise<TrustStatus>;
  /** Port to F07.S02.M01 key status check at first sight. */
  readonly keyStatus?: (publisherId: string, signerKey?: string) => KeyStatus | Promise<KeyStatus>;
  /** Optional F18.S02.M01 pinned profiles publisher for code-only fallback resolution. */
  readonly pinnedProfilesPublisherId?: () => string | undefined;
  /** Optional hook to mirror held statements in F18.S02.M01 PendingStatement inbox. */
  readonly holdPending?: (record: PendingProfileRecord) => void | Promise<void>;
  /** Optional hook to confirm a statement cid exists in F18.S02.M01 PendingStatement inbox. */
  readonly isPendingInInbox?: (statementCid: string) => boolean | Promise<boolean>;
}

/** Reads all previously used proposalIds and decisionCids for a ProfileRef (persists across RET-STANDARD purge). */
export function readPriorDecisionCids(tx: ReadScope, ref: ProfileRef): string[] {
  const key = profileRefKey(ref);
  const hist = tx.repo(decisionHistoryRepo).get(key)?.data;
  const out = new Set<string>();
  if (hist) {
    for (const id of hist.decisionCids) out.add(id);
    for (const id of hist.proposalIds) out.add(id);
  }
  for (const r of collectAll(tx.repo(profileRepo), { ref: key })) {
    if (!isVerifiedProfile(r.data)) continue;
    if (r.data.decisionCid) out.add(r.data.decisionCid);
    if (r.data.proposalId) out.add(r.data.proposalId);
  }
  return [...out];
}

/** Records a decisionCid/proposalId used to approve a version of `ref` so V13 survives version purges. */
export function recordUsedDecision(
  tx: WriteScope,
  ref: ProfileRef,
  proposalId?: string,
  decisionCid?: string,
): Result<void, AppError> {
  if (proposalId === undefined && decisionCid === undefined) return ok(undefined);
  const repo = tx.repo(decisionHistoryRepo);
  const key = profileRefKey(ref);
  const cur = repo.get(key);
  const decisionCids = [...new Set([...(cur?.data.decisionCids ?? []), ...(decisionCid ? [decisionCid] : [])])];
  const proposalIds = [...new Set([...(cur?.data.proposalIds ?? []), ...(proposalId ? [proposalId] : [])])];
  const saved = repo.put(
    key,
    { publisherId: ref.publisherId, code: ref.code, decisionCids, proposalIds },
    { expectedRevision: cur?.revision ?? 0 },
  );
  return saved.ok ? ok(undefined) : saved;
}

/** Purges verified retired profile versions beyond KEEP_VERSIONS (3) per ProfileRef (RET-STANDARD, T15). */
export function purgeOldProfileVersions(tx: WriteScope, keepPerRef = KEEP_VERSIONS): number {
  const repo = tx.repo(profileRepo);
  const selection = tx.repo(selectionRepo).get(SELECTION_RECORD_ID)?.data;
  const pinnedVersions = new Set<string>();
  if (selection) {
    for (const e of selection.entries) {
      pinnedVersions.add(`${profileRefKey(e.profileRef)}|${e.versionInUse}`);
    }
  }
  const byRef = new Map<string, { id: string; revision: number; data: JurisdictionProfileData }[]>();
  for (const r of collectAll(repo)) {
    // Discarded local drafts are excluded from the verified 3-version retention count.
    if (!isVerifiedProfile(r.data)) continue;
    const key = `${r.data.publisherId}|${r.data.code}`;
    const list = byRef.get(key) ?? [];
    list.push(r);
    byRef.set(key, list);
  }
  let purged = 0;
  for (const [refKey, list] of byRef) {
    const sorted = [...list].sort((a, b) => b.data.version - a.data.version);
    const keepIds = new Set<string>();
    for (const r of sorted) {
      if (keepIds.size < keepPerRef || r.data.status === 'active' || pinnedVersions.has(`${refKey}|${r.data.version}`)) {
        keepIds.add(r.id);
      }
    }
    for (const r of sorted) {
      if (!keepIds.has(r.id) && r.data.status === 'retired') {
        if (repo.remove(r.id, { expectedRevision: r.revision }).ok) purged += 1;
      }
    }
  }
  return purged;
}

/** Discards pending statements older than 30 days (PS-145-03 timeout). */
export function discardExpiredPendingProfiles(tx: WriteScope, nowMs: number): number {
  const repo = tx.repo(pendingRepo);
  const cutoff = new Date(nowMs - PENDING_TTL_MS).toISOString();
  let removed = 0;
  for (const r of collectAll(repo, { status: 'pending' })) {
    if (r.data.receivedAt <= cutoff && repo.remove(r.id, { expectedRevision: r.revision }).ok) {
      removed += 1;
    }
  }
  return removed;
}

export interface RetentionPurgePort {
  readonly module: string;
  purge(tx: WriteScope, nowMs: number): { readonly purgedCount: number };
}

export function jurisdictionRetentionPurgePort(): RetentionPurgePort {
  return {
    module: JURISDICTION_MODULE,
    purge(tx, nowMs) {
      const purgedVersions = purgeOldProfileVersions(tx, KEEP_VERSIONS);
      const purgedPending = discardExpiredPendingProfiles(tx, nowMs);
      return { purgedCount: purgedVersions + purgedPending };
    },
  };
}

export interface DeletionPlan {
  readonly module: string;
  readonly section: 'governance.profile_selection';
  readonly privacy: 'P3';
  readonly recordCount: number;
  readonly hasAgeDeclaration: boolean;
}

export interface DeletionPort {
  readonly module: string;
  plan(tx: ReadScope): DeletionPlan;
  execute(tx: WriteScope): { readonly deletedCount: number };
}

export function jurisdictionDeletionPort(): DeletionPort {
  return {
    module: JURISDICTION_MODULE,
    plan(tx) {
      const rec = tx.repo(selectionRepo).get(SELECTION_RECORD_ID);
      return {
        module: JURISDICTION_MODULE,
        section: 'governance.profile_selection',
        privacy: 'P3',
        recordCount: rec ? 1 : 0,
        hasAgeDeclaration: rec?.data.declaredAgeAtLeast !== undefined,
      };
    },
    execute(tx) {
      const repo = tx.repo(selectionRepo);
      const rec = repo.get(SELECTION_RECORD_ID);
      if (!rec) return { deletedCount: 0 };
      const rm = repo.remove(rec.id, { expectedRevision: rec.revision });
      return { deletedCount: rm.ok ? 1 : 0 };
    },
  };
}

export interface ExportProfileLine {
  readonly schema: typeof JURISDICTION_PROFILE_TYPE;
  readonly id: string;
  readonly revision: number;
  readonly envelope?: SignedEnvelope;
  readonly record: JurisdictionProfileData;
}

export interface ExportSelectionLine {
  readonly schema: 'classrup.governance.profile_selection/v1';
  readonly privacy: 'P3';
  readonly ownerOnly: true;
  readonly record: ProfileSelection;
}

export interface JurisdictionExportBundle {
  readonly format: 'classrup-export/v1';
  readonly sections: {
    readonly 'governance.jurisdiction_profiles': {
      readonly privacy: 'P0';
      readonly ownerOnly: false;
      readonly lines: ExportProfileLine[];
    };
    readonly 'governance.profile_selection': {
      readonly privacy: 'P3';
      readonly ownerOnly: true;
      readonly lines: ExportSelectionLine[];
    };
  };
}

export function exportJurisdictionSections(
  tx: ReadScope,
  envelopesByCid?: ReadonlyMap<string, SignedEnvelope>,
): JurisdictionExportBundle {
  const profiles = collectAll(tx.repo(profileRepo)).sort((a, b) =>
    a.data.publisherId.localeCompare(b.data.publisherId) ||
    a.data.code.localeCompare(b.data.code) ||
    a.data.version - b.data.version,
  );
  const sel = tx.repo(selectionRepo).get(SELECTION_RECORD_ID);
  return {
    format: 'classrup-export/v1',
    sections: {
      'governance.jurisdiction_profiles': {
        privacy: 'P0',
        ownerOnly: false,
        lines: profiles.map((p) => {
          const env = envelopesByCid?.get(p.data.provenance.statementCid);
          return {
            schema: JURISDICTION_PROFILE_TYPE,
            id: p.id,
            revision: p.revision,
            ...(env ? { envelope: env } : {}),
            record: p.data,
          };
        }),
      },
      'governance.profile_selection': {
        privacy: 'P3',
        ownerOnly: true,
        lines: sel
          ? [
              {
                schema: 'classrup.governance.profile_selection/v1',
                privacy: 'P3',
                ownerOnly: true,
                record: sel.data,
              },
            ]
          : [],
      },
    },
  };
}

export interface ImportRejectItem {
  readonly id: string;
  readonly code: string;
  readonly errorCode: string;
}

export interface ImportReport {
  readonly dryRun: boolean;
  readonly valid: boolean;
  readonly importedProfiles: number;
  readonly pendingProfiles: number;
  readonly readOnlyHistoryProfiles: number;
  readonly skippedIdentical: number;
  readonly restoredSelectionRefs: ProfileRef[];
  readonly rejected: ImportRejectItem[];
}

export interface ImportOptions {
  readonly dryRun: boolean;
  readonly nowIso: string;
  readonly preserveFailingHistory?: boolean;
}

/**
 * Imports exported jurisdiction profiles and selection into a vault (PS-145-10, T14).
 * Bounds and privacy-floor violations reject in dry-run; untrusted publishers go to pending inbox;
 * selection is restored only for ProfileRefs that verify.
 */
export async function importJurisdictionSections(
  tx: WriteScope,
  options: JurisdictionsOptions,
  bundle: JurisdictionExportBundle,
  importOpts: ImportOptions,
): Promise<Result<ImportReport, AppError>> {
  const rejected: ImportRejectItem[] = [];
  let importedProfiles = 0;
  let pendingProfiles = 0;
  let readOnlyHistoryProfiles = 0;
  let skippedIdentical = 0;
  const verifiedRefs = new Set<string>();

  const profilesSection = bundle.sections['governance.jurisdiction_profiles'];
  const pRepo = tx.repo(profileRepo);
  const pendRepo = tx.repo(pendingRepo);

  const lines = [...profilesSection.lines].sort(
    (a, b) =>
      a.record.publisherId.localeCompare(b.record.publisherId) ||
      a.record.code.localeCompare(b.record.code) ||
      a.record.version - b.record.version,
  );
  const priorDecisionsByRef = new Map<string, Set<string>>();
  const lastVerifiedByRef = new Map<string, JurisdictionProfileData>();

  for (const line of lines) {
    if (line.schema !== JURISDICTION_PROFILE_TYPE) {
      rejected.push({ id: line.id, code: line.record.code, errorCode: 'UNSUPPORTED_SCHEMA_VERSION' });
      continue;
    }
    const contentCheck = validateProfileContent(
      {
        code: line.record.code,
        name: line.record.name,
        countryCodes: line.record.countryCodes,
        retentionOverrides: line.record.retentionOverrides,
        ...(line.record.minimumAge !== undefined ? { minimumAge: line.record.minimumAge } : {}),
        ...(line.record.ageGate !== undefined ? { ageGate: line.record.ageGate } : {}),
        requiredNotices: line.record.requiredNotices,
        restrictedCategoryIds: line.record.restrictedCategoryIds,
        ...(line.record.taxonomyRef !== undefined ? { taxonomyRef: line.record.taxonomyRef } : {}),
        ...(line.record.cashLimit !== undefined ? { cashLimit: line.record.cashLimit } : {}),
        ...(line.record.breachNotificationHours !== undefined ? { breachNotificationHours: line.record.breachNotificationHours } : {}),
        disclaimerKey: line.record.disclaimerKey,
        ...(line.record.effectiveFrom !== undefined ? { effectiveFrom: line.record.effectiveFrom } : {}),
      },
      { mode: 'draft' },
    );
    if (!contentCheck.ok) {
      rejected.push({ id: line.id, code: line.record.code, errorCode: contentCheck.error.code });
      continue;
    }
    const parsedRec = jurisdictionProfileSchema.safeParse(line.record);
    if (!parsedRec.success) {
      rejected.push({ id: line.id, code: line.record.code, errorCode: 'VALIDATION_FAILED' });
      continue;
    }
    const rec = parsedRec.data;

    // Re-verify signature if envelope is present (mandatory for non-bundled profiles).
    let sigOk = rec.provenance.bundled && rec.publisherId === BUNDLED_PROJECT_PUBLISHER_ID;
    if (!sigOk && line.envelope) {
      try {
        const v = await options.verifyStatement(line.envelope);
        const pp = profilePayloadSchema.safeParse(v.payload);
        if (v.type === JURISDICTION_PROFILE_TYPE && v.author === rec.publisherId && pp.success && pp.data.version === rec.version && pp.data.code === rec.code) {
          sigOk = true;
        }
      } catch {
        sigOk = false;
      }
    }
    if (!sigOk) {
      if (importOpts.preserveFailingHistory && !importOpts.dryRun) {
        if (!pRepo.get(line.id)) {
          pRepo.put(line.id, { ...rec, status: 'retired', readOnlyHistory: true }, { expectedRevision: 0 });
        }
        readOnlyHistoryProfiles += 1;
      } else {
        rejected.push({ id: line.id, code: rec.code, errorCode: 'GOVERNANCE_PROFILE_UNTRUSTED' });
      }
      continue;
    }

    // Re-verify decision against the previous verified version of this ProfileRef (or generic for the first).
    const ref: ProfileRef = { publisherId: rec.publisherId, code: rec.code };
    const refKey = profileRefKey(ref);
    const priorSet = priorDecisionsByRef.get(refKey) ?? new Set<string>(readPriorDecisionCids(tx, ref));
    const baseline = lastVerifiedByRef.get(refKey) ?? BUNDLED_GENERIC_PROFILE;
    if (!rec.provenance.bundled && rec.status !== 'draft' && !governedEqual(rec, baseline)) {
      const digest = await computeChangeDigest(rec.code, rec);
      const asOf = rec.activatedAt ?? rec.provenance.verifiedAt;
      const dec = await options.verifyProposal({
        publisherId: rec.publisherId,
        targetType: 'jurisdiction_profile',
        targetRefs: [rec.code],
        changeDigest: digest,
        asOf,
        asOfSource: rec.activatedAtSource ?? 'publisher_claim',
        ...(rec.proposalId ? { proposalId: rec.proposalId } : {}),
        ...(rec.decisionCid ? { decisionCid: rec.decisionCid } : {}),
        priorDecisionCids: [...priorSet],
      });
      if (!dec.valid) {
        if (importOpts.preserveFailingHistory && !importOpts.dryRun) {
          if (!pRepo.get(line.id)) {
            pRepo.put(line.id, { ...rec, status: 'retired', readOnlyHistory: true }, { expectedRevision: 0 });
          }
          readOnlyHistoryProfiles += 1;
        } else {
          rejected.push({ id: line.id, code: rec.code, errorCode: 'GOVERNANCE_PROFILE_PROPOSAL_REQUIRED' });
        }
        continue;
      }
      if (rec.decisionCid) priorSet.add(rec.decisionCid);
      if (rec.proposalId) priorSet.add(rec.proposalId);
      priorDecisionsByRef.set(refKey, priorSet);
    }
    if (rec.status !== 'draft') {
      lastVerifiedByRef.set(refKey, rec);
    }

    // Check trust status in importing vault.
    const isBundled = rec.provenance.bundled && rec.publisherId === BUNDLED_PROJECT_PUBLISHER_ID;
    const trust = isBundled ? 'trusted' : options.trustStatus ? await options.trustStatus(rec.publisherId, 'profiles') : 'untrusted';
    if (trust !== 'trusted') {
      pendingProfiles += 1;
      if (!importOpts.dryRun && line.envelope && !pendRepo.get(rec.provenance.statementCid)) {
        const expiresAt = new Date(Date.parse(importOpts.nowIso) + PENDING_TTL_MS).toISOString();
        pendRepo.put(
          rec.provenance.statementCid,
          {
            statementCid: rec.provenance.statementCid,
            statementType: JURISDICTION_PROFILE_TYPE,
            publisherId: rec.publisherId,
            code: rec.code,
            version: rec.version,
            ...(rec.proposalId ? { proposalId: rec.proposalId } : {}),
            envelope: line.envelope,
            ...(rec.provenance.originRelay ? { originRelay: rec.provenance.originRelay } : {}),
            receivedAt: importOpts.nowIso,
            expiresAt,
            reason: trust === 'paused' ? 'paused_publisher' : 'untrusted_publisher',
            status: 'pending',
          },
          { expectedRevision: 0 },
        );
      }
      continue;
    }

    if (rec.status === 'active') verifiedRefs.add(refKey);
    if (importOpts.dryRun) {
      importedProfiles += 1;
      continue;
    }
    const decRec = recordUsedDecision(tx, ref, rec.proposalId, rec.decisionCid);
    if (!decRec.ok) return decRec;
    const existing = pRepo.get(line.id);
    if (existing) {
      skippedIdentical += 1;
    } else {
      const r = pRepo.restore({
        id: line.id,
        revision: line.revision,
        tenantId: rec.tenantId,
        type: profileRepo.type,
        data: rec,
        createdAt: rec.createdAt,
        updatedAt: rec.updatedAt,
      });
      if (!r.ok) return r;
      if (r.value === 'identical') skippedIdentical += 1;
      else importedProfiles += 1;
    }
  }

  const fatal = rejected.find(
    (r) => r.errorCode === 'GOVERNANCE_PROFILE_BOUNDS' || r.errorCode === 'GOVERNANCE_PROFILE_PRIVACY_FLOOR',
  );
  if (fatal) {
    return err(
      profileError(fatal.errorCode as 'GOVERNANCE_PROFILE_BOUNDS' | 'GOVERNANCE_PROFILE_PRIVACY_FLOOR', {
        code: fatal.code,
        id: fatal.id,
      }),
    );
  }

  const restoredSelectionRefs: ProfileRef[] = [];
  const selLines = bundle.sections['governance.profile_selection'].lines;
  if (selLines.length > 0) {
    const selParsed = profileSelectionSchema.safeParse(selLines[0]!.record);
    if (selParsed.success) {
      const validEntries = selParsed.data.entries.filter((e) => verifiedRefs.has(profileRefKey(e.profileRef)));
      for (const e of validEntries) restoredSelectionRefs.push(e.profileRef);
      if (!importOpts.dryRun && (validEntries.length > 0 || selParsed.data.declaredAgeAtLeast !== undefined)) {
        const sRepo = tx.repo(selectionRepo);
        const existingSel = sRepo.get(SELECTION_RECORD_ID);
        sRepo.put(
          SELECTION_RECORD_ID,
          {
            entries: validEntries,
            ...(selParsed.data.declaredAgeAtLeast !== undefined ? { declaredAgeAtLeast: selParsed.data.declaredAgeAtLeast } : {}),
            updatedAt: importOpts.nowIso,
          },
          { expectedRevision: existingSel?.revision ?? 0 },
        );
      }
    }
  }

  return ok({
    dryRun: importOpts.dryRun,
    valid: rejected.length === 0,
    importedProfiles,
    pendingProfiles,
    readOnlyHistoryProfiles,
    skippedIdentical,
    restoredSelectionRefs,
    rejected,
  });
}

export const jurisdictionPrivacyClassification = () => DATA_CLASSIFICATION;
