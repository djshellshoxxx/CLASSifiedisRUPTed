import type { KeyboardContract } from './types.ts';

export const isHtmlEl = (n: unknown): n is HTMLElement =>
  (typeof HTMLElement < 'u' && n instanceof HTMLElement) || typeof (n as HTMLElement | null)?.focus === 'function';

export const isVisibleEl = (el: Element | null): el is HTMLElement =>
  isHtmlEl(el) && !el.hidden && !el.closest?.('[hidden],[inert]');

export const ga = (el: Element, k: string): string | null => el.getAttribute?.(k) ?? null;
export const sa = (el: Element, k: string, v: string): void => { el.setAttribute?.(k, v); };
export const ra = (el: Element, k: string): void => { el.removeAttribute?.(k); };
export const sas = (el: Element, attrs: Record<string, string>): void => { for (const k in attrs) sa(el, k, attrs[k]!); };
export const qa = <T extends Element = HTMLElement>(el: ParentNode, s: string): T[] => Array.from(el.querySelectorAll?.<T>(s) ?? []);
export const gb = (el: Element): DOMRect => el.getBoundingClientRect();
export const pd = (e: Event): void => { e.preventDefault?.(); };

export function mkEl<K extends keyof HTMLElementTagNameMap>(
  doc: Document,
  tag: K,
  cls?: string,
  text?: string,
  attrs?: Record<string, string>,
): HTMLElementTagNameMap[K] {
  const e = doc.createElement(tag);
  if (cls) e.className = cls;
  if (text !== undefined) e.textContent = text;
  if (attrs) sas(e, attrs);
  return e;
}

export function mkBtn(doc: Document, text: string, onClick: () => void, cls = 'secondary a11y-btn a11y-target', attrs?: Record<string, string>) {
  const b = mkEl(doc, 'button', cls, text, attrs);
  b.type = 'button';
  b.addEventListener('click', onClick);
  return b;
}

export const ensureFocusable = (el: HTMLElement): void => {
  if (ga(el, 'tabindex') === null && el.tabIndex < 0) sa(el, 'tabindex', '-1');
};

export const kc = (primitive: string, keys: string | readonly string[], behavior: string): KeyboardContract => ({
  primitive,
  keys: typeof keys === 'string' ? keys.split(' ') : keys,
  behavior,
});

export const on = (el: EventTarget, type: string, fn: (e: Event) => void): (() => void) => {
  el.addEventListener(type, fn);
  return () => el.removeEventListener(type, fn);
};
