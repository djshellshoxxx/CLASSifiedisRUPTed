// F07.S02.M01 Portable identity document commands, queries, events, repos, and provided/injected ports.
import {
  appError,
  decodableDid,
  defineCommand,
  defineEvent,
  defineQuery,
  defineRepo,
  err,
  ok,
  timestamp,
  z,
  type Actor,
  type AppError,
  type CommandContext,
  type Result,
} from '@classrup/kernel';
import { encodeBase64url, publicKeyFromDid } from '@classrup/security';
import {
  keyRevocationStatementSchema,
  verifyKeyRevocationStatement,
  type ConsentCheckPort,
  type KeyRevocationStatement,
} from '../../accounts/pseudonyms/index.ts';
import {
  EXPIRY_MS,
  MAX_ACTIVE_DEVICE_KEYS,
  MAX_DEVICE_KEY_ENTRIES,
  MAX_RELAYS,
  MAX_REVOKED_KEY_HASHES,
  REVOKE_REASONS,
  clampRevokesEffectiveAt,
  portableDocErrors,
  portableIdentityEnvelopeSchema,
  revokedKeyHash,
  signPortableDoc,
  verifyPortableDoc,
  type DeviceKeyEntry,
  type PortableIdentityEnvelope,
  type RevokeReason,
} from './statement.ts';
import {
  createPortableDocStore,
  type DocProvenance,
  type KeyStatusResult,
  type PortableDocStatus,
  type StoredPortableDoc,
} from './store.ts';

export const PORTABLE_MODULE = 'F07.S02.M01';
export const STALE_AGE_MS = 150 * 86_400_000;
export const MAX_RELAY_VERSIONS_PER_DID = 20;
export const MAX_PUBLISH_PER_HOUR_PER_DID = 10;
export const MAX_PUBLISH_PER_HOUR_PER_IP = 100;
export const MAX_PUBLISH_REVOCATIONS = 20;

const B64_32_RE = /^[A-Za-z0-9_-]{43}$/;
const CID_RE = /^sha256-[A-Za-z0-9_-]{43}$/;

export const portableDocRecordSchema = z.strictObject({
  did: decodableDid(),
  seq: z.int().min(1),
  cid: z.string().regex(CID_RE),
  status: z.enum([
    'verifying',
    'current',
    'gap_pending',
    'recovery_pending',
    'stale',
    'expired',
    'superseded',
    'history',
    'contested',
  ]),
  origin: z.enum(['own', 'received', 'relay_stored']),
  document: portableIdentityEnvelopeSchema,
  earliestEvidenceAt: timestamp(),
  firstSeenAt: timestamp(),
  gap: z.boolean(),
  contestReason: z
    .enum(['fork', 'rollback', 'two_recoveries', 'recovery_disputed', 'missing_notice', 'early_revocation'])
    .optional(),
  provenance: z.strictObject({
    originRelay: z.string().max(255).optional(),
    via: z.array(z.string().max(255)).max(32),
    receivedAt: timestamp(),
    relayReceiptAt: timestamp().optional(),
  }),
  revocationCids: z.array(z.string().regex(CID_RE)).max(64).optional(),
  createdAt: timestamp(),
  updatedAt: timestamp(),
});
export type PortableDocRecordData = z.output<typeof portableDocRecordSchema>;

export const portableDocRepo = defineRepo({
  type: 'identity.portable_doc',
  schema: portableDocRecordSchema,
  indexes: {
    did: d => d.did,
    cid: d => d.cid,
    status: d => d.status,
    origin: d => d.origin,
  },
});

export const portableDocPublishedEvent = defineEvent(
  'identity.portable_doc.published',
  1,
  'P0',
  z.strictObject({
    did: decodableDid(),
    seq: z.int().min(1),
    cid: z.string().regex(CID_RE),
    origin: z.enum(['own', 'received', 'relay_stored']),
    status: z.enum([
      'verifying',
      'current',
      'gap_pending',
      'recovery_pending',
      'stale',
      'expired',
      'superseded',
      'history',
      'contested',
    ]),
    addedKeys: z.array(z.string().regex(B64_32_RE)).max(MAX_DEVICE_KEY_ENTRIES),
    revokedKeys: z
      .array(
        z.strictObject({
          publicKey: z.string().regex(B64_32_RE),
          revokesEffectiveAt: timestamp(),
          clamped: z.boolean(),
          revokeReason: z.enum(REVOKE_REASONS).optional(),
        }),
      )
      .max(MAX_DEVICE_KEY_ENTRIES),
    gap: z.boolean(),
    issuedAt: timestamp(),
  }),
);

// Provided & injected ports
export interface KeyStatusPort {
  isActive(did: string, publicKey: string, at?: string): Promise<boolean> | boolean;
  keyStatus(did: string, publicKey: string, at?: string): Promise<KeyStatusResult | undefined> | KeyStatusResult | undefined;
}

export interface KeyLinkagePort {
  linked(didA: string, didB: string): Promise<Result<boolean, AppError>> | Result<boolean, AppError>;
}

