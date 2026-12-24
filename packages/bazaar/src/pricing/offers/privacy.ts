// F10 privacy ports for offers (PS-011-07.R04), in the shape the commerce modules expose.
import { appError, err, ok, z, type AppError, type ReadScope, type Result, type StoredRecord, type WriteScope } from '@classrup/kernel';
import { storedStatementEnvelopeSchema } from '@classrup/commerce';
import type { VerifiedStatement } from '@classrup/discovery';
import { DAY_MS, offerIntakeQuarantineRepo, offerRepo, offerSchema, pricingQuarantineRepo, pricingStatementRepo, type Offer } from './schema.ts';
import { allRows } from './shared.ts';

const RETENTION_MS = 730 * DAY_MS;
const QUARANTINE_MS = 30 * DAY_MS;
const TERMINAL = new Set<Offer['status']>(['rejected', 'withdrawn', 'expired']);
export const offerExportRowSchema = z.strictObject({ id: z.string().max(200), offer: offerSchema, statements: z.array(storedStatementEnvelopeSchema).max(100) });
export type OfferExportRow = z.output<typeof offerExportRowSchema>;

const offers = (tx: ReadScope) => allRows((cursor) => tx.repo(offerRepo).query({ limit: 500, ...(cursor ? { cursor } : {}) }));
export const statementsFor = (tx: ReadScope, subjectId: string) =>
  allRows((cursor) => tx.repo(pricingStatementRepo).query({ where: { subject: subjectId }, limit: 500, ...(cursor ? { cursor } : {}) }));

/** Codec validator: signatures are re-verified before any imported row is trusted (PS-011-10). */
export async function validateOfferExportRow(input: unknown, verify: (envelope: unknown) => Promise<VerifiedStatement>): Promise<void> {
  const row = offerExportRowSchema.parse(input);
  for (const envelope of row.statements) {
    const verified = await verify(envelope);
    if (verified.cid !== envelope.cid || (verified.author !== row.offer.buyerId && verified.author !== row.offer.sellerId)) throw new Error('Offer statement signer mismatch');
  }
}

export function offerPrivacyPorts(options: { localPrincipal(): string }) {
  const exportSection = {
    section: 'bazaar.offers',
    exportRows(tx: ReadScope, _vaultId: string): OfferExportRow[] {
      return offers(tx).map((row) => ({ id: row.id, offer: row.data, statements: statementsFor(tx, row.id).map((item) => item.data.envelope) }));
    },
    importRows(tx: WriteScope, _vaultId: string, rows: readonly unknown[], _nowMs: number): Result<{ readonly imported: number }, AppError> {
      let imported = 0;
      for (const raw of rows) {
        const parsed = offerExportRowSchema.safeParse(raw);
        if (!parsed.success) return err(appError('VALIDATION_FAILED'));
        const { id, offer, statements } = parsed.data;
        if (offer.buyerId !== options.localPrincipal() && offer.sellerId !== options.localPrincipal()) return err(appError('FORBIDDEN'));
        if (tx.repo(offerRepo).get(id)) continue;
        // Open offers never resume from a backup: they would be stale commitments.
        const restored: Offer = offer.status === 'made' ? { ...offer, status: 'expired', decisionReason: 'superseded' } : offer;
        const saved = tx.repo(offerRepo).put(id, restored, { expectedRevision: 0 });
        if (!saved.ok) return saved;
        for (const envelope of statements) {
          if (tx.repo(pricingStatementRepo).get(envelope.cid)) continue;
          const kept = tx.repo(pricingStatementRepo).put(envelope.cid, { subjectId: id, envelope }, { expectedRevision: 0 });
          if (!kept.ok) return kept;
        }
        imported++;
      }
      return ok({ imported });
    },
  };
  const deletionPort = {
    pseudonymize(tx: WriteScope, _vaultId: string, deletedDid: string, pseudonym: string): Result<{ readonly updated: number }, AppError> {
      let updated = 0;
      for (const row of offers(tx)) {
        const offer = row.data;
        if (offer.buyerId !== deletedDid && offer.sellerId !== deletedDid) continue;
        const { note, ...rest } = offer;
        const saved = tx.repo(offerRepo).put(row.id, {
          ...rest, ...(note && offer.status === 'accepted' ? { note } : {}),
          buyerId: offer.buyerId === deletedDid ? pseudonym : offer.buyerId,
          sellerId: offer.sellerId === deletedDid ? pseudonym : offer.sellerId,
        }, { expectedRevision: row.revision });
        if (!saved.ok) return saved;
        updated++;
      }
      return ok({ updated });
    },
  };
  const retentionPort = {
    retentionClass: 'RET-EVIDENCE' as const,
    /** Terminal offers go two years after their last activity; open and accepted offers are never purged. */
    purge(tx: WriteScope, _vaultId: string, nowMs: number): Result<{ readonly purgedOfferIds: readonly string[] }, AppError> {
      const purged: string[] = [];
      const drop = <T>(remove: (id: string, opts: { expectedRevision: number }) => Result<void, AppError>, row: StoredRecord<T>) => remove(row.id, { expectedRevision: row.revision });
      for (const row of offers(tx)) {
        // A countered offer is round zero of a chain; F01.S04.M02 purges it together with that chain.
        if (!TERMINAL.has(row.data.status) || row.data.decisionReason === 'countered' || Date.parse(row.data.updatedAt) + RETENTION_MS > nowMs) continue;
        for (const statement of statementsFor(tx, row.id)) {
          const removed = drop((id, opts) => tx.repo(pricingStatementRepo).remove(id, opts), statement);
          if (!removed.ok) return removed;
        }
        const removed = drop((id, opts) => tx.repo(offerRepo).remove(id, opts), row);
        if (!removed.ok) return removed;
        purged.push(row.id);
      }
      for (const row of allRows((cursor) => tx.repo(pricingQuarantineRepo).query({ limit: 500, ...(cursor ? { cursor } : {}) }))) {
        if (Date.parse(row.data.at) + QUARANTINE_MS > nowMs) continue;
        const removed = drop((id, opts) => tx.repo(pricingQuarantineRepo).remove(id, opts), row);
        if (!removed.ok) return removed;
      }
      for (const row of allRows((cursor) => tx.repo(offerIntakeQuarantineRepo).query({ limit: 500, ...(cursor ? { cursor } : {}) }))) {
        if (Date.parse(row.data.refusedAt) + QUARANTINE_MS > nowMs) continue;
        const removed = drop((id, opts) => tx.repo(offerIntakeQuarantineRepo).remove(id, opts), row);
        if (!removed.ok) return removed;
      }
      return ok({ purgedOfferIds: purged });
    },
  };
  return { exportSection, deletionPort, retentionPort };
}
