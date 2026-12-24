// Offers and payments travel only as signed files. The domain layers publish through a synchronous port,
// while the vault key signs asynchronously: a statement is queued unsigned and signed before its transaction commits.
import { appError, defineRepo, err, ok, z, type RepoDef, type WriteScope } from '../../../packages/kernel/src/index.ts';
import { statementBodyCid, storedStatementEnvelopeSchema, type StatementPublisherPort, type StoredStatementEnvelope } from '../../../packages/commerce/src/index.ts';
import { canonicalizeBytes, encodeBase64url, type StatementSigner } from '../../../packages/security/src/index.ts';

const UNSIGNED = 'unsigned';
/** Head of this vault's own statement chain per stream (CTR-FED-001 seq and prev). */
export const statementChainRepo = defineRepo({ type: 'pwa.statement_chain',
  schema: z.strictObject({ stream: z.string().min(1).max(200), seq: z.int().min(1), cid: z.string().min(1).max(200) }), indexes: {} });
/** Every statement this vault signed for a counterparty, so a lost file can be downloaded again. */
export const outboundRepo = defineRepo({ type: 'pwa.outbound_statement',
  schema: z.strictObject({ stream: z.string().min(1).max(200), envelope: storedStatementEnvelopeSchema }), indexes: { stream: d => d.stream } });

function withSignatures(value: unknown, signatures: ReadonlyMap<string, string>, changed: { any: boolean }): unknown {
  if (Array.isArray(value)) return value.map(item => withSignatures(item, signatures, changed));
  if (value === null || typeof value !== 'object') return value;
  const record = value as Record<string, unknown>;
  const signature = record['sig'] === UNSIGNED && typeof record['cid'] === 'string' ? signatures.get(record['cid']) : undefined;
  if (signature) { changed.any = true; return { ...record, sig: signature }; }
  return Object.fromEntries(Object.entries(record).map(([key, item]) => [key, withSignatures(item, signatures, changed)]));
}

/** `view` adapts the transaction every wrapped handler reads through. */
export function createStatementSigning(signer: StatementSigner, view: (scope: WriteScope) => WriteScope) {
  const queues = new WeakMap<object, { cid: string; bytes: Uint8Array }[]>();

  const publisher: StatementPublisherPort = {
    publish(tx, request) {
      const queue = queues.get(tx);
      // Only a wrapped handler can sign; anything else would persist an unsigned statement.
      if (!queue) return err(appError('DEPENDENCY_UNAVAILABLE'));
      const head = tx.repo(statementChainRepo).get(request.stream);
      const body = { v: 1 as const, type: request.type, author: signer.principal, createdAt: new Date().toISOString(), seq: (head?.data.seq ?? 0) + 1,
        prev: head?.data.cid ?? null, payload: JSON.parse(JSON.stringify(request.body)) as unknown };
      const cid = statementBodyCid(body);
      const envelope: StoredStatementEnvelope = { ...body, cid, sig: UNSIGNED };
      const moved = tx.repo(statementChainRepo).put(request.stream, { stream: request.stream, seq: body.seq, cid }, { expectedRevision: head?.revision ?? 0 });
      if (!moved.ok) return moved;
      const kept = tx.repo(outboundRepo).put(cid, { stream: request.stream, envelope }, { expectedRevision: 0 });
      if (!kept.ok) return kept;
      const bytes = canonicalizeBytes({ ...body, cid });
      queue.push({ cid, bytes });
      return ok({ cid, seq: body.seq, prev: body.prev, ciphertextBytes: bytes.length, envelope });
    },
  };

  /** Runs a command or subscriber handler, then signs what it published inside the same transaction. */
  async function signed<R extends { readonly ok: boolean }>(scope: WriteScope, run: (tracked: WriteScope) => R | Promise<R>): Promise<R> {
    const written = new Map<string, { def: RepoDef<unknown, string>; id: string }>();
    const base = view(scope);
    const tracked: WriteScope = { ...base, repo(def) {
      const repo = base.repo(def);
      return { ...repo, put(id, data, options) {
        written.set(`${def.type}\u0000${id}`, { def: def as unknown as RepoDef<unknown, string>, id });
        return repo.put(id, data, options);
      } };
    } };
    const queue: { cid: string; bytes: Uint8Array }[] = [];
    queues.set(tracked, queue);
    try {
      const result = await run(tracked);
      if (!result.ok || !queue.length) return result;
      const signatures = new Map<string, string>();
      for (const item of queue) signatures.set(item.cid, encodeBase64url(await signer.sign(item.bytes)));
      for (const { def, id } of written.values()) {
        const row = scope.repo(def).get(id);
        if (!row) continue;
        const changed = { any: false };
        const data = withSignatures(row.data, signatures, changed) as { revision?: unknown };
        if (!changed.any) continue;
        // Deal, claim and request rows mirror the record revision in their data.
        if (data.revision === row.revision) data.revision = row.revision + 1;
        const saved = scope.repo(def).put(id, data, { expectedRevision: row.revision });
        if (!saved.ok) throw new Error('Could not store a signed statement');
      }
      return result;
    } finally { queues.delete(tracked); }
  }

  return { publisher, signed };
}
