// The owner's listings, newest first. Public listing ids carry only the hour (ID-8), so bazaar.listing.list, which
// orders by id, would shuffle everything made within one hour. This orders by the id's hour, then by creation time.
import { appError, defineQuery, err, ok, z } from '../../../packages/kernel/src/index.ts';
import { allRows, listingRepo } from '../../../packages/bazaar/src/index.ts';

const PAGE = 50;
/** The id's timestamp part comes first, so order survives a restore that rewrites creation times. */
const keyOf = (row: { readonly id: string; readonly createdAt: string }) => `${row.id.slice(0, 13)}|${row.createdAt}|${row.id}`;

export function listingListDefinitions() {
  return [defineQuery({ name: 'pwa.listing.list', module: 'F01.S01.M01', capability: 'bazaar.listing.read',
    input: z.strictObject({ cursor: z.string().max(200).optional() }),
    handler(ctx, input) {
      if (ctx.actor.kind !== 'user') return err(appError('FORBIDDEN'));
      const owner = ctx.actor.id;
      const rows = allRows((cursor) => ctx.tx.repo(listingRepo).query({ where: { owner }, limit: 500, ...(cursor ? { cursor } : {}) }))
        .map((row) => ({ row, key: keyOf(row) }))
        .filter((item) => input.cursor === undefined || item.key < input.cursor)
        .sort((a, b) => a.key < b.key ? 1 : -1);
      const page = rows.slice(0, PAGE);
      return ok({ items: page.map((item) => item.row), ...(rows.length > PAGE ? { nextCursor: page[PAGE - 1]!.key } : {}) });
    } })];
}
