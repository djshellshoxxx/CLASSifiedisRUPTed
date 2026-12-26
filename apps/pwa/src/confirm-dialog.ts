// CTR-UX-001 UX-2: destructive actions are confirmed in the accessible in-page dialog, not a browser prompt.
import { openDialog, resetDialogStack } from './a11y/keyboard/dialog.ts';
import { t } from './ui-text.ts';

export interface ConfirmRequest {
  readonly id: string;
  readonly title: string;
  readonly body: string;
  readonly confirmLabel: string;
  readonly cancelLabel?: string;
  readonly trigger?: HTMLElement | null;
  readonly doc?: Document;
  readonly lang?: string;
  readonly dir?: string;
}

/** Resolves true only for an explicit press of the confirm button. Escape and Cancel resolve false. */
export async function confirmDestructive(request: ConfirmRequest): Promise<boolean> {
  const result = await openDialog({ ...request, destructive: true, cancelLabel: request.cancelLabel ?? t('dialog.cancel') });
  return result.confirmed;
}

/** Cancel any open confirmation, for example when the vault locks underneath it. */
export function dismissConfirmations(): void { resetDialogStack(); }
