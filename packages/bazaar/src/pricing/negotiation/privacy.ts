// F10 privacy ports for negotiation chains (N6), in the shape the commerce modules expose.
import { appError, err, ok, z, type AppError, type ReadScope, type Result, type WriteScope } from '@classrup/kernel';
import { allRows, DAY_MS, offerRepo, pricingStatementRepo, statementsFor } from '../offers/index.ts';
import { negotiationRepo, negotiationSchema, roundRepo, roundSchema, type Negotiation } from './schema.ts';

const RETENTION_MS = 730 * DAY_MS;
const TERMINAL = new Set<Negotiation['status']>(['rejected', 'withdrawn', 'expired']);
const chainRow = z.strictObject({ id: z.string().max(200), negotiation: negotiationSchema });
const roundRow = z.strictObject({ id: z.string().max(200), round: roundSchema });
const chains = (tx: ReadScope) => allRows((cursor) => tx.repo(negotiationRepo).query({ limit: 500, ...(cursor ? { cursor } : {}) }));
const rounds = (tx: ReadScope, negotiationId: string) =>
  allRows((cursor) => tx.repo(roundRepo).query({ where: { negotiation: negotiationId }, limit: 500, ...(cursor ? { cursor } : {}) }));

export function negotiationPrivacyPorts(options: { localPrincipal(): string }) {
  const exportChains = {
    section: 'bazaar.negotiations',
    exportRows(tx: ReadScope, _vaultId: string) { return chains(tx).map((row) => ({ id: row.id, negotiation: row.data })); },
    importRows(tx: WriteScope, _vaultId: string, rows: readonly unknown[], _nowMs: number): Result<{ readonly imported: number }, AppError> {
      let imported = 0;
      for (const raw of rows) {
        const parsed = chainRow.safeParse(raw);
        if (!parsed.success) return err(appError('VALIDATION_FAILED'));
        const { id, negotiation } = parsed.data;
        if (negotiation.buyerId !== options.localPrincipal() && negotiation.sellerId !== options.localPrincipal()) return err(appError('FORBIDDEN'));
        if (tx.repo(negotiationRepo).get(id)) continue;
        // A live chain never resumes from a backup.
        const restored: Negotiation = TERMINAL.has(negotiation.status) || negotiation.status === 'accepted' ? negotiation
          : { ...negotiation, status: 'expired', closeOutcome: 'superseded' };
        const saved = tx.repo(negotiationRepo).put(id, restored, { expectedRevision: 0 });
        if (!saved.ok) return saved;
        imported++;
      }
      return ok({ imported });
    },
  };
  const exportRounds = {
    section: 'bazaar.negotiation_rounds',
    exportRows(tx: ReadScope, _vaultId: string) { return chains(tx).flatMap((chain) => rounds(tx, chain.id).map((row) => ({ id: row.id, round: row.data }))); },
    importRows(tx: WriteScope, _vaultId: string, rows: readonly unknown[], _nowMs: number): Result<{ readonly imported: number }, AppError> {
      let imported = 0;
      for (const raw of rows) {
        const parsed = roundRow.safeParse(raw);
        if (!parsed.success || !tx.repo(negotiationRepo).get(parsed.data.round.negotiationId)) return err(appError('VALIDATION_FAILED'));
        if (tx.repo(roundRepo).get(parsed.data.id)) continue;
        const saved = tx.repo(roundRepo).put(parsed.data.id, parsed.data.round, { expectedRevision: 0 });
        if (!saved.ok) return saved;
        imported++;
      }
      return ok({ imported });
    },
  };
  const deletionPort = {
    pseudonymize(tx: WriteScope, _vaultId: string, deletedDid: string, pseudonym: string): Result<{ readonly updated: number }, AppError> {
      const swap = (did: string) => (did === deletedDid ? pseudonym : did);
      let updated = 0;
      for (const row of chains(tx)) {
        const chain = row.data;
        if (chain.buyerId !== deletedDid && chain.sellerId !== deletedDid) continue;
        for (const round of rounds(tx, row.id)) {
          const { note: _note, ...rest } = round.data;
          const saved = tx.repo(roundRepo).put(round.id, { ...(chain.status === 'accepted' ? round.data : rest), proposerId: swap(round.data.proposerId) }, { expectedRevision: round.revision });
          if (!saved.ok) return saved;
        }
        const saved = tx.repo(negotiationRepo).put(row.id, { ...chain, buyerId: swap(chain.buyerId), sellerId: swap(chain.sellerId), awaiting: swap(chain.awaiting) }, { expectedRevision: row.revision });
        if (!saved.ok) return saved;
        updated++;
      }
      return ok({ updated });
    },
  };
  const retentionPort = {
    retentionClass: 'RET-EVIDENCE' as const,
    purge(tx: WriteScope, _vaultId: string, nowMs: number): Result<{ readonly purgedNegotiationIds: readonly string[] }, AppError> {
      const purged: string[] = [];
      for (const row of chains(tx)) {
        if (!TERMINAL.has(row.data.status) || Date.parse(row.data.updatedAt) + RETENTION_MS > nowMs) continue;
        const root = tx.repo(offerRepo).get(row.data.rootOfferId);
        for (const statement of [...statementsFor(tx, row.id), ...statementsFor(tx, row.data.rootOfferId)]) {
          const removed = tx.repo(pricingStatementRepo).remove(statement.id, { expectedRevision: statement.revision });
          if (!removed.ok) return removed;
        }
        for (const round of rounds(tx, row.id)) {
          const removed = tx.repo(roundRepo).remove(round.id, { expectedRevision: round.revision });
          if (!removed.ok) return removed;
        }
        const removed = tx.repo(negotiationRepo).remove(row.id, { expectedRevision: row.revision });
        if (!removed.ok) return removed;
        if (root) {
          const gone = tx.repo(offerRepo).remove(root.id, { expectedRevision: root.revision });
          if (!gone.ok) return gone;
        }
        purged.push(row.id);
      }
      return ok({ purgedNegotiationIds: purged });
    },
  };
  return { exportSections: [exportChains, exportRounds] as const, deletionPort, retentionPort };
}
