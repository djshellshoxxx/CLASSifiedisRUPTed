import { ensureFocusable, ga, isHtmlEl, isVisibleEl, kc, mkBtn, mkEl, on, pd, qa, ra, sa, sas } from './_dom.ts';
import type { KeyboardContract } from './types.ts';

export const DIALOG_CONTRACT: KeyboardContract = /* @__PURE__ */ kc('openDialog', 'Tab Shift+Tab Escape Enter Space', 'Modal dialog');

export interface DialogOptions {
  readonly id?: string; readonly title: string; readonly body?: string; readonly confirmLabel?: string; readonly cancelLabel?: string;
  readonly destructive?: boolean; readonly trigger?: HTMLElement | null; readonly doc?: Document;
  readonly lang?: string; readonly dir?: string;
  readonly renderContent?: (dialog: HTMLDialogElement, close: (result: DialogResult) => void) => void;
}
export interface DialogResult { readonly confirmed: boolean; readonly reason: 'confirm' | 'cancel' | 'escape' | 'programmatic' | 'error' }
interface Entry { readonly id?: string; readonly dialog: HTMLDialogElement; readonly trigger: HTMLElement | null; readonly chain: readonly HTMLElement[]; readonly promise: Promise<DialogResult>; readonly close: (r: DialogResult) => void }

const stack: Entry[] = [];
let seq = 0, bgSnaps: Array<[HTMLElement, string | null]> = [];
const FOC = 'a[href],button,input,select,textarea,summary,[tabindex]';
const isConn = (el: HTMLElement | null | undefined) => !!el && el.isConnected !== false;
const isFoc = (el: HTMLElement) => isVisibleEl(el) && !(el as HTMLButtonElement).disabled && (el as HTMLInputElement).type !== 'hidden' && el.tabIndex >= 0;
const getFoc = (c: HTMLElement) => qa<HTMLElement>(c, FOC).filter(isFoc);
const setInert = (el: HTMLElement, v: boolean) => {
  if (v) sas(el, { inert: '', 'aria-hidden': 'true' }); else { ra(el, 'inert'); ra(el, 'aria-hidden'); }
  (el as HTMLElement & { inert?: boolean }).inert = v;
};

function restoreFocus({ trigger, chain }: Entry, doc: Document) {
  if (trigger && isConn(trigger) && isFoc(trigger)) return trigger.focus();
  for (const a of chain) {
    if (!isConn(a) || !isVisibleEl(a)) continue;
    const t = getFoc(a)[0] ?? (typeof a.focus === 'function' ? (ensureFocusable(a), a) : null);
    if (t) return t.focus();
  }
  const top = stack.at(-1), fb = top ? (getFoc(top.dialog)[0] ?? top.dialog) : (doc.querySelector?.<HTMLElement>('main h1,h1,main,[role="main"]') ?? doc.body);
  if (typeof fb?.focus === 'function') { ensureFocusable(fb); fb.focus(); }
}

export const getOpenDialogCount = (): number => stack.length;
export const closeTopDialog = (reason: DialogResult['reason'] = 'programmatic'): boolean =>
  stack.length ? (stack.at(-1)!.close({ confirmed: reason === 'confirm', reason }), true) : false;
export function resetDialogStack(): void { while (stack.length) closeTopDialog('programmatic'); }

export function openDialog(options: DialogOptions): Promise<DialogResult> {
  const { id, title, body, confirmLabel = 'Confirm', cancelLabel = 'Cancel', destructive, trigger: optTrig, doc = globalThis.document, renderContent, lang, dir } = options;
  const dup = id && stack.find((e) => e.id === id);
  if (dup) return dup.promise;
  const trigger = optTrig !== undefined ? optTrig : (isHtmlEl(doc.activeElement) ? doc.activeElement : null);
  const chain: HTMLElement[] = [];
  for (let c = trigger?.parentElement ?? null; c; c = c.parentElement) chain.push(c);

  const heading = mkEl(doc, 'h2', 'a11y-dialog-title', title, { tabindex: '-1', id: `a11y-d-${++seq}` });
  const dialog = mkEl(doc, 'dialog', 'a11y-dialog', undefined, { 'aria-modal': 'true', role: 'dialog', 'aria-labelledby': heading.id }) as HTMLDialogElement;
  if (lang) sa(dialog, 'lang', lang);
  if (dir) sa(dialog, 'dir', dir);
  dialog.append(heading);
  if (body) dialog.append(mkEl(doc, 'p', '', body));

  let settled = false, resolve!: (r: DialogResult) => void;
  const promise = new Promise<DialogResult>((r) => { resolve = r; }), off: Array<() => void> = [];
  const end = (reason: DialogResult['reason']) => finalize({ confirmed: reason === 'confirm', reason });
  const finalize = (res: DialogResult) => {
    if (settled) return;
    settled = true;
    const wasTop = stack.at(-1) === entry, i = stack.indexOf(entry);
    if (i !== -1) stack.splice(i, 1);
    off.forEach((fn) => fn());
    try { if (dialog.open) dialog.close?.(); } catch {}
    ra(dialog, 'open'); dialog.open = false; dialog.remove?.();
    if (stack.length) setInert(stack.at(-1)!.dialog, false);
    else for (const [el, ah] of bgSnaps.splice(0)) { setInert(el, false); if (ah !== null) sa(el, 'aria-hidden', ah); }
    if (wasTop) restoreFocus(entry, doc);
    resolve(res);
  };
  const entry: Entry = { id, dialog, trigger, chain, promise, close: finalize };

  try {
    if (renderContent) renderContent(dialog, finalize);
    else {
      const act = mkEl(doc, 'div', 'actions a11y-dialog-actions');
      act.append(mkBtn(doc, cancelLabel, () => end('cancel')), mkBtn(doc, confirmLabel, () => end('confirm'), destructive ? 'a11y-btn a11y-target destructive' : 'a11y-btn a11y-target'));
      dialog.append(act);
    }
    if (stack.length) setInert(stack.at(-1)!.dialog, true);
    doc.body.append(dialog);
    if (!bgSnaps.length) for (const ch of Array.from(doc.body?.children ?? []) as HTMLElement[]) {
      if (ch !== dialog && ch.tagName !== 'DIALOG' && !ch.hasAttribute?.('inert')) { bgSnaps.push([ch, ga(ch, 'aria-hidden')]); setInert(ch, true); }
    }
    stack.push(entry);
    off.push(
      on(dialog, 'keydown', (ev) => {
        const ke = ev as KeyboardEvent;
        if (stack.at(-1) !== entry) return;
        if (ke.key === 'Escape') { pd(ke); ke.stopPropagation?.(); return end('escape'); }
        if (ke.key !== 'Tab') return;
        const list = getFoc(dialog);
        if (!list.length) { pd(ke); return heading.focus?.(); }
        const first = list[0]!, last = list.at(-1)!, act = doc.activeElement as HTMLElement | null, out = !dialog.contains?.(act);
        if (ke.shiftKey ? (act === first || act === heading || out) : (act === last || out)) { pd(ke); (ke.shiftKey ? last : first).focus(); }
      }),
      on(dialog, 'cancel', (e) => { pd(e); end('escape'); }),
      on(dialog, 'close', () => end('programmatic')),
    );
    dialog.showModal ? dialog.showModal() : (dialog.open = true, sa(dialog, 'open', ''));
    heading.focus?.();
  } catch { end('error'); }
  return promise;
}
