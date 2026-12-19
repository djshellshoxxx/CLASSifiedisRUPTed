import { appError, err, ok, type AppError, type Result } from '@classrup/kernel';
import {
  GAP_BUFFER_MS,
  RECOVERY_MISSING_NOTICE_MS,
  RECOVERY_WAIT_MS,
  clampRevokesEffectiveAt,
  portableDocErrors,
  revokedKeyHash,
  verifyPortableDoc,
  type DeviceKeyEntry,
  type PortableIdentityEnvelope,
  type RevokeReason,
} from './statement.ts';

export type PortableDocStatus =
  | 'verifying'
  | 'current'
  | 'gap_pending'
  | 'recovery_pending'
  | 'stale'
  | 'expired'
  | 'superseded'
  | 'history'
  | 'contested';

export type ContestReason =
  | 'fork'
  | 'rollback'
  | 'two_recoveries'
  | 'recovery_disputed'
  | 'missing_notice'
  | 'early_revocation';

export interface DocProvenance {
  readonly receivedAt: string;
  readonly originRelay?: string;
  readonly via: readonly string[];
  readonly relayReceiptAt?: string;
}

export interface StoredPortableDoc {
  readonly document: PortableIdentityEnvelope;
  readonly cid: string;
  readonly did: string;
  readonly seq: number;
  readonly status: PortableDocStatus;
  readonly contestReason?: ContestReason;
  readonly gap: boolean;
  readonly earliestEvidenceAt: string;
  readonly firstSeenAt: string;
  readonly provenance: DocProvenance;
}

export interface RevokedUnionEntry {
  readonly publicKey?: string;
  readonly keyHash: string;
  readonly effectiveRevokedAt: string;
  readonly clamped: boolean;
  readonly learnedAt: string;
  readonly revokeReason?: RevokeReason;
  readonly revocationCid?: string;
}

export interface RecoveryNoticeRecord {
  readonly did: string;
  readonly noticeCid: string;
  readonly newDevicePublicKey: string;
  readonly notBeforeClaim: string;
  readonly firstSeenAt: string;
  readonly disputeCids: readonly string[];
}

export interface KeyStatusResult {
  readonly status: 'active' | 'revoked' | 'pending' | 'unknown';
  readonly effectiveRevokedAt?: string;
  readonly clamped?: boolean;
  readonly learnedAt?: string;
  readonly keyFirstSeenAt?: string;
  readonly contested: boolean;
  readonly recoveryPending: boolean;
}

export interface ReceiveResult {
  readonly docId: string;
  readonly did: string;
  readonly seq: number;
  readonly status: PortableDocStatus;
  readonly contestReason?: ContestReason;
}

interface DidState {
  firstSeenAt: string;
  current?: StoredPortableDoc;
  contested: boolean;
  contestReason?: ContestReason;
  readonly docsByCid: Map<string, StoredPortableDoc>;
  readonly docsBySeq: Map<number, StoredPortableDoc[]>;
  readonly revokedByHash: Map<string, RevokedUnionEntry>;
  readonly keyFirstSeen: Map<string, string>;
  readonly pendingKeys: Set<string>;
  readonly recoveryNotices: Map<string, RecoveryNoticeRecord>;
  readonly gapBuffered: Map<string, StoredPortableDoc>;
  readonly recoveryBuffered: Map<
    string,
    { doc: StoredPortableDoc; noticeCids: readonly string[]; hasMissingNoticeCid: boolean }
  >;
}

function getOrCreate(states: Map<string, DidState>, did: string, firstSeenAt: string): DidState {
  let state = states.get(did);
  if (!state) {
    state = {
      firstSeenAt,
      contested: false,
      docsByCid: new Map(),
      docsBySeq: new Map(),
      revokedByHash: new Map(),
      keyFirstSeen: new Map(),
      pendingKeys: new Set(),
      recoveryNotices: new Map(),
      gapBuffered: new Map(),
      recoveryBuffered: new Map(),
    };
    states.set(did, state);
  }
  return state;
}

