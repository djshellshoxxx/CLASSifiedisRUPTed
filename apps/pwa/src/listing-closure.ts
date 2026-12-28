import { z } from '../../../packages/kernel/src/index.ts';
import type { Listing } from '../../../packages/bazaar/src/index.ts';
import { t } from './ui-text.ts';
import { node } from './ui-dom.ts';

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
  const details = node('details');
  const summary = node('summary', t('closure.summary'));
  const form = node('form'); form.setAttribute('aria-label', t('closure.form', { title: item.data.title }));
  const label = node('label', t('closure.reason'));
  const reason = node('select'); reason.name = 'reason'; reason.id = `close-reason-${item.id}`; label.htmlFor = reason.id;
  const reasons = item.data.kind === 'giveaway' ? ['given', 'other'] as const
    : item.data.kind === 'wanted' ? ['fulfilled', 'other'] as const
    : ['sold', 'traded', 'given', 'other'] as const;
  for (const value of reasons) { const option = node('option', t(`closure.${value}`)); option.value = value; reason.append(option); }
  const note = node('p', t('closure.note'));
  const confirmLabel = node('label'); confirmLabel.className = 'check';
  const confirm = node('input'); confirm.type = 'checkbox'; confirm.required = true;
  confirmLabel.append(confirm, t('closure.confirm_check'));
  const submit = node('button', t('closure.confirm')); submit.type = 'submit';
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
