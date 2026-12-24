import { z } from '../../../packages/kernel/src/index.ts';
import { listingRevisionSchema } from '../../../packages/bazaar/src/index.ts';
import type { ActionOptions } from './action-queue.ts';
import { whileLoading } from './loading.ts';
import { formatWhen, label, t, tp } from './ui-text.ts';

interface HistoryPorts {
  query(name: string, input: unknown): Promise<unknown>;
  action(fn: () => Promise<void>, options?: ActionOptions): Promise<void>;
}
/** Owner-only local evidence. All imported/user text goes through textContent. */
export function listingHistory(listingId: string, ports: HistoryPorts): HTMLDetailsElement {
  const node = <K extends keyof HTMLElementTagNameMap>(tag: K, text?: string): HTMLElementTagNameMap[K] => {
    const output = document.createElement(tag); if (text !== undefined) output.textContent = text; return output;
  };
  const details = node('details');
  details.append(node('summary', t('history.summary')));
  details.append(node('p', t('history.note')));
  const status = node('p'); status.setAttribute('role', 'status');
  const list = node('ol');
  const load = node('button', t('history.load')); load.type = 'button';
  let cursor: string | undefined;
  let loaded = false;
  load.addEventListener('click', () => {
    void ports.action(async () => {
      if (!details.isConnected) return;
      await whileLoading(list, async () => {
      const page = z.object({ items: z.array(z.object({ data: listingRevisionSchema })), nextCursor: z.string().optional() }).parse(
        await ports.query('bazaar.listing_revision.list', { listingId, limit: 50, ...(cursor ? { cursor } : {}) }));
      if (!details.isConnected) return;
      if (!loaded) list.replaceChildren();
      for (const { data } of page.items) {
        const item = node('li');
        const snapshot = node('details');
        const fields = data.changedFields.length ? data.changedFields.map(field => label('field', field)).join(', ') : t('history.published_snapshot');
        snapshot.append(node('summary', t('history.entry', { revision: data.revisionNo, kind: t(data.material ? 'history.material' : 'history.snapshot'), fields,
          visibility: t(data.wasPublic ? 'history.public' : 'history.local'), date: formatWhen(data.createdAt) })));
        snapshot.append(node('pre', JSON.stringify(data.snapshot, null, 2)));
        item.append(snapshot); list.append(item);
      }
      cursor = page.nextCursor; loaded = true;
      status.textContent = list.children.length ? tp('history.loaded', list.children.length) : t('history.empty');
      load.textContent = t('history.load_older'); load.hidden = !cursor;
      });
    }, { retry: true });
  });
  details.append(load, status, list);
  return details;
}
