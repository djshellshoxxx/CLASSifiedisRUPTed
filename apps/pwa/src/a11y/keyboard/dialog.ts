import type { KeyboardContract } from './types.ts';

export const DIALOG_CONTRACT: KeyboardContract = Object.freeze({
  primitive: 'openDialog',
  keys: ['Tab', 'Shift+Tab', 'Escape', 'Enter', 'Space'],
  behavior: 'Moves focus into dialog on open, traps Tab/Shift+Tab inside, Escape closes top dialog, and focus returns to trigger or nearest focusable ancestor.',
});

export interface DialogOptions {
  readonly id?: string;
  readonly title: string;
  readonly body?: string;
  readonly confirmLabel?: string;
  readonly cancelLabel?: string;
  readonly destructive?: boolean;
  readonly trigger?: HTMLElement | null;
  readonly doc?: Document;
  readonly renderContent?: (dialog: HTMLDialogElement, close: (result: DialogResult) => void) => void;
}

export interface DialogResult {
  readonly confirmed: boolean;
  readonly reason: 'confirm' | 'cancel' | 'escape' | 'programmatic' | 'error';
}

interface InertSnapshot {
  readonly element: HTMLElement;
  readonly hadInert: boolean;
  readonly prevAriaHidden: string | null;
}

interface DialogStackEntry {
  readonly id?: string;
  readonly dialog: HTMLDialogElement;
  readonly trigger: HTMLElement | null;
  readonly ancestorChain: readonly HTMLElement[];
  readonly inertSnapshots: readonly InertSnapshot[];
  readonly promise: Promise<DialogResult>;
  readonly close: (result: DialogResult) => void;
  closed: boolean;
}

const dialogStack: DialogStackEntry[] = [];

const FOCUSABLE_SELECTOR = [
  'a[href]',
  'button:not([disabled])',
  'input:not([disabled]):not([type="hidden"])',
  'select:not([disabled])',
  'textarea:not([disabled])',
  'summary',
  '[tabindex]:not([tabindex="-1"])',
].join(', ');

function isElementConnected(el: HTMLElement | null | undefined, doc: Document): boolean {
  if (!el) return false;
  if ('isConnected' in el && typeof el.isConnected === 'boolean') return el.isConnected;
  return doc.body ? (doc.body === el || doc.body.contains?.(el) === true) : true;
}

function isElementFocusable(el: HTMLElement): boolean {
  if (el.hidden) return false;
  if ((el as HTMLButtonElement).disabled) return false;
  if (typeof el.hasAttribute === 'function' && el.hasAttribute('inert')) return false;
  if (typeof el.closest === 'function' && el.closest('[hidden], [inert]')) return false;
  return typeof el.focus === 'function';
}

function getFocusableDescendants(container: HTMLElement): HTMLElement[] {
  if (typeof container.querySelectorAll !== 'function') return [];
  return Array.from(container.querySelectorAll<HTMLElement>(FOCUSABLE_SELECTOR)).filter(isElementFocusable);
}

function captureAncestorChain(trigger: HTMLElement | null): HTMLElement[] {
  const chain: HTMLElement[] = [];
  let current: HTMLElement | null = trigger;
  while (current) {
    chain.push(current);
    current = current.parentElement;
  }
  return chain;
}

function applyBackgroundInert(doc: Document, activeDialog: HTMLElement): InertSnapshot[] {
  const snapshots: InertSnapshot[] = [];
  const body = doc.body;
  if (!body || !body.children) return snapshots;
  for (const child of Array.from(body.children)) {
    const el = child as HTMLElement;
    if (el === activeDialog) continue;
    // Keep parent dialogs inert while nested dialog is open, restoring cleanly on pop.
    const hadInert = typeof el.hasAttribute === 'function' ? el.hasAttribute('inert') : false;
    const prevAriaHidden = typeof el.getAttribute === 'function' ? el.getAttribute('aria-hidden') : null;
    snapshots.push({ element: el, hadInert, prevAriaHidden });
    if (typeof el.setAttribute === 'function') {
      el.setAttribute('inert', '');
      el.setAttribute('aria-hidden', 'true');
    }
    (el as HTMLElement & { inert?: boolean }).inert = true;
  }
  return snapshots;
}

