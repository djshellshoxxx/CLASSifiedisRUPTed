// Merge table and Compare view logic for JurisdictionProfile (PS-145-02.R05, PS-145-03.R03, PS-145-04.R03).
import {
  BUNDLED_GENERIC_CODE,
  BUNDLED_GENERIC_PROFILE,
  BUNDLED_PROJECT_PUBLISHER_ID,
  DEFAULT_AUDIT_DAYS,
  DEFAULT_BREACH_HOURS,
  DEFAULT_EVIDENCE_DAYS,
  DEFAULT_STANDARD_PURGE_DAYS,
  type CashLimit,
  type JurisdictionProfile,
  type ProfileRef,
  type RequiredNotice,
  type ResolveAction,
  type RetentionFloorSnapshot,
} from './model.ts';

export type CompareDirection = 'stricter' | 'looser' | 'unchanged';

export interface CompareField {
  readonly field: string;
  readonly from: unknown;
  readonly to: unknown;
  readonly direction: CompareDirection;
}

export interface MergeSource {
  readonly profileRef: ProfileRef;
  readonly version: number;
  readonly field: string;
}

export interface EffectivePolicy {
  readonly evidenceDays: number;
  readonly standardPurgeDays: number;
  readonly auditDays: number;
  readonly minimumAge?: number;
  readonly ageGateApplies: boolean;
  readonly requiredNotices: RequiredNotice[];
  readonly restricted: boolean;
  readonly cashLimits: CashLimit[];
  readonly breachNotificationHours: number;
}

export interface ResolveOutput {
  readonly effective: EffectivePolicy;
  readonly sources: MergeSource[];
  readonly fallback: boolean;
}

const ALL_ACTIONS: readonly ResolveAction[] = ['publish', 'offer', 'giveaway'];

function expandActions(appliesTo: readonly string[] | undefined): Set<ResolveAction> {
  const out = new Set<ResolveAction>();
  if (!appliesTo) return out;
  for (const a of appliesTo) {
    if (a === 'all') {
      for (const x of ALL_ACTIONS) out.add(x);
    } else if (a === 'publish' || a === 'offer' || a === 'giveaway') {
      out.add(a);
    }
  }
  return out;
}

function compareScalarMax(from: number, to: number): CompareDirection {
  return to > from ? 'stricter' : to < from ? 'looser' : 'unchanged';
}

function compareScalarMin(from: number, to: number): CompareDirection {
  return to < from ? 'stricter' : to > from ? 'looser' : 'unchanged';
}

function compareSetMembership(fromItems: readonly string[], toItems: readonly string[]): CompareDirection {
  const fromSet = new Set(fromItems);
  const toSet = new Set(toItems);
  for (const x of fromSet) if (!toSet.has(x)) return 'looser';
  for (const x of toSet) if (!fromSet.has(x)) return 'stricter';
  return 'unchanged';
}

function compareAgeGateCategories(from: JurisdictionProfile, to: JurisdictionProfile): CompareDirection {
  const fGate = from.ageGate;
  const tGate = to.ageGate;
  if (!fGate && !tGate) return 'unchanged';
  if (!fGate && tGate) return 'stricter';
  if (fGate && !tGate) return 'looser';
  const fCats = fGate!.categoryIds;
  const tCats = tGate!.categoryIds;
  if (fCats === undefined && tCats === undefined) return 'unchanged';
  if (fCats === undefined && tCats !== undefined) return 'looser'; // narrowed from all categories to subset
  if (fCats !== undefined && tCats === undefined) return 'stricter'; // widened from subset to all categories
  return compareSetMembership(fCats!, tCats!);
}

const normNoticeCats = (ids?: readonly string[]): readonly string[] | undefined =>
  ids !== undefined && ids.length > 0 ? ids : undefined;

function compareNotices(fromNotices: readonly RequiredNotice[], toNotices: readonly RequiredNotice[]): CompareDirection {
  const fromMap = new Map(fromNotices.map((n) => [n.noticeId, n] as const));
  const toMap = new Map(toNotices.map((n) => [n.noticeId, n] as const));
  for (const id of fromMap.keys()) if (!toMap.has(id)) return 'looser';
  for (const id of toMap.keys()) if (!fromMap.has(id)) return 'stricter';
  for (const [id, fn] of fromMap) {
    const tn = toMap.get(id)!;
    const actionDir = compareSetMembership([...expandActions([fn.appliesTo])], [...expandActions([tn.appliesTo])]);
    if (actionDir === 'looser') return 'looser';
    const fCats = normNoticeCats(fn.categoryIds);
    const tCats = normNoticeCats(tn.categoryIds);
    if (fCats === undefined && tCats !== undefined) return 'looser';
    if (fCats !== undefined && tCats !== undefined) {
      const catDir = compareSetMembership(fCats, tCats);
      if (catDir === 'looser') return 'looser';
    }
  }
  for (const [id, fn] of fromMap) {
    const tn = toMap.get(id)!;
    const actionDir = compareSetMembership([...expandActions([fn.appliesTo])], [...expandActions([tn.appliesTo])]);
    if (actionDir === 'stricter') return 'stricter';
    const fCats = normNoticeCats(fn.categoryIds);
    const tCats = normNoticeCats(tn.categoryIds);
    if (fCats !== undefined && tCats === undefined) return 'stricter';
    if (fCats !== undefined && tCats !== undefined) {
      const catDir = compareSetMembership(fCats, tCats);
      if (catDir === 'stricter') return 'stricter';
    }
  }
  return 'unchanged';
}

