import { localSearchOptionsSchema, type LocalSearchOptions } from '../../../packages/discovery/src/index.ts';
import { UiError } from './ui-error.ts';

export interface PeerSearchInput { readonly query: string; readonly options: LocalSearchOptions; }
export const defaultPeerSearch = (): PeerSearchInput => ({ query: '', options: { sort: 'retained' } });
/** Form values are parsed before replacing the last successfully applied search. No query is persisted. */
export function parsePeerSearch(form: Pick<FormData, 'get'>): PeerSearchInput {
  const field = (key: string): string => {
    const value = form.get(key);
    if (value === null) return '';
    if (typeof value !== 'string') throw new UiError('peers.search_text_type');
    return value;
  };
  const query = field('query');
  if (query.length > 120) throw new UiError('peers.search_too_long');
  const kind = field('kind'); const condition = field('condition'); const sort = field('sort') || 'retained';
  const centerCell = field('centerCell').trim(); const radius = field('distanceKm');
  if (radius && !centerCell) throw new UiError('peers.radius_needs_area');
  if (radius && !['5', '10', '25', '50', '100'].includes(radius)) throw new UiError('peers.radius_invalid');
  const result = localSearchOptionsSchema.safeParse({ sort, ...(kind ? { kind } : {}), ...(condition ? { condition } : {}),
    ...(centerCell ? { centerCell } : {}), ...(radius ? { distanceKm: Number(radius) } : {}) });
  if (!result.success) throw new UiError('peers.search_invalid');
  return { query, options: result.data };
}