function recordBySeq(state: DidState, stored: StoredPortableDoc): void {
  const list = state.docsBySeq.get(stored.seq) ?? [];
  list.push(stored);
  state.docsBySeq.set(stored.seq, list);
  state.docsByCid.set(stored.cid, stored);
}

function absorbRevocations(state: DidState, doc: PortableIdentityEnvelope, earliestEvidenceAt: string): void {
  for (const entry of doc.payload.deviceKeys) {
    if (entry.status !== 'revoked' || !entry.revokesEffectiveAt) continue;
    const keyHash = revokedKeyHash(entry.publicKey);
    const { effectiveRevokedAt, clamped } = clampRevokesEffectiveAt(entry.revokesEffectiveAt, earliestEvidenceAt);
    const existing = state.revokedByHash.get(keyHash);
    if (!existing) {
      state.revokedByHash.set(keyHash, {
        publicKey: entry.publicKey,
        keyHash,
        effectiveRevokedAt,
        clamped,
        learnedAt: earliestEvidenceAt,
        ...(entry.revokeReason ? { revokeReason: entry.revokeReason } : {}),
        ...(entry.recoveryNoticeCid ? { revocationCid: entry.recoveryNoticeCid } : {}),
      });
    } else if (!existing.publicKey) {
      state.revokedByHash.set(keyHash, { ...existing, publicKey: entry.publicKey });
    }
    state.pendingKeys.delete(entry.publicKey);
  }
  for (const keyHash of doc.payload.revokedKeyHashes) {
    if (!state.revokedByHash.has(keyHash)) {
      state.revokedByHash.set(keyHash, {
        keyHash,
        effectiveRevokedAt: earliestEvidenceAt,
        clamped: false,
        learnedAt: earliestEvidenceAt,
      });
    }
  }
}

function recordActiveFirstSeen(state: DidState, doc: PortableIdentityEnvelope, seenAt: string): void {
  for (const entry of doc.payload.deviceKeys) {
    if (entry.status !== 'active') continue;
    if (!state.keyFirstSeen.has(entry.publicKey)) {
      state.keyFirstSeen.set(entry.publicKey, seenAt);
    }
    state.pendingKeys.delete(entry.publicKey);
  }
}

function hasRollback(state: DidState, doc: PortableIdentityEnvelope): boolean {
  return doc.payload.deviceKeys.some(
    entry => entry.status === 'active' && state.revokedByHash.has(revokedKeyHash(entry.publicKey)),
  );
}

function newlyRevokedRecoveryEntries(state: DidState, doc: PortableIdentityEnvelope): DeviceKeyEntry[] {
  return doc.payload.deviceKeys.filter(
    entry =>
      entry.status === 'revoked' &&
      entry.revokeReason === 'recovery' &&
      !state.revokedByHash.has(revokedKeyHash(entry.publicKey)),
  );
}

function docCarriesAllRevocations(state: DidState, doc: PortableIdentityEnvelope): boolean {
  const presentHashes = new Set<string>(doc.payload.revokedKeyHashes);
  for (const entry of doc.payload.deviceKeys) {
    if (entry.status === 'revoked') {
      presentHashes.add(revokedKeyHash(entry.publicKey));
    }
  }
  for (const hash of state.revokedByHash.keys()) {
    if (!presentHashes.has(hash)) return false;
  }
  return true;
}

function setCurrentContested(state: DidState, stored: StoredPortableDoc, reason: ContestReason): void {
  state.contested = true;
  state.contestReason = reason;
  const contestedDoc: StoredPortableDoc = { ...stored, status: 'contested', contestReason: reason };
  state.docsByCid.set(contestedDoc.cid, contestedDoc);
  state.current = contestedDoc;
  if (state.docsBySeq.has(contestedDoc.seq)) {
    const updated = state.docsBySeq.get(contestedDoc.seq)!.map(d => (d.cid === contestedDoc.cid ? contestedDoc : d));
    state.docsBySeq.set(contestedDoc.seq, updated);
  }
}