function restoreBackgroundInert(snapshots: readonly InertSnapshot[]): void {
  for (const { element, hadInert, prevAriaHidden } of snapshots) {
    if (!hadInert) {
      element.removeAttribute?.('inert');
      (element as HTMLElement & { inert?: boolean }).inert = false;
    }
    if (prevAriaHidden === null) {
      element.removeAttribute?.('aria-hidden');
    } else {
      element.setAttribute?.('aria-hidden', prevAriaHidden);
    }
  }
}

function restoreFocus(entry: DialogStackEntry, doc: Document): void {
  const parentEntry = dialogStack[dialogStack.length - 1];
  const trigger = entry.trigger;
  if (trigger && isElementConnected(trigger, doc) && isElementFocusable(trigger)) {
    trigger.focus();
    return;
  }
  for (const ancestor of entry.ancestorChain) {
    if (ancestor === trigger) continue;
    if (!isElementConnected(ancestor, doc) || ancestor.hidden) continue;
    const focusables = getFocusableDescendants(ancestor);
    const fallbackChild = focusables.find((candidate) => !ancestor.contains || ancestor.contains(candidate));
    if (fallbackChild && isElementFocusable(fallbackChild)) {
      fallbackChild.focus();
      return;
    }
    if (typeof ancestor.focus === 'function') {
      if (typeof ancestor.getAttribute === 'function' && ancestor.getAttribute('tabindex') === null && ancestor.tabIndex < 0) {
        ancestor.setAttribute('tabindex', '-1');
      }
      ancestor.focus();
      return;
    }
  }
  if (parentEntry) {
    const inside = getFocusableDescendants(parentEntry.dialog)[0] ?? parentEntry.dialog;
    inside.focus?.();
    return;
  }
  const heading = doc.querySelector?.<HTMLElement>('main h1, h1, main, [role="main"]') ?? doc.body;
  if (heading && typeof heading.focus === 'function') {
    if (typeof heading.getAttribute === 'function' && heading.getAttribute('tabindex') === null && heading.tabIndex < 0) {
      heading.setAttribute('tabindex', '-1');
    }
    heading.focus();
  }
}

export function getOpenDialogCount(): number {
  return dialogStack.length;
}

export function closeTopDialog(reason: DialogResult['reason'] = 'programmatic'): boolean {
  const top = dialogStack[dialogStack.length - 1];
  if (!top) return false;
  top.close({ confirmed: reason === 'confirm', reason });
  return true;
}

export function resetDialogStack(): void {
  while (dialogStack.length > 0) {
    const top = dialogStack[dialogStack.length - 1]!;
    top.close({ confirmed: false, reason: 'programmatic' });
  }
}