function compareCashLimit(from: CashLimit | undefined, to: CashLimit | undefined): CompareDirection {
  if (!from && !to) return 'unchanged';
  if (!from && to) return 'stricter';
  if (from && !to) return 'looser';
  if (from!.currency !== to!.currency) return 'looser';
  return compareScalarMin(from!.amountMinor, to!.amountMinor);
}

/**
 * Compares two profile versions across every row of the merge table.
 */
export function compareProfiles(from: JurisdictionProfile, to: JurisdictionProfile): CompareField[] {
  const fromEv = from.retentionOverrides.evidenceDays ?? DEFAULT_EVIDENCE_DAYS;
  const toEv = to.retentionOverrides.evidenceDays ?? DEFAULT_EVIDENCE_DAYS;
  const fromPurge = from.retentionOverrides.standardPurgeDays ?? DEFAULT_STANDARD_PURGE_DAYS;
  const toPurge = to.retentionOverrides.standardPurgeDays ?? DEFAULT_STANDARD_PURGE_DAYS;
  const fromAudit = from.retentionOverrides.auditDays ?? DEFAULT_AUDIT_DAYS;
  const toAudit = to.retentionOverrides.auditDays ?? DEFAULT_AUDIT_DAYS;
  const fromBreach = from.breachNotificationHours ?? DEFAULT_BREACH_HOURS;
  const toBreach = to.breachNotificationHours ?? DEFAULT_BREACH_HOURS;

  const minAgeDir: CompareDirection =
    from.minimumAge === to.minimumAge
      ? 'unchanged'
      : from.minimumAge === undefined
        ? 'stricter'
        : to.minimumAge === undefined
          ? 'looser'
          : compareScalarMax(from.minimumAge, to.minimumAge);

  const fromActions = [...expandActions(from.ageGate?.appliesTo)].sort();
  const toActions = [...expandActions(to.ageGate?.appliesTo)].sort();

  return [
    { field: 'evidenceDays', from: fromEv, to: toEv, direction: compareScalarMax(fromEv, toEv) },
    { field: 'standardPurgeDays', from: fromPurge, to: toPurge, direction: compareScalarMin(fromPurge, toPurge) },
    { field: 'auditDays', from: fromAudit, to: toAudit, direction: compareScalarMax(fromAudit, toAudit) },
    { field: 'minimumAge', from: from.minimumAge ?? null, to: to.minimumAge ?? null, direction: minAgeDir },
    { field: 'ageGate.appliesTo', from: fromActions, to: toActions, direction: compareSetMembership(fromActions, toActions) },
    {
      field: 'ageGate.categoryIds',
      from: from.ageGate ? (from.ageGate.categoryIds ?? null) : null,
      to: to.ageGate ? (to.ageGate.categoryIds ?? null) : null,
      direction: compareAgeGateCategories(from, to),
    },
    { field: 'requiredNotices', from: from.requiredNotices, to: to.requiredNotices, direction: compareNotices(from.requiredNotices, to.requiredNotices) },
    {
      field: 'restrictedCategoryIds',
      from: from.restrictedCategoryIds,
      to: to.restrictedCategoryIds,
      direction: compareSetMembership(from.restrictedCategoryIds, to.restrictedCategoryIds),
    },
    { field: 'cashLimit', from: from.cashLimit ?? null, to: to.cashLimit ?? null, direction: compareCashLimit(from.cashLimit, to.cashLimit) },
    { field: 'breachNotificationHours', from: fromBreach, to: toBreach, direction: compareScalarMin(fromBreach, toBreach) },
  ];
}

export function looserFieldsBetween(from: JurisdictionProfile, to: JurisdictionProfile): string[] {
  return compareProfiles(from, to)
    .filter((f) => f.direction === 'looser')
    .map((f) => f.field);
}

export interface MergeCandidate {
  readonly profile: JurisdictionProfile;
  readonly retentionFloor?: RetentionFloorSnapshot;
  readonly retentionFloorHistory?: readonly RetentionFloorSnapshot[];
}