function markSuperseded(state: DidState, doc: StoredPortableDoc | undefined): void {
  if (!doc || doc.status === 'superseded') return;
  const superseded: StoredPortableDoc = { ...doc, status: 'superseded' };
  state.docsByCid.set(superseded.cid, superseded);
  const seqList = state.docsBySeq.get(superseded.seq);
  if (seqList) {
    state.docsBySeq.set(
      superseded.seq,
      seqList.map(d => (d.cid === superseded.cid ? superseded : d)),
    );
  }
}

export function createPortableDocStore() {
  const states = new Map<string, DidState>();

  function receive(input: unknown, provenance: DocProvenance): Result<ReceiveResult, AppError> {
    const evidenceAt = provenance.relayReceiptAt ?? provenance.receivedAt;
    const verified = verifyPortableDoc(input, { now: provenance.receivedAt });
    if (!verified.ok) return verified;
    const doc = verified.value;
    const state = getOrCreate(states, doc.author, provenance.receivedAt);

    const existing = state.docsByCid.get(doc.cid);
    if (existing) {
      return ok({
        docId: existing.cid,
        did: existing.did,
        seq: existing.seq,
        status: existing.status,
        ...(existing.contestReason ? { contestReason: existing.contestReason } : {}),
      });
    }

    // Check rollback against grow-only revokedUnion before mutating union with new doc.
    const rollback = hasRollback(state, doc);

    // Check recovery-driven revocations BEFORE absorbing them into revokedUnion so hold applies.
    const recoveryEntries = newlyRevokedRecoveryEntries(state, doc);

    // Fork check: same seq with different cid, OR two docs claiming the same non-null prev.
    const sameSeq = state.docsBySeq.get(doc.seq) ?? [];
    const samePrev =
      doc.prev !== null && [...state.docsByCid.values()].some(d => d.document.prev === doc.prev && d.cid !== doc.cid);
    const isFork = sameSeq.length > 0 || samePrev;

    if (isFork) {
      absorbRevocations(state, doc, evidenceAt);
      const stored: StoredPortableDoc = {
        document: doc,
        cid: doc.cid,
        did: doc.author,
        seq: doc.seq,
        status: 'contested',
        contestReason: 'fork',
        gap: false,
        earliestEvidenceAt: evidenceAt,
        firstSeenAt: state.firstSeenAt,
        provenance,
      };
      recordBySeq(state, stored);
      setCurrentContested(state, stored, 'fork');
      return ok({ docId: stored.cid, did: stored.did, seq: stored.seq, status: 'contested', contestReason: 'fork' });
    }

    if (rollback) {
      absorbRevocations(state, doc, evidenceAt);
      const stored: StoredPortableDoc = {
        document: doc,
        cid: doc.cid,
        did: doc.author,
        seq: doc.seq,
        status: 'contested',
        contestReason: 'rollback',
        gap: false,
        earliestEvidenceAt: evidenceAt,
        firstSeenAt: state.firstSeenAt,
        provenance,
      };
      recordBySeq(state, stored);
      setCurrentContested(state, stored, 'rollback');
      return ok({ docId: stored.cid, did: stored.did, seq: stored.seq, status: 'contested', contestReason: 'rollback' });
    }

    // First contact (trust on first use).
    if (!state.current) {
      absorbRevocations(state, doc, evidenceAt);
      recordActiveFirstSeen(state, doc, evidenceAt);
      const stored: StoredPortableDoc = {
        document: doc,
        cid: doc.cid,
        did: doc.author,
        seq: doc.seq,
        status: 'current',
        gap: false,
        earliestEvidenceAt: evidenceAt,
        firstSeenAt: state.firstSeenAt,
        provenance,
      };
      recordBySeq(state, stored);
      state.current = stored;
      return ok({ docId: stored.cid, did: stored.did, seq: stored.seq, status: 'current' });
    }

    // Lower seq: store as history and absorb any revocations into grow-only union.
    if (doc.seq < state.current.seq) {
      absorbRevocations(state, doc, evidenceAt);
      const stored: StoredPortableDoc = {
        document: doc,
        cid: doc.cid,
        did: doc.author,
        seq: doc.seq,
        status: 'history',
        gap: false,
        earliestEvidenceAt: evidenceAt,
        firstSeenAt: state.firstSeenAt,
        provenance,
      };
      recordBySeq(state, stored);
      return ok({ docId: stored.cid, did: stored.did, seq: stored.seq, status: 'history' });
    }

    // Recovery-driven revocations: validate chain/prev, check ALL notices, and hold without promoting state.current.
    if (recoveryEntries.length > 0) {
      if (doc.seq !== state.current.seq + 1 || doc.prev !== state.current.cid) {
        return err(portableDocErrors.make('IDENTITY_DOC_CHAIN_INVALID'));
      }
      const noticeCids: string[] = [];
      let hasMissingNoticeCid = false;
      for (const entry of recoveryEntries) {
        if (!entry.recoveryNoticeCid) {
          hasMissingNoticeCid = true;
          continue;
        }
        if (!noticeCids.includes(entry.recoveryNoticeCid)) {
          noticeCids.push(entry.recoveryNoticeCid);
        }
        const notice = state.recoveryNotices.get(entry.recoveryNoticeCid);
        if (notice && Date.parse(doc.payload.issuedAt) < Date.parse(notice.notBeforeClaim)) {
          const stored: StoredPortableDoc = {
            document: doc,
            cid: doc.cid,
            did: doc.author,
            seq: doc.seq,
            status: 'contested',
            contestReason: 'early_revocation',
            gap: false,
            earliestEvidenceAt: evidenceAt,
            firstSeenAt: state.firstSeenAt,
            provenance,
          };
          recordBySeq(state, stored);
          setCurrentContested(state, stored, 'early_revocation');
          return ok({
            docId: stored.cid,
            did: stored.did,
            seq: stored.seq,
            status: 'contested',
            contestReason: 'early_revocation',
          });
        }
        if (notice && notice.disputeCids.length > 0) {
          const stored: StoredPortableDoc = {
            document: doc,
            cid: doc.cid,
            did: doc.author,
            seq: doc.seq,
            status: 'contested',
            contestReason: 'recovery_disputed',
            gap: false,
            earliestEvidenceAt: evidenceAt,
            firstSeenAt: state.firstSeenAt,
            provenance,
          };
          recordBySeq(state, stored);
          setCurrentContested(state, stored, 'recovery_disputed');
          return ok({
            docId: stored.cid,
            did: stored.did,
            seq: stored.seq,
            status: 'contested',
            contestReason: 'recovery_disputed',
          });
        }
      }
      const stored: StoredPortableDoc = {
        document: doc,
        cid: doc.cid,
        did: doc.author,
        seq: doc.seq,
        status: 'recovery_pending',
        gap: false,
        earliestEvidenceAt: evidenceAt,
        firstSeenAt: state.firstSeenAt,
        provenance,
      };
      recordBySeq(state, stored);
      state.recoveryBuffered.set(stored.cid, { doc: stored, noticeCids, hasMissingNoticeCid });
      for (const entry of doc.payload.deviceKeys) {
        if (entry.status === 'active') state.pendingKeys.add(entry.publicKey);
      }
      return ok({ docId: stored.cid, did: stored.did, seq: stored.seq, status: 'recovery_pending' });
    }

    // Gap: higher than current.seq + 1. Revocations apply at once; additions stay pending for 24h.
    if (doc.seq > state.current.seq + 1) {
      absorbRevocations(state, doc, evidenceAt);
      for (const entry of doc.payload.deviceKeys) {
        if (entry.status === 'active' && !state.keyFirstSeen.has(entry.publicKey)) {
          state.pendingKeys.add(entry.publicKey);
        }
      }
      const stored: StoredPortableDoc = {
        document: doc,
        cid: doc.cid,
        did: doc.author,
        seq: doc.seq,
        status: 'gap_pending',
        gap: true,
        earliestEvidenceAt: evidenceAt,
        firstSeenAt: state.firstSeenAt,
        provenance,
      };
      recordBySeq(state, stored);
      state.gapBuffered.set(stored.cid, stored);
      return ok({ docId: stored.cid, did: stored.did, seq: stored.seq, status: 'gap_pending' });
    }

    // Normal next sequence: verify prev links to current.cid.
    if (doc.prev !== state.current.cid) {
      return err(portableDocErrors.make('IDENTITY_DOC_CHAIN_INVALID'));
    }

    absorbRevocations(state, doc, evidenceAt);
    recordActiveFirstSeen(state, doc, evidenceAt);
    markSuperseded(state, state.current);
    const stored: StoredPortableDoc = {
      document: doc,
      cid: doc.cid,
      did: doc.author,
      seq: doc.seq,
      status: 'current',
      gap: false,
      earliestEvidenceAt: evidenceAt,
      firstSeenAt: state.firstSeenAt,
      provenance,
    };
    recordBySeq(state, stored);
    state.current = stored;
    return ok({ docId: stored.cid, did: stored.did, seq: stored.seq, status: 'current' });
  }

  /** V10: Resolve a contested DID by chaining from one competing version and carrying every branch's revocations. */
  function resolve(input: unknown, provenance: DocProvenance): Result<ReceiveResult, AppError> {
    const evidenceAt = provenance.relayReceiptAt ?? provenance.receivedAt;
    const verified = verifyPortableDoc(input, { now: provenance.receivedAt });
    if (!verified.ok) return verified;
    const doc = verified.value;
    const state = states.get(doc.author);
    if (!state || !state.contested) {
      return err(appError('CONFLICT_STATE'));
    }
    const prev = doc.prev ? state.docsByCid.get(doc.prev) : undefined;
    if (!prev) {
      return err(portableDocErrors.make('IDENTITY_DOC_CHAIN_INVALID'));
    }
    const maxCompetedSeq = Math.max(0, ...state.docsBySeq.keys());
    if (doc.seq <= maxCompetedSeq || doc.seq !== prev.seq + 1) {
      return err(portableDocErrors.make('IDENTITY_DOC_CHAIN_INVALID'));
    }
    if (!docCarriesAllRevocations(state, doc)) {
      return err(portableDocErrors.make('IDENTITY_DOC_CHAIN_INVALID'));
    }
    if (hasRollback(state, doc)) {
      return err(portableDocErrors.make('IDENTITY_DOC_CHAIN_INVALID'));
    }
    absorbRevocations(state, doc, evidenceAt);
    recordActiveFirstSeen(state, doc, evidenceAt);
    state.gapBuffered.clear();
    state.recoveryBuffered.clear();
    state.pendingKeys.clear();
    markSuperseded(state, state.current);
    state.contested = false;
    state.contestReason = undefined;
    const stored: StoredPortableDoc = {
      document: doc,
      cid: doc.cid,
      did: doc.author,
      seq: doc.seq,
      status: 'current',
      gap: false,
      earliestEvidenceAt: evidenceAt,
      firstSeenAt: state.firstSeenAt,
      provenance,
    };
    recordBySeq(state, stored);
    state.current = stored;
    return ok({ docId: stored.cid, did: stored.did, seq: stored.seq, status: 'current' });
  }

  function recordRecoveryNotice(notice: Omit<RecoveryNoticeRecord, 'disputeCids'>): void {
    const state = getOrCreate(states, notice.did, notice.firstSeenAt);
    if (!state.recoveryNotices.has(notice.noticeCid)) {
      state.recoveryNotices.set(notice.noticeCid, { ...notice, disputeCids: [] });
    }
  }

  function recordRecoveryDispute(params: {
    readonly did: string;
    readonly disputeCid: string;
    readonly signerKey: string;
    readonly noticeCid?: string;
  }): Result<void, AppError> {
    const state = states.get(params.did);
    if (!state) return err(appError('NOT_FOUND'));
    let signerHash: string;
    try {
      signerHash = revokedKeyHash(params.signerKey);
    } catch {
      return err(appError('FORBIDDEN'));
    }
    if (
      !state.keyFirstSeen.has(params.signerKey) ||
      state.revokedByHash.has(signerHash) ||
      state.pendingKeys.has(params.signerKey)
    ) {
      return err(appError('FORBIDDEN'));
    }
    if (params.noticeCid) {
      const notice = state.recoveryNotices.get(params.noticeCid);
      if (notice && notice.newDevicePublicKey === params.signerKey) {
        return err(appError('FORBIDDEN'));
      }
      if (notice && !notice.disputeCids.includes(params.disputeCid) && notice.disputeCids.length < 8) {
        state.recoveryNotices.set(params.noticeCid, {
          ...notice,
          disputeCids: [...notice.disputeCids, params.disputeCid],
        });
      }
    }
    for (const [cid, entry] of [...state.recoveryBuffered.entries()]) {
      if (!params.noticeCid || entry.noticeCids.includes(params.noticeCid)) {
        state.recoveryBuffered.delete(cid);
        setCurrentContested(state, entry.doc, 'recovery_disputed');
      }
    }
    return ok(undefined);
  }

  function advanceTimers(now: string | number): StoredPortableDoc[] {
    const nowMs = typeof now === 'number' ? now : Date.parse(now);
    if (!Number.isFinite(nowMs)) return [];
    const nowIso = new Date(nowMs).toISOString();
    const promoted: StoredPortableDoc[] = [];

    for (const state of states.values()) {
      for (const [cid, buffered] of [...state.gapBuffered.entries()]) {
        if (state.contested) break;
        if (nowMs - Date.parse(buffered.earliestEvidenceAt) >= GAP_BUFFER_MS) {
          state.gapBuffered.delete(cid);
          if (!state.current || buffered.seq > state.current.seq) {
            markSuperseded(state, state.current);
            recordActiveFirstSeen(state, buffered.document, nowIso);
            const activeDoc: StoredPortableDoc = { ...buffered, status: 'current', gap: true };
            state.docsByCid.set(cid, activeDoc);
            state.current = activeDoc;
            promoted.push(activeDoc);
          }
        }
      }

      for (const [cid, entry] of [...state.recoveryBuffered.entries()]) {
        if (state.contested) continue;
        const notices = entry.noticeCids.map(nCid => state.recoveryNotices.get(nCid));
        const hasMissing = entry.hasMissingNoticeCid || notices.some(n => !n);
        if (hasMissing) {
          if (nowMs - Date.parse(entry.doc.earliestEvidenceAt) >= RECOVERY_MISSING_NOTICE_MS) {
            state.recoveryBuffered.delete(cid);
            setCurrentContested(state, entry.doc, 'missing_notice');
          }
          continue;
        }
        const presentNotices = notices as RecoveryNoticeRecord[];
        if (presentNotices.some(n => n.disputeCids.length > 0)) {
          state.recoveryBuffered.delete(cid);
          setCurrentContested(state, entry.doc, 'recovery_disputed');
          continue;
        }
        if (presentNotices.every(n => nowMs - Date.parse(n.firstSeenAt) >= RECOVERY_WAIT_MS)) {
          state.recoveryBuffered.delete(cid);
          absorbRevocations(state, entry.doc.document, nowIso);
          recordActiveFirstSeen(state, entry.doc.document, nowIso);
          markSuperseded(state, state.current);
          const activeDoc: StoredPortableDoc = { ...entry.doc, status: 'current' };
          state.docsByCid.set(cid, activeDoc);
          state.current = activeDoc;
          promoted.push(activeDoc);
        }
      }
    }
    return promoted;
  }

  function keyStatus(did: string, publicKeyB64: string, at?: string): KeyStatusResult | undefined {
    const state = states.get(did);
    if (!state) return undefined;
    const recoveryPending = state.recoveryBuffered.size > 0;
    let keyHash: string;
    try {
      keyHash = revokedKeyHash(publicKeyB64);
    } catch {
      return {
        status: 'unknown',
        learnedAt: state.firstSeenAt,
        contested: state.contested,
        recoveryPending,
      };
    }
    const atMs = at !== undefined ? Date.parse(at) : undefined;
    if (atMs !== undefined && !Number.isFinite(atMs)) {
      return {
        status: 'unknown',
        learnedAt: state.firstSeenAt,
        contested: state.contested,
        recoveryPending,
      };
    }
    const revoked = state.revokedByHash.get(keyHash);
    const keyFirstSeenAt = state.keyFirstSeen.get(publicKeyB64);

    if (revoked) {
      const effMs = Date.parse(revoked.effectiveRevokedAt);
      if (atMs !== undefined && atMs < effMs) {
        return {
          status: 'active',
          effectiveRevokedAt: revoked.effectiveRevokedAt,
          clamped: revoked.clamped,
          learnedAt: revoked.learnedAt,
          ...(keyFirstSeenAt ? { keyFirstSeenAt } : {}),
          contested: state.contested,
          recoveryPending,
        };
      }
      return {
        status: 'revoked',
        effectiveRevokedAt: revoked.effectiveRevokedAt,
        clamped: revoked.clamped,
        learnedAt: revoked.learnedAt,
        ...(keyFirstSeenAt ? { keyFirstSeenAt } : {}),
        contested: state.contested,
        recoveryPending,
      };
    }

    if (state.pendingKeys.has(publicKeyB64)) {
      return {
        status: 'pending',
        learnedAt: state.firstSeenAt,
        contested: state.contested,
        recoveryPending,
      };
    }

    if (keyFirstSeenAt) {
      return {
        status: 'active',
        learnedAt: state.firstSeenAt,
        keyFirstSeenAt,
        contested: state.contested,
        recoveryPending,
      };
    }

    return {
      status: 'unknown',
      learnedAt: state.firstSeenAt,
      contested: state.contested,
      recoveryPending,
    };
  }

  function findByKey(publicKeyB64: string): Array<{ did: string; status: 'active' | 'revoked' | 'pending' | 'contested'; seq: number }> {
    try {
      revokedKeyHash(publicKeyB64);
    } catch {
      return [];
    }
    const out: Array<{ did: string; status: 'active' | 'revoked' | 'pending' | 'contested'; seq: number }> = [];
    for (const [did, state] of states.entries()) {
      const ks = keyStatus(did, publicKeyB64);
      if (!ks || ks.status === 'unknown') continue;
      out.push({
        did,
        status: state.contested ? 'contested' : ks.status,
        seq: state.current?.seq ?? 0,
      });
    }
    return out;
  }

  function linked(didA: string, didB: string): boolean {
    if (didA === didB) return true;
    const a = states.get(didA);
    const b = states.get(didB);
    if (!a || !b) return false;
    const keysA = new Set<string>([...a.keyFirstSeen.keys(), ...a.revokedByHash.keys()]);
    for (const k of b.keyFirstSeen.keys()) {
      if (keysA.has(k) || keysA.has(revokedKeyHash(k))) return true;
    }
    for (const h of b.revokedByHash.keys()) {
      if (keysA.has(h)) return true;
    }
    return false;
  }

  return {
    receive,
    resolve,
    recordRecoveryNotice,
    recordRecoveryDispute,
    advanceTimers,
    getCurrent: (did: string) => states.get(did)?.current,
    getHistory: (did: string) => {
      const state = states.get(did);
      return state ? [...state.docsByCid.values()].sort((a, b) => a.seq - b.seq) : [];
    },
    listContested: () =>
      [...states.entries()]
        .filter(([, s]) => s.contested)
        .map(([did, s]) => ({
          did,
          contestReason: s.contestReason,
          versions: [...s.docsByCid.values()].sort((a, b) => a.seq - b.seq),
        })),
    keyStatus,
    findByKey,
    linked,
  };
}