/** Opens an accessible modal on the native <dialog> element with focus trap, Escape close, and stack focus restoration. */
export function openDialog(options: DialogOptions): Promise<DialogResult> {
  if (options.id) {
    const existing = dialogStack.find((entry) => entry.id === options.id && !entry.closed);
    if (existing) return existing.promise;
  }

  const doc = options.doc ?? globalThis.document;
  const trigger = options.trigger !== undefined
    ? options.trigger
    : (doc.activeElement instanceof HTMLElement ? doc.activeElement : (doc.activeElement as HTMLElement | null));
  const ancestorChain = captureAncestorChain(trigger);

  const dialog = doc.createElement('dialog') as HTMLDialogElement;
  dialog.className = 'a11y-dialog';
  dialog.setAttribute('aria-modal', 'true');
  dialog.setAttribute('role', 'dialog');

  const heading = doc.createElement('h2');
  heading.className = 'a11y-dialog-title';
  heading.id = `a11y-dialog-title-${dialogStack.length + 1}-${Math.random().toString(36).slice(2, 7)}`;
  heading.setAttribute('tabindex', '-1');
  heading.textContent = options.title;
  dialog.setAttribute('aria-labelledby', heading.id);
  dialog.append(heading);

  if (options.body) {
    const body = doc.createElement('p');
    body.className = 'a11y-dialog-body';
    body.textContent = options.body;
    dialog.append(body);
  }

  let settled = false;
  let resolvePromise!: (result: DialogResult) => void;
  const promise = new Promise<DialogResult>((resolve) => {
    resolvePromise = resolve;
  });

  const cleanupListeners: Array<() => void> = [];
  let entry!: DialogStackEntry;

  const finalize = (result: DialogResult) => {
    if (settled) return;
    settled = true;
    entry.closed = true;

    const index = dialogStack.indexOf(entry);
    if (index !== -1) dialogStack.splice(index, 1);

    for (const off of cleanupListeners) off();
    restoreBackgroundInert(entry.inertSnapshots);

    // Ensure the parent dialog (if any) is no longer inert before restoring focus.
    const parent = dialogStack[dialogStack.length - 1];
    if (parent) {
      parent.dialog.removeAttribute?.('inert');
      (parent.dialog as HTMLElement & { inert?: boolean }).inert = false;
      parent.dialog.removeAttribute?.('aria-hidden');
    }

    try {
      if (typeof dialog.close === 'function' && dialog.open) {
        dialog.close();
      } else {
        dialog.open = false;
        dialog.removeAttribute?.('open');
      }
    } catch {
      dialog.open = false;
      dialog.removeAttribute?.('open');
    }

    if (typeof dialog.dispatchEvent === 'function' && typeof CustomEvent === 'function') {
      dialog.dispatchEvent(new CustomEvent('a11y-dialog-close', { detail: result }));
    }
    dialog.remove?.();
    restoreFocus(entry, doc);
    resolvePromise(result);
  };

  try {
    if (options.renderContent) {
      options.renderContent(dialog, finalize);
    } else {
      const actions = doc.createElement('div');
      actions.className = 'actions a11y-dialog-actions';
      const confirmBtn = doc.createElement('button');
      confirmBtn.type = 'button';
      confirmBtn.className = options.destructive ? 'a11y-btn a11y-target destructive' : 'a11y-btn a11y-target';
      confirmBtn.textContent = options.confirmLabel ?? 'Confirm';
      confirmBtn.addEventListener('click', () => finalize({ confirmed: true, reason: 'confirm' }));

      const cancelBtn = doc.createElement('button');
      cancelBtn.type = 'button';
      cancelBtn.className = 'secondary a11y-btn a11y-target';
      cancelBtn.textContent = options.cancelLabel ?? 'Cancel';
      cancelBtn.addEventListener('click', () => finalize({ confirmed: false, reason: 'cancel' }));

      actions.append(cancelBtn, confirmBtn);
      dialog.append(actions);
    }

    const parent = dialogStack[dialogStack.length - 1];
    if (parent) {
      parent.dialog.setAttribute?.('inert', '');
      (parent.dialog as HTMLElement & { inert?: boolean }).inert = true;
    }

    doc.body.append(dialog);
    const inertSnapshots = applyBackgroundInert(doc, dialog);

    entry = {
      id: options.id,
      dialog,
      trigger,
      ancestorChain,
      inertSnapshots,
      promise,
      close: finalize,
      closed: false,
    };
    dialogStack.push(entry);

    const onKeyDown = (event: Event) => {
      const ke = event as KeyboardEvent;
      if (dialogStack[dialogStack.length - 1] !== entry) return;
      if (ke.key === 'Escape') {
        ke.preventDefault?.();
        ke.stopPropagation?.();
        finalize({ confirmed: false, reason: 'escape' });
        return;
      }
      if (ke.key === 'Tab') {
        const focusables = getFocusableDescendants(dialog);
        if (focusables.length === 0) {
          ke.preventDefault?.();
          heading.focus?.();
          return;
        }
        const first = focusables[0]!;
        const last = focusables[focusables.length - 1]!;
        const active = doc.activeElement as HTMLElement | null;
        if (ke.shiftKey) {
          if (active === first || active === heading || !dialog.contains?.(active)) {
            ke.preventDefault?.();
            last.focus();
          }
        } else if (active === last || !dialog.contains?.(active)) {
          ke.preventDefault?.();
          first.focus();
        }
      }
    };

    const onCancel = (event: Event) => {
      event.preventDefault?.();
      finalize({ confirmed: false, reason: 'escape' });
    };

    dialog.addEventListener('keydown', onKeyDown);
    dialog.addEventListener('cancel', onCancel);
    cleanupListeners.push(() => {
      dialog.removeEventListener('keydown', onKeyDown);
      dialog.removeEventListener('cancel', onCancel);
    });

    if (typeof dialog.showModal === 'function') {
      dialog.showModal();
    } else {
      dialog.open = true;
      dialog.setAttribute?.('open', '');
    }
    heading.focus?.();
  } catch {
    if (!entry) {
      entry = {
        id: options.id,
        dialog,
        trigger,
        ancestorChain,
        inertSnapshots: [],
        promise,
        close: finalize,
        closed: false,
      };
    }
    finalize({ confirmed: false, reason: 'error' });
  }

  return promise;
}