export interface MergeOptions {
  readonly regionCountry?: string;
  readonly categoryId?: string;
  readonly resolvedCategoryId?: string;
  readonly resolveCategoryId?: (id: string) => string | undefined;
  readonly action?: ResolveAction;
  readonly declaredAgeAtLeast?: number;
  readonly recordCreatedAt?: string;
  readonly forceFallback?: boolean;
}

function retentionForRecord(c: MergeCandidate, recordCreatedAt?: string): { evidenceDays: number; standardPurgeDays: number; auditDays: number } {
  const p = c.profile;
  let ev = p.retentionOverrides.evidenceDays ?? DEFAULT_EVIDENCE_DAYS;
  let purge = p.retentionOverrides.standardPurgeDays ?? DEFAULT_STANDARD_PURGE_DAYS;
  let audit = p.retentionOverrides.auditDays ?? DEFAULT_AUDIT_DAYS;
  if (recordCreatedAt !== undefined) {
    const createdMs = Date.parse(recordCreatedAt);
    const floors =
      c.retentionFloorHistory && c.retentionFloorHistory.length > 0
        ? c.retentionFloorHistory
        : c.retentionFloor
          ? [c.retentionFloor]
          : [];
    for (const floor of floors) {
      if (createdMs < Date.parse(floor.effectiveFrom)) {
        ev = Math.max(ev, floor.evidenceDays);
        purge = Math.min(purge, floor.standardPurgeDays);
        audit = Math.max(audit, floor.auditDays);
      }
    }
  }
  return { evidenceDays: ev, standardPurgeDays: purge, auditDays: audit };
}

/**
 * Merges 0..N selected/applicable profiles according to the fixed merge table, falling back to
 * the bundled generic profile when none apply.
 */