export interface IdentityRefreshPort {
  refresh(
    did: string,
    relays: readonly string[],
    nowIso?: string,
  ): Promise<Result<{ readonly did: string; readonly updated: boolean; readonly seq?: number }, AppError>>;
}

export interface BlockFilterPort {
  isBlocked(did: string): Promise<boolean> | boolean;
}

export interface ListedRelaysPort {
  listed(): Promise<readonly string[]> | readonly string[];
}

export interface SameOwnerLinkPort {
  linked(didA: string, didB: string): Promise<boolean> | boolean;
}

export interface OwnIdentitySnapshot {
  readonly did: string;
  readonly rootDevice: boolean;
  readonly pseudonym: string;
  readonly deviceKeys: readonly DeviceKeyEntry[];
  readonly revokedKeyHashes?: readonly string[];
}

export interface PortableDocOptions {
  /** Local principal snapshot for identity.portable_doc.issue. */
  readonly ownIdentity?: () => OwnIdentitySnapshot | undefined;
  /** Account root key signer (available only on root device). */
  readonly signWithRoot?: (bytes: Uint8Array) => Uint8Array;
  /** Injected F11.S03.M01 port listing selected relays with listInIdentityDoc=true (max 5). */
  readonly listedRelays?: ListedRelaysPort;
  /** Injected F10.S01.M01 consent port before queuing own documents to relays. */
  readonly consent?: ConsentCheckPort;
  /** Injected F07.S02.M02 block filter port (blocked DIDs' docs dropped silently). */
  readonly blockFilter?: BlockFilterPort;
  /** Injected F07.S03.M02 same-owner link port for KeyLinkagePort. */
  readonly sameOwnerLink?: SameOwnerLinkPort;
  /** Optional fetcher for IdentityRefreshPort.refresh(did, relays). */
  readonly fetchFromRelay?: (relayUrl: string, did: string) => Promise<PortableIdentityEnvelope | undefined>;
  /** Optional policy predicate restricting in-process linkage reads. */
  readonly allowLinkageRead?: (actor: Actor) => boolean;
  /** Optional fail-closed health check for KeyLinkagePort. */
  readonly isLinkageStoreReadable?: () => boolean;
  /** Optional caller IP prefix for relay publish quotas. */
  readonly callerIpPrefix?: () => string;
  /** Optional external store instance (creates one if omitted). */
  readonly store?: ReturnType<typeof createPortableDocStore>;
}

interface RemovedKeyEntry {
  readonly publicKey?: string;
  readonly keyHash: string;
  readonly removedInSeq: number;
}

function diffKeys(
  prevDoc: PortableIdentityEnvelope | undefined,
  nextDoc: PortableIdentityEnvelope,
  earliestEvidenceAt: string,
): {
  readonly addedKeys: string[];
  readonly revokedKeys: Array<{
    readonly publicKey: string;
    readonly revokesEffectiveAt: string;
    readonly clamped: boolean;
    readonly revokeReason?: RevokeReason;
  }>;
  readonly removedKeys: RemovedKeyEntry[];
} {
  const prevActive = new Set(
    (prevDoc?.payload.deviceKeys ?? []).filter(k => k.status === 'active').map(k => k.publicKey),
  );
  const prevRevoked = new Set(
    (prevDoc?.payload.deviceKeys ?? []).filter(k => k.status === 'revoked').map(k => k.publicKey),
  );
  const nextKeys = new Set(nextDoc.payload.deviceKeys.map(k => k.publicKey));

  const addedKeys: string[] = [];
  const revokedKeys: Array<{
    readonly publicKey: string;
    readonly revokesEffectiveAt: string;
    readonly clamped: boolean;
    readonly revokeReason?: RevokeReason;
  }> = [];

  for (const entry of nextDoc.payload.deviceKeys) {
    if (entry.status === 'active' && !prevActive.has(entry.publicKey)) {
      addedKeys.push(entry.publicKey);
    } else if (entry.status === 'revoked' && !prevRevoked.has(entry.publicKey) && entry.revokesEffectiveAt) {
      const { effectiveRevokedAt, clamped } = clampRevokesEffectiveAt(entry.revokesEffectiveAt, earliestEvidenceAt);
      revokedKeys.push({
        publicKey: entry.publicKey,
        revokesEffectiveAt: effectiveRevokedAt,
        clamped,
        ...(entry.revokeReason ? { revokeReason: entry.revokeReason } : {}),
      });
    }
  }

  const removedKeys: RemovedKeyEntry[] = [];
  if (prevDoc) {
    for (const prev of prevDoc.payload.deviceKeys) {
      if (!nextKeys.has(prev.publicKey)) {
        removedKeys.push({
          publicKey: prev.publicKey,
          keyHash: revokedKeyHash(prev.publicKey),
          removedInSeq: nextDoc.seq,
        });
      }
    }
  }

  return { addedKeys, revokedKeys, removedKeys };
}

