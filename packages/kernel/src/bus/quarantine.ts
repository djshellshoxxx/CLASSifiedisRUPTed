// CTR-CAP-001:CAP-8: intake that is refused leaves a quarantine record with the reason. The command still fails and its
// transaction still rolls back, so the record is written afterwards. Refused content is never stored, only its digest.
import type { AppError } from '../errors/app-error.ts';
import type { Result } from '../errors/result.ts';
import { canonicalJson, sha256Hex } from '../hash/canonical.ts';
import type { RepoDef } from '../storage/repo.ts';
import { timestamp, z } from '../validation/schemas.ts';
import type { CommandContext } from './define.ts';

export const MAX_INTAKE_QUARANTINE = 500;
export const intakeQuarantineSchema = z.strictObject({ operation: z.string().max(100), reason: z.string().max(100), refusedAt: timestamp() });
export type IntakeQuarantineRecord = z.output<typeof intakeQuarantineSchema>;
/** Each module declares its own repo with this schema and an `at` index, so the export registry can see the type. */
export type IntakeQuarantineRepo = RepoDef<IntakeQuarantineRecord, 'at'>;

/**
 * Wraps an intake handler: a result whose code is in `refusals` is recorded under the digest of `input.envelope`, so a
 * repeated file replaces its record. The oldest record makes room once MAX_INTAKE_QUARANTINE is reached.
 */
export function quarantiningIntake<I extends { readonly envelope?: unknown }, O>(
  repo: IntakeQuarantineRepo,
  operation: string,
  refusals: readonly AppError['code'][],
  handler: (ctx: CommandContext, input: I) => Promise<Result<O, AppError>>,
) {
  return async (ctx: CommandContext, input: I): Promise<Result<O, AppError>> => {
    const out = await handler(ctx, input);
    if (out.ok || !refusals.includes(out.error.code) || !ctx.afterRefusal) return out;
    let id: string;
    try {
      id = await sha256Hex(canonicalJson(input.envelope));
    } catch {
      id = ctx.ids.next(); // not canonicalisable: still recorded, just not de-duplicated
    }
    const record = { operation, reason: out.error.code, refusedAt: ctx.clock.iso() };
    ctx.afterRefusal((tx) => {
      const records = tx.repo(repo);
      const previous = records.get(id);
      if (!previous) {
        const page = records.query({ orderBy: 'at', dir: 'asc', limit: MAX_INTAKE_QUARANTINE });
        if (!page.ok) return;
        const oldest = page.value.items.length >= MAX_INTAKE_QUARANTINE ? page.value.items[0] : undefined;
        if (oldest) records.remove(oldest.id, { expectedRevision: oldest.revision });
      }
      records.put(id, record, { expectedRevision: previous?.revision ?? 0 });
    });
    return out;
  };
}