export function mergeProfiles(candidates: readonly MergeCandidate[], opts: MergeOptions = {}): ResolveOutput {
  const regional =
    opts.regionCountry !== undefined
      ? candidates.filter((c) => c.profile.countryCodes.length === 0 || c.profile.countryCodes.includes(opts.regionCountry!))
      : candidates;

  const onlyGeneric =
    regional.length > 0 &&
    regional.every(
      (c) => c.profile.publisherId === BUNDLED_PROJECT_PUBLISHER_ID && c.profile.code === BUNDLED_GENERIC_CODE,
    );
  const fallback = opts.forceFallback === true || regional.length === 0 || onlyGeneric;
  const active: readonly MergeCandidate[] = regional.length === 0 ? [{ profile: BUNDLED_GENERIC_PROFILE }] : regional;

  const sources: MergeSource[] = [];
  const addSource = (p: JurisdictionProfile, field: string) => {
    sources.push({ profileRef: { publisherId: p.publisherId, code: p.code }, version: p.version, field });
  };

  // 1. Retention overrides
  let bestEv = -Infinity;
  let bestEvProfile = active[0]!.profile;
  let bestPurge = Infinity;
  let bestPurgeProfile = active[0]!.profile;
  let bestAudit = -Infinity;
  let bestAuditProfile = active[0]!.profile;
  let bestBreach = Infinity;
  let bestBreachProfile = active[0]!.profile;

  for (const c of active) {
    const ret = retentionForRecord(c, opts.recordCreatedAt);
    if (ret.evidenceDays > bestEv) {
      bestEv = ret.evidenceDays;
      bestEvProfile = c.profile;
    }
    if (ret.standardPurgeDays < bestPurge) {
      bestPurge = ret.standardPurgeDays;
      bestPurgeProfile = c.profile;
    }
    if (ret.auditDays > bestAudit) {
      bestAudit = ret.auditDays;
      bestAuditProfile = c.profile;
    }
    const breach = c.profile.breachNotificationHours ?? DEFAULT_BREACH_HOURS;
    if (breach < bestBreach) {
      bestBreach = breach;
      bestBreachProfile = c.profile;
    }
  }
  addSource(bestEvProfile, 'evidenceDays');
  addSource(bestPurgeProfile, 'standardPurgeDays');
  addSource(bestAuditProfile, 'auditDays');
  addSource(bestBreachProfile, 'breachNotificationHours');

  // 2. Minimum age & ageGate (union of appliesTo, union of categoryIds where absent wins)
  let minimumAge: number | undefined;
  let minAgeProfile: JurisdictionProfile | undefined;
  const mergedGateActions = new Set<ResolveAction>();
  let allCategoriesGated = false;
  const mergedGateCategories = new Set<string>();
  const ageGateProfiles: JurisdictionProfile[] = [];

  for (const c of active) {
    const p = c.profile;
    if (p.minimumAge !== undefined) {
      if (minimumAge === undefined || p.minimumAge > minimumAge) {
        minimumAge = p.minimumAge;
        minAgeProfile = p;
      }
      if (p.ageGate) {
        ageGateProfiles.push(p);
        for (const a of expandActions(p.ageGate.appliesTo)) mergedGateActions.add(a);
        if (p.ageGate.categoryIds === undefined) {
          allCategoriesGated = true;
        } else {
          for (const id of p.ageGate.categoryIds) mergedGateCategories.add(id);
        }
      }
    }
  }
  if (minAgeProfile) addSource(minAgeProfile, 'minimumAge');
  for (const p of ageGateProfiles) addSource(p, 'ageGate');

  let ageGateApplies = false;
  if (minimumAge !== undefined && ageGateProfiles.length > 0 && opts.action !== undefined) {
    const actionMatched = mergedGateActions.has(opts.action);
    const catMatched =
      allCategoriesGated ||
      (opts.categoryId !== undefined && mergedGateCategories.has(opts.categoryId)) ||
      (opts.resolvedCategoryId !== undefined && mergedGateCategories.has(opts.resolvedCategoryId));
    const ageInsufficient = opts.declaredAgeAtLeast === undefined || opts.declaredAgeAtLeast < minimumAge;
    ageGateApplies = actionMatched && catMatched && ageInsufficient;
  }

  // 3. Required notices (union by noticeId, higher version wins)
  const noticesById = new Map<string, { notice: RequiredNotice; version: number; profile: JurisdictionProfile }>();
  for (const c of active) {
    const p = c.profile;
    for (const n of p.requiredNotices) {
      const existing = noticesById.get(n.noticeId);
      if (!existing || p.version > existing.version) {
        noticesById.set(n.noticeId, { notice: n, version: p.version, profile: p });
      }
    }
  }
  const noticeContributors = new Set<JurisdictionProfile>();
  const filteredNotices: RequiredNotice[] = [];
  for (const { notice, profile } of noticesById.values()) {
    const actionOk = opts.action === undefined || notice.appliesTo === 'all' || notice.appliesTo === opts.action;
    const catOk =
      opts.categoryId === undefined ||
      notice.categoryIds === undefined ||
      notice.categoryIds.length === 0 ||
      notice.categoryIds.includes(opts.categoryId) ||
      (opts.resolvedCategoryId !== undefined && notice.categoryIds.includes(opts.resolvedCategoryId));
    if (actionOk && catOk) {
      filteredNotices.push(notice);
      noticeContributors.add(profile);
    }
  }
  filteredNotices.sort((a, b) => a.noticeId.localeCompare(b.noticeId));
  for (const p of noticeContributors) addSource(p, 'requiredNotices');

  // 4. Restricted category ids (union, excluding scope_unresolved, following retired aliases)
  const resolvedRestricted = new Set<string>();
  for (const c of active) {
    const p = c.profile;
    const unresolved = new Set(p.unresolvedCategoryIds);
    let contributed = false;
    for (const id of p.restrictedCategoryIds) {
      if (!unresolved.has(id)) {
        resolvedRestricted.add(id);
        const canonical = opts.resolveCategoryId?.(id);
        if (canonical !== undefined) resolvedRestricted.add(canonical);
        contributed = true;
      }
    }
    if (contributed) addSource(p, 'restrictedCategoryIds');
  }
  const restricted =
    opts.categoryId !== undefined &&
    (resolvedRestricted.has(opts.categoryId) ||
      (opts.resolvedCategoryId !== undefined && resolvedRestricted.has(opts.resolvedCategoryId)));

  // 5. Cash limits (min per currency; different currencies all returned)
  const cashByCurrency = new Map<string, { limit: CashLimit; profile: JurisdictionProfile }>();
  for (const c of active) {
    const cl = c.profile.cashLimit;
    if (!cl) continue;
    const existing = cashByCurrency.get(cl.currency);
    if (!existing || cl.amountMinor < existing.limit.amountMinor) {
      cashByCurrency.set(cl.currency, { limit: cl, profile: c.profile });
    }
  }
  const cashLimits = [...cashByCurrency.values()]
    .sort((a, b) => a.limit.currency.localeCompare(b.limit.currency))
    .map((x) => {
      addSource(x.profile, 'cashLimit');
      return x.limit;
    });

  return {
    effective: {
      evidenceDays: bestEv,
      standardPurgeDays: bestPurge,
      auditDays: bestAudit,
      ...(minimumAge !== undefined ? { minimumAge } : {}),
      ageGateApplies,
      requiredNotices: filteredNotices,
      restricted,
      cashLimits,
      breachNotificationHours: bestBreach,
    },
    sources,
    fallback,
  };
}
