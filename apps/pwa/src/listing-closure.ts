import { z } from '../../../packages/kernel/src/index.ts';
import type { Listing } from '../../../packages/bazaar/src/index.ts';
import { t } from './ui-text.ts';

interface ClosurePorts {
  active(): boolean;
  action(fn: () => Promise<void>): Promise<void>;
  command(name: string, input: unknown): Promise<unknown>;
  download(name: string, content: unknown): void;
  message(text: string): void;
  refresh(): Promise<void>;
}

/** Closing is an owner report. It never stands in for verified settlement or barter withdrawal. */
export function listingClosure(item: { id: string; revision: number; data: Listing }, ports: ClosurePorts): HTMLElement {
  const details = document.createElement('details');
  const summary = document.createElement('summary'); summary.textContent = t('closure.summary');
  const form = document.createElement('form'); form.setAttribute('aria-label', t('closure.form', { title: item.data.title }));
  const label = document.createElement('label'); label.textContent = t('closure.reason');
  const reason = document.createElement('select'); reason.name = 'reason'; reason.id = `close-reason-${item.id}`; label.htmlFor = reason.id;
  const reasons = item.data.kind === 'giveaway' ? ['given', 'other'] as const
    : item.data.kind === 'wanted' ? ['fulfilled', 'other'] as const
    : ['sold', 'traded', 'given', 'other'] as const;
  for (const value of reasons) { const option = document.createElement('option'); option.value = value; option.textContent = t(`closure.${value}`); reason.append(option); }
  const note = document.createElement('p');
  note.textContent = t('closure.note');
  const confirmLabel = document.createElement('label'); confirmLabel.className = 'check';
  const confirm = document.createElement('input'); confirm.type = 'checkbox'; confirm.required = true;
  confirmLabel.append(confirm, t('closure.confirm_check'));
  const submit = document.createElement('button'); submit.type = 'submit'; submit.textContent = t('closure.confirm');
  form.append(label, reason, note, confirmLabel, submit);
  form.addEventListener('submit', event => {
    event.preventDefault();
    if (!ports.active() || !confirm.checked) return;
    const closeReason = reason.value;
    void ports.action(async () => {
      if (!ports.active()) return;
      const result = z.object({ envelope: z.unknown().optional() }).parse(await ports.command('bazaar.listing.close', {
        listingId: item.id, expectedRevision: item.revision, closeReason,
      }));
      if (!ports.active()) return;
      if (result.envelope) ports.download(`withdraw-listing-${item.id}.json`, result.envelope);
      ports.message(t(result.envelope ? 'closure.done_share' : 'closure.done'));
      await ports.refresh();
    });
  });
  details.append(summary, form);
  return details;
}
