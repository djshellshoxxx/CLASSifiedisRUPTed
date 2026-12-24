// CTR-UX-001 UX-2: an explicit loading state for a view that has nothing to show yet.
import { t } from './ui-text.ts';

export async function whileLoading(container: HTMLElement, fn: () => Promise<void>): Promise<void> {
  let placeholder: HTMLElement | undefined;
  if (!container.childElementCount) {
    placeholder = container.ownerDocument.createElement(container.tagName === 'OL' || container.tagName === 'UL' ? 'li' : 'p');
    placeholder.textContent = t('shell.loading_records');
    container.append(placeholder);
  }
  container.setAttribute('aria-busy', 'true');
  try { await fn(); }
  finally { placeholder?.remove(); container.setAttribute('aria-busy', 'false'); }
}
