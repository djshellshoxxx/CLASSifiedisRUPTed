import { t } from './ui-text.ts';

/** CTR-PRV-001 PRV-6: before publishing, say that copies other vaults already fetched cannot be recalled. */
export type PublishAction = 'publish' | 'republish';
export const PUBLISH_RECALL_KEYS = {
  publish: 'listing.publish_recall_warning',
  republish: 'listing.republish_recall_warning',
} as const satisfies Record<PublishAction, string>;

/**
 * A visible warning placed before the publish control. It is a polite status region and the control
 * references it with aria-describedby, so a keyboard or screen reader user hears it on focus. It adds
 * no control and no extra step: publishing stays one explicit click on the existing button.
 */
export function publishRecallWarning(doc: Pick<Document, 'createElement'>, action: PublishAction, listingId: string) {
  const note = doc.createElement('p');
  note.id = `publish-recall-${listingId}`;
  note.className = 'note publish-recall';
  note.setAttribute('role', 'status');
  note.setAttribute('aria-live', 'polite');
  note.textContent = t(PUBLISH_RECALL_KEYS[action]);
  return {
    note,
    describe<T extends HTMLElement>(control: T): T { control.setAttribute('aria-describedby', note.id); return control; },
  };
}