function sameStringArray(a: readonly string[], b: readonly string[]): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

export function portableDocDefinitions(options: PortableDocOptions = {}) {
  const store = options.store ?? createPortableDocStore();
  const staleDids = new Set<string>();
  const revocationCidsByDid = new Map<string, Set<string>>();
  const removedKeysByDid = new Map<string, RemovedKeyEntry[]>();
  const revocationByKey = new Map<string, string>(); // `${did}|${publicKey}` -> revocationCid
  const detectedContestedAt = new Map<string, string>();
  const publishByDidHour = new Map<string, number[]>();
  const publishByIpHour = new Map<string, number[]>();

  function pruneHour(arr: number[], nowMs: number): number[] {
    const cutoff = nowMs - 3_600_000;
    return arr.filter(t => t > cutoff);
  }

  function recordRemovedKeys(did: string, entries: readonly RemovedKeyEntry[]): void {
    if (entries.length === 0) return;
    const list = removedKeysByDid.get(did) ?? [];
    for (const e of entries) {
      if (!list.some(x => x.keyHash === e.keyHash && x.removedInSeq === e.removedInSeq)) {
        list.push(e);
      }
    }
    removedKeysByDid.set(did, list);
  }

  function recordRevocationCid(did: string, publicKey: string, cid: string): void {
    let set = revocationCidsByDid.get(did);
    if (!set) {
      set = new Set();
      revocationCidsByDid.set(did, set);
    }
    if (set.size < 64) set.add(cid);
    revocationByKey.set(`${did}|${publicKey}`, cid);
  }

  function effectiveStatus(stored: StoredPortableDoc, nowMs: number): PortableDocStatus {
    if (stored.status === 'current') {
      if (nowMs >= Date.parse(stored.document.payload.expiresAt)) return 'expired';
      if (staleDids.has(stored.did) || nowMs >= Date.parse(stored.document.payload.issuedAt) + STALE_AGE_MS) {
        return 'stale';
      }
    }
    return stored.status;
  }

  function persistDoc(
    ctx: Pick<CommandContext, 'tx' | 'clock'>,
    stored: StoredPortableDoc,
    origin: 'own' | 'received' | 'relay_stored',
    revocationCids?: readonly string[],
  ): Result<void, AppError> {
    const repo = ctx.tx.repo(portableDocRepo);
    const nowIso = ctx.clock.iso();
    const existing = repo.get(stored.cid);
    const saved = repo.put(
      stored.cid,
      {
        did: stored.did,
        seq: stored.seq,
        cid: stored.cid,
        status: stored.status,
        origin,
        document: stored.document,
        earliestEvidenceAt: stored.earliestEvidenceAt,
        firstSeenAt: stored.firstSeenAt,
        gap: stored.gap,
        ...(stored.contestReason ? { contestReason: stored.contestReason } : {}),
        provenance: {
          ...(stored.provenance.originRelay ? { originRelay: stored.provenance.originRelay } : {}),
          via: [...stored.provenance.via],
          receivedAt: stored.provenance.receivedAt,
          ...(stored.provenance.relayReceiptAt ? { relayReceiptAt: stored.provenance.relayReceiptAt } : {}),
        },
        ...(revocationCids && revocationCids.length > 0 ? { revocationCids: [...revocationCids] } : {}),
        createdAt: existing?.data.createdAt ?? nowIso,
        updatedAt: nowIso,
      },
      { expectedRevision: existing?.revision ?? 0 },
    );
    return saved.ok ? ok(undefined) : saved;
  }

  const issueDoc = defineCommand({
    name: 'identity.portable_doc.issue',
    module: PORTABLE_MODULE,
    capability: 'identity.portable_doc.issue',
    idempotent: true,
    surface: 'vault',
    auth: 'required',
    deliveryEligible: true,
    input: z.strictObject({
      expectedSeq: z.int().min(0),
      relays: z.array(z.string().min(1).max(255)).max(MAX_RELAYS).optional(),
    }),
    async handler(ctx, input) {
      const own = options.ownIdentity?.();
      if (!own) return err(appError('CONFLICT_STATE'));
      // V12: root device only
      if (!own.rootDevice || !options.signWithRoot) {
        return err(portableDocErrors.make('IDENTITY_ROOT_KEY_REQUIRED'));
      }

      const prevCurrent = store.getCurrent(own.did);
      const currentSeq = prevCurrent?.seq ?? 0;
      if (currentSeq !== input.expectedSeq) {
        return err(appError('CONFLICT_REVISION', { params: { currentRevision: currentSeq } }));
      }

      // V14: relays must equal ListedRelaysPort (max 5)
      const listedRelays = options.listedRelays ? [...(await options.listedRelays.listed())] : (input.relays ?? []);
      if (listedRelays.length > MAX_RELAYS) {
        return err(appError('CONFLICT_STATE'));
      }
      if (input.relays !== undefined && options.listedRelays && !sameStringArray(input.relays, listedRelays)) {
        return err(appError('CONFLICT_STATE'));
      }

      // V05: keep all active keys (max 10) + newest revoked keys up to 20 total; overflow revoked move to revokedKeyHashes (max 64)
      const activeKeys = own.deviceKeys.filter(k => k.status === 'active');
      if (activeKeys.length > MAX_ACTIVE_DEVICE_KEYS) {
        return err(appError('CONFLICT_STATE'));
      }
      const revokedKeysAll = own.deviceKeys
        .filter(k => k.status === 'revoked')
        .sort((a, b) => Date.parse(b.revokedAt ?? b.addedAt) - Date.parse(a.revokedAt ?? a.addedAt));
      const revokedSlots = Math.max(0, MAX_DEVICE_KEY_ENTRIES - activeKeys.length);
      const keptRevoked = revokedKeysAll.slice(0, revokedSlots);
      const overflowRevoked = revokedKeysAll.slice(revokedSlots);

      const hashesSet = new Set<string>(own.revokedKeyHashes ?? []);
      for (const extra of overflowRevoked) {
        hashesSet.add(revokedKeyHash(extra.publicKey));
      }
      const revokedKeyHashes = [...hashesSet].slice(0, MAX_REVOKED_KEY_HASHES);

      const nowMs = ctx.clock.now();
      const nowIso = ctx.clock.iso();
      const expiresAt = new Date(nowMs + EXPIRY_MS).toISOString();
      const nextSeq = currentSeq + 1;

      const statement = signPortableDoc({
        authorDid: own.did,
        sign: options.signWithRoot,
        createdAt: nowIso,
        seq: nextSeq,
        prev: prevCurrent?.cid ?? null,
        payload: {
          pseudonym: own.pseudonym,
          deviceKeys: [...activeKeys, ...keptRevoked],
          revokedKeyHashes,
          relays: listedRelays,
          issuedAt: nowIso,
          expiresAt,
        },
      });

      const verified = verifyPortableDoc(statement, { now: nowMs });
      if (!verified.ok) return verified;

      const received = store.receive(statement, { receivedAt: nowIso, via: ['local'] });
      if (!received.ok) return received;
      staleDids.delete(own.did);

      const stored = store.getHistory(own.did).find(d => d.cid === statement.cid);
      if (stored) {
        const persisted = persistDoc(ctx, stored, 'own');
        if (!persisted.ok) return persisted;
      }

      const diff = diffKeys(prevCurrent?.document, statement, nowIso);
      recordRemovedKeys(own.did, diff.removedKeys);

      // Check federation_publish consent per relay
      const skippedRelays: string[] = [];
      for (const relayUrl of listedRelays) {
        const granted = options.consent ? await options.consent.isGranted('federation_publish', relayUrl) : true;
        if (granted) {
          ctx.tx.sync.enqueue(relayUrl, statement);
        } else {
          skippedRelays.push(relayUrl);
        }
      }

      ctx.emit(portableDocPublishedEvent, {
        aggregate: { type: 'identity.portable_doc', id: statement.cid },
        revision: nextSeq,
        payload: {
          did: own.did,
          seq: nextSeq,
          cid: statement.cid,
          origin: 'own',
          status: received.value.status,
          addedKeys: diff.addedKeys,
          revokedKeys: diff.revokedKeys,
          gap: false,
          issuedAt: nowIso,
        },
      });

      return ok({
        docId: statement.cid,
        seq: nextSeq,
        cid: statement.cid,
        statement,
        syncState: 'local_committed' as const,
        skippedRelays,
      });
    },
  });

  const receiveDoc = defineCommand({
    name: 'identity.portable_doc.receive',
    module: PORTABLE_MODULE,
    capability: 'identity.portable_doc.receive',
    idempotent: true,
    surface: 'vault',
    auth: 'required',
    input: z.strictObject({
      document: z.unknown(),
      provenance: z.strictObject({
        originRelay: z.string().max(255).optional(),
        via: z.array(z.string().max(255)).max(32).default([]),
        receivedAt: timestamp(),
        relayReceiptAt: timestamp().optional(),
      }),
    }),
    async handler(ctx, input) {
      // Check BlockFilterPort BEFORE emitting/storing; blocked DID's doc is dropped silently with no error
      const rawAuthor =
        input.document && typeof input.document === 'object' && 'author' in input.document && typeof (input.document as { author?: unknown }).author === 'string'
          ? (input.document as { author: string }).author
          : undefined;
      if (rawAuthor && options.blockFilter && (await options.blockFilter.isBlocked(rawAuthor))) {
        return ok({
          docId: '',
          status: 'history' as const,
          did: rawAuthor,
          seq: 0,
        });
      }

      const rawCid =
        input.document && typeof input.document === 'object' && 'cid' in input.document && typeof (input.document as { cid?: unknown }).cid === 'string'
          ? (input.document as { cid: string }).cid
          : undefined;
      const alreadyStored = rawAuthor && rawCid ? store.getHistory(rawAuthor).find(d => d.cid === rawCid) : undefined;
      const prevCurrent = rawAuthor ? store.getCurrent(rawAuthor) : undefined;

      const provenance: DocProvenance = {
        receivedAt: input.provenance.receivedAt,
        via: input.provenance.via,
        ...(input.provenance.originRelay ? { originRelay: input.provenance.originRelay } : {}),
        ...(input.provenance.relayReceiptAt ? { relayReceiptAt: input.provenance.relayReceiptAt } : {}),
      };
      const res = store.receive(input.document, provenance);
      if (!res.ok) return res;

      if (res.value.status === 'contested' && !detectedContestedAt.has(res.value.did)) {
        detectedContestedAt.set(res.value.did, ctx.clock.iso());
      }

      const stored = store.getHistory(res.value.did).find(d => d.cid === res.value.docId);
      if (stored && !alreadyStored) {
        const persisted = persistDoc(ctx, stored, 'received');
        if (!persisted.ok) return persisted;

        const diff = diffKeys(prevCurrent?.document, stored.document, stored.earliestEvidenceAt);
        recordRemovedKeys(stored.did, diff.removedKeys);

        ctx.emit(portableDocPublishedEvent, {
          aggregate: { type: 'identity.portable_doc', id: stored.cid },
          revision: stored.seq,
          federated: { author: stored.did, sig: stored.document.sig },
          payload: {
            did: stored.did,
            seq: stored.seq,
            cid: stored.cid,
            origin: 'received',
            status: stored.status,
            addedKeys: diff.addedKeys,
            revokedKeys: diff.revokedKeys,
            gap: stored.gap,
            issuedAt: stored.document.payload.issuedAt,
          },
        });
      }

      return ok({
        docId: res.value.docId,
        status: res.value.status,
        did: res.value.did,
        seq: res.value.seq,
      });
    },
  });

  const resolveDoc = defineCommand({
    name: 'identity.portable_doc.resolve',
    module: PORTABLE_MODULE,
    capability: 'identity.portable_doc.resolve',
    idempotent: true,
    surface: 'vault',
    auth: 'required',
    input: z.strictObject({
      did: decodableDid(),
      chosenCid: z.string().regex(CID_RE),
      expectedRevision: z.int().min(1),
      resolvingDocument: z.unknown().optional(),
    }),
    handler(ctx, input) {
      const history = store.getHistory(input.did);
      if (history.length === 0) return err(appError('NOT_FOUND'));
      const current = store.getCurrent(input.did);
      if (!current) return err(appError('NOT_FOUND'));

      const existingRepoRec = ctx.tx.repo(portableDocRepo).get(current.cid);
      const currentRev = existingRepoRec?.revision ?? current.seq;
      if (input.expectedRevision !== currentRev && input.expectedRevision !== current.seq) {
        return err(appError('CONFLICT_REVISION', { params: { currentRevision: currentRev } }));
      }

      const candidate =
        input.resolvingDocument ?? history.find(d => d.cid === input.chosenCid)?.document;
      if (!candidate) return err(appError('NOT_FOUND'));

      const nowIso = ctx.clock.iso();
      const resolved = store.resolve(candidate, { receivedAt: nowIso, via: ['resolve'] });
      if (!resolved.ok) return resolved;

      detectedContestedAt.delete(input.did);
      const stored = store.getHistory(input.did).find(d => d.cid === resolved.value.docId);
      if (stored) {
        const persisted = persistDoc(ctx, stored, 'received');
        if (!persisted.ok) return persisted;
        const diff = diffKeys(current.document, stored.document, stored.earliestEvidenceAt);
        recordRemovedKeys(stored.did, diff.removedKeys);

        ctx.emit(portableDocPublishedEvent, {
          aggregate: { type: 'identity.portable_doc', id: stored.cid },
          revision: stored.seq,
          payload: {
            did: stored.did,
            seq: stored.seq,
            cid: stored.cid,
            origin: 'received',
            status: 'current',
            addedKeys: diff.addedKeys,
            revokedKeys: diff.revokedKeys,
            gap: false,
            issuedAt: stored.document.payload.issuedAt,
          },
        });
      }

      return ok({
        did: input.did,
        currentCid: resolved.value.docId,
        seq: resolved.value.seq,
        status: 'current' as const,
      });
    },
  });

  const publishDoc = defineCommand({
    name: 'identity.portable_doc.publish',
    module: PORTABLE_MODULE,
    capability: 'identity.portable_doc.publish',
    idempotent: true,
    surface: 'relay',
    auth: 'public',
    input: z.strictObject({
      document: z.unknown(),
      revocations: z.array(keyRevocationStatementSchema).max(MAX_PUBLISH_REVOCATIONS).optional(),
      ipPrefix: z.string().min(1).max(64).optional(),
    }),
    handler(ctx, input) {
      const nowMs = ctx.clock.now();
      const nowIso = ctx.clock.iso();
      const ipPrefix = input.ipPrefix ?? options.callerIpPrefix?.() ?? '0.0.0.0/24';

      // Verify document first so we know its DID and check idempotency before counting quota
      const verified = verifyPortableDoc(input.document, { now: nowMs });
      if (!verified.ok) return verified;
      const doc = verified.value;

      const already = store.getHistory(doc.author).find(d => d.cid === doc.cid);
      if (already) {
        return ok({
          docId: already.cid,
          seq: already.seq,
          cid: already.cid,
          storedAt: already.provenance.receivedAt,
          revocationCids: [...(revocationCidsByDid.get(doc.author) ?? [])],
        });
      }

      // V06: relay quotas (10/hr per DID, 100/hr per IP /24)
      const didTimes = pruneHour(publishByDidHour.get(doc.author) ?? [], nowMs);
      const ipTimes = pruneHour(publishByIpHour.get(ipPrefix) ?? [], nowMs);
      if (didTimes.length >= MAX_PUBLISH_PER_HOUR_PER_DID || ipTimes.length >= MAX_PUBLISH_PER_HOUR_PER_IP) {
        return err(appError('RATE_LIMITED'));
      }

      // V15: verify accompanying keyrevocation statements before mutating state
      const prevCurrent = store.getCurrent(doc.author);
      const rootPubB64 = encodeBase64url(publicKeyFromDid(doc.author));
      const verifiedRevocations: KeyRevocationStatement[] = [];
      const docRevokedTargets = new Set<string>(
        doc.payload.deviceKeys.filter(k => k.status === 'revoked').map(k => k.publicKey),
      );
      const docRevokedHashes = new Set<string>(doc.payload.revokedKeyHashes);
      const docActiveKeys = new Set<string>(
        doc.payload.deviceKeys.filter(k => k.status === 'active').map(k => k.publicKey),
      );
      const prevKeys = new Set<string>((prevCurrent?.document.payload.deviceKeys ?? []).map(k => k.publicKey));

      for (const rawRev of input.revocations ?? []) {
        const revCheck = verifyKeyRevocationStatement(rawRev, doc.author);
        if (!revCheck.ok) return revCheck;
        const rev = revCheck.value;

        const targetHash = revokedKeyHash(rev.payload.targetPublicKey);
        const isRevokedOrRemoved =
          docRevokedTargets.has(rev.payload.targetPublicKey) ||
          docRevokedHashes.has(targetHash) ||
          (prevKeys.has(rev.payload.targetPublicKey) && !docActiveKeys.has(rev.payload.targetPublicKey));
        if (!isRevokedOrRemoved) {
          return err(appError('VALIDATION_FAILED'));
        }

        // Signer role per F07.S01.M01 V11: root key, target key itself, or active device key in stored versions
        const signerIsRoot = rev.signerKey === rootPubB64;
        const signerIsSelf = rev.signerKey === rev.payload.targetPublicKey;
        const signerStatus = store.keyStatus(doc.author, rev.signerKey, nowIso);
        const signerIsActiveDevice = signerStatus?.status === 'active' || docActiveKeys.has(rev.signerKey);
        if (!signerIsRoot && !signerIsSelf && !signerIsActiveDevice) {
          return err(revCheck.value ? appError('FORBIDDEN') : appError('FORBIDDEN'));
        }
        verifiedRevocations.push(rev);
      }

      const received = store.receive(doc, { receivedAt: nowIso, relayReceiptAt: nowIso, via: ['relay'] });
      if (!received.ok) return received;

      didTimes.push(nowMs);
      ipTimes.push(nowMs);
      publishByDidHour.set(doc.author, didTimes);
      publishByIpHour.set(ipPrefix, ipTimes);

      const acceptedRevCids: string[] = [];
      for (const rev of verifiedRevocations) {
        recordRevocationCid(doc.author, rev.payload.targetPublicKey, rev.cid);
        acceptedRevCids.push(rev.cid);
      }

      const stored = store.getHistory(doc.author).find(d => d.cid === doc.cid);
      if (stored) {
        const persisted = persistDoc(ctx, stored, 'relay_stored', acceptedRevCids);
        if (!persisted.ok) return persisted;

        // Enforce relay retention cap of latest 20 versions per DID
        const repo = ctx.tx.repo(portableDocRepo);
        const allForDid = repo.query({ where: { did: doc.author }, limit: 100 });
        if (allForDid.ok && allForDid.value.items.length > MAX_RELAY_VERSIONS_PER_DID) {
          const sorted = [...allForDid.value.items].sort((a, b) => a.data.seq - b.data.seq);
          const excess = sorted.slice(0, sorted.length - MAX_RELAY_VERSIONS_PER_DID);
          for (const old of excess) {
            const removed = repo.remove(old.id, { expectedRevision: old.revision });
            if (!removed.ok) return removed;
          }
        }

        const diff = diffKeys(prevCurrent?.document, stored.document, stored.earliestEvidenceAt);
        recordRemovedKeys(stored.did, diff.removedKeys);

        ctx.emit(portableDocPublishedEvent, {
          aggregate: { type: 'identity.portable_doc', id: stored.cid },
          revision: stored.seq,
          federated: { author: stored.did, sig: stored.document.sig },
          payload: {
            did: stored.did,
            seq: stored.seq,
            cid: stored.cid,
            origin: 'relay_stored',
            status: stored.status,
            addedKeys: diff.addedKeys,
            revokedKeys: diff.revokedKeys,
            gap: stored.gap,
            issuedAt: stored.document.payload.issuedAt,
          },
        });
      }

      return ok({
        docId: doc.cid,
        seq: doc.seq,
        cid: doc.cid,
        storedAt: nowIso,
        revocationCids: acceptedRevCids,
      });
    },
  });

  const getDoc = defineQuery({
    name: 'identity.portable_doc.get',
    module: PORTABLE_MODULE,
    capability: 'identity.portable_doc.read_public',
    surface: 'both',
    auth: 'public',
    input: z.strictObject({
      did: decodableDid(),
      seq: z.int().min(1).optional(),
      includeHistory: z.boolean().optional(),
    }),
    handler(ctx, input) {
      const history = store.getHistory(input.did);
      if (history.length === 0) return err(appError('NOT_FOUND'));
      const target =
        input.seq !== undefined
          ? history.find(d => d.seq === input.seq)
          : store.getCurrent(input.did) ?? history[history.length - 1];
      if (!target) return err(appError('NOT_FOUND'));

      const status = effectiveStatus(target, ctx.clock.now());
      return ok({
        document: target.document,
        status,
        provenance: target.provenance,
        firstSeenAt: target.firstSeenAt,
        ...(input.includeHistory ? { history: history.slice(-20).map(h => h.document) } : {}),
      });
    },
  });

  const listContested = defineQuery({
    name: 'identity.portable_doc.list_contested',
    module: PORTABLE_MODULE,
    capability: 'identity.portable_doc.read_own',
    surface: 'vault',
    auth: 'required',
    input: z.strictObject({
      limit: z.int().min(1).max(50).optional(),
    }),
    handler(ctx, input) {
      const limit = input.limit ?? 50;
      const items = store
        .listContested()
        .slice(0, limit)
        .map(entry => ({
          did: entry.did,
          versions: entry.versions.map(v => v.document),
          contestReason: entry.contestReason ?? 'fork',
          detectedAt: detectedContestedAt.get(entry.did) ?? entry.versions[entry.versions.length - 1]?.earliestEvidenceAt ?? ctx.clock.iso(),
        }));
      return ok({ items });
    },
  });

  const keySet = defineQuery({
    name: 'identity.portable_doc.key_set',
    module: PORTABLE_MODULE,
    capability: 'identity.portable_doc.read_linkage',
    surface: 'vault',
    auth: 'required',
    input: z.strictObject({
      did: decodableDid(),
    }),
    handler(ctx, input) {
      if (options.allowLinkageRead && !options.allowLinkageRead(ctx.actor)) {
        return err(appError('FORBIDDEN'));
      }
      const current = store.getCurrent(input.did);
      const history = store.getHistory(input.did);
      if (!current || history.length === 0) return err(appError('NOT_FOUND'));

      const activeKeys: Array<{ readonly publicKey: string; readonly keyFirstSeenAt: string }> = [];
      const revokedKeys: Array<{
        readonly publicKey: string;
        readonly revokedAt?: string;
        readonly effectiveRevokedAt: string;
        readonly clamped: boolean;
        readonly revokeReason?: RevokeReason;
        readonly revocationCid?: string;
      }> = [];
      const seenRevoked = new Set<string>();

      for (const entry of current.document.payload.deviceKeys) {
        const ks = store.keyStatus(input.did, entry.publicKey);
        if (ks?.status === 'active') {
          activeKeys.push({
            publicKey: entry.publicKey,
            keyFirstSeenAt: ks.keyFirstSeenAt ?? current.firstSeenAt,
          });
        } else if (ks?.status === 'revoked') {
          seenRevoked.add(entry.publicKey);
          const revCid = revocationByKey.get(`${input.did}|${entry.publicKey}`) ?? entry.recoveryNoticeCid;
          revokedKeys.push({
            publicKey: entry.publicKey,
            ...(entry.revokedAt ? { revokedAt: entry.revokedAt } : {}),
            effectiveRevokedAt: ks.effectiveRevokedAt ?? entry.revokesEffectiveAt ?? current.earliestEvidenceAt,
            clamped: ks.clamped ?? false,
            ...(entry.revokeReason ? { revokeReason: entry.revokeReason } : {}),
            ...(revCid ? { revocationCid: revCid } : {}),
          });
        }
      }

      // Include any previously seen revoked keys from earlier history versions
      for (const h of history) {
        for (const entry of h.document.payload.deviceKeys) {
          if (entry.status !== 'revoked' || seenRevoked.has(entry.publicKey)) continue;
          const ks = store.keyStatus(input.did, entry.publicKey);
          if (ks?.status === 'revoked') {
            seenRevoked.add(entry.publicKey);
            const revCid = revocationByKey.get(`${input.did}|${entry.publicKey}`) ?? entry.recoveryNoticeCid;
            revokedKeys.push({
              publicKey: entry.publicKey,
              ...(entry.revokedAt ? { revokedAt: entry.revokedAt } : {}),
              effectiveRevokedAt: ks.effectiveRevokedAt ?? entry.revokesEffectiveAt ?? h.earliestEvidenceAt,
              clamped: ks.clamped ?? false,
              ...(entry.revokeReason ? { revokeReason: entry.revokeReason } : {}),
              ...(revCid ? { revocationCid: revCid } : {}),
            });
          }
        }
      }

      return ok({
        did: input.did,
        seq: current.seq,
        currentCid: current.cid,
        activeKeys,
        revokedKeys,
        removedKeys: removedKeysByDid.get(input.did) ?? [],
        revokedKeyHashes: current.document.payload.revokedKeyHashes,
        revocationCids: [...(revocationCidsByDid.get(input.did) ?? [])],
        seqChain: history.map(h => ({ seq: h.seq, cid: h.cid, status: effectiveStatus(h, ctx.clock.now()) })),
        contested: current.status === 'contested',
      });
    },
  });

  const findByKey = defineQuery({
    name: 'identity.portable_doc.find_by_key',
    module: PORTABLE_MODULE,
    capability: 'identity.portable_doc.read_linkage',
    surface: 'vault',
    auth: 'required',
    input: z.strictObject({
      publicKey: z.string().regex(B64_32_RE),
    }),
    handler(ctx, input) {
      if (options.allowLinkageRead && !options.allowLinkageRead(ctx.actor)) {
        return err(appError('FORBIDDEN'));
      }
      return ok({ items: store.findByKey(input.publicKey) });
    },
  });

  const keyStatusQuery = defineQuery({
    name: 'identity.portable_doc.key_status',
    module: PORTABLE_MODULE,
    capability: 'identity.portable_doc.read_linkage',
    surface: 'vault',
    auth: 'required',
    input: z.strictObject({
      did: decodableDid(),
      publicKey: z.string().regex(B64_32_RE),
      at: timestamp().optional(),
    }),
    handler(ctx, input) {
      if (options.allowLinkageRead && !options.allowLinkageRead(ctx.actor)) {
        return err(appError('FORBIDDEN'));
      }
      const res = store.keyStatus(input.did, input.publicKey, input.at);
      if (!res) return err(appError('NOT_FOUND'));
      return ok(res);
    },
  });

  // Provided ports
  const keyStatusPort: KeyStatusPort = {
    isActive(did, publicKey, at) {
      const res = store.keyStatus(did, publicKey, at);
      return res?.status === 'active';
    },
    keyStatus(did, publicKey, at) {
      return store.keyStatus(did, publicKey, at);
    },
  };

  const keyLinkagePort: KeyLinkagePort = {
    async linked(didA, didB) {
      if (options.isLinkageStoreReadable && !options.isLinkageStoreReadable()) {
        return err(appError('DEPENDENCY_UNAVAILABLE'));
      }
      if (store.linked(didA, didB)) return ok(true);
      if (options.sameOwnerLink) {
        try {
          if (await options.sameOwnerLink.linked(didA, didB)) return ok(true);
        } catch {
          return err(appError('DEPENDENCY_UNAVAILABLE'));
        }
      }
      return ok(false);
    },
  };

  const identityRefreshPort: IdentityRefreshPort = {
    async refresh(did, relays, nowIso) {
      if (!options.fetchFromRelay) return err(appError('DEPENDENCY_UNAVAILABLE'));
      const capped = relays.slice(0, MAX_RELAYS);
      const receivedAt = nowIso ?? new Date().toISOString();
      let updated = false;
      let latestSeq: number | undefined;
      for (const relayUrl of capped) {
        try {
          const doc = await options.fetchFromRelay(relayUrl, did);
          if (!doc) continue;
          const res = store.receive(doc, { originRelay: relayUrl, via: [relayUrl], receivedAt });
          if (res.ok) {
            updated = true;
            latestSeq = Math.max(latestSeq ?? 0, res.value.seq);
          }
        } catch {
          // Try next relay
        }
      }
      return ok({ did, updated, ...(latestSeq !== undefined ? { seq: latestSeq } : {}) });
    },
  };

  return {
    issueDoc,
    receiveDoc,
    resolveDoc,
    publishDoc,
    getDoc,
    listContested,
    keySet,
    findByKey,
    keyStatusQuery,
    store,
    keyStatusPort,
    keyLinkagePort,
    identityRefreshPort,
    markOwnStale: (did: string) => void staleDids.add(did),
    advanceTimers: (now: string | number) => store.advanceTimers(now),
    all: [
      issueDoc,
      receiveDoc,
      resolveDoc,
      publishDoc,
      getDoc,
      listContested,
      keySet,
      findByKey,
      keyStatusQuery,
    ] as const,
  };
}
