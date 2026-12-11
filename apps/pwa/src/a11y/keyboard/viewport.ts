import { computeScrollPadding } from './tokens.ts';
import { gb, isHtmlEl, on, qa } from './_dom.ts';
import { A11Y_RULE_CODES, type A11yErrorCode } from './types.ts';

export interface RectLike { readonly top: number; readonly left: number; readonly right: number; readonly bottom: number; readonly width: number; readonly height: number }
export interface ObscuredCheckResult { readonly obscured: boolean; readonly code?: A11yErrorCode; readonly coveredBy?: string }
export interface HitTargetResult { readonly width: number; readonly height: number; readonly passes: boolean; readonly inlineExempt: boolean; readonly code?: A11yErrorCode }

const getSticky = (doc: Document, sel = '*'): Element[] => {
  const v = doc.defaultView;
  return !v ? [] : qa<Element>(doc, sel).filter((el) => {
    const s = v.getComputedStyle(el);
    return s.display !== 'none' && s.visibility !== 'hidden' && (s.position === 'fixed' || s.position === 'sticky');
  });
};

const findObscuring = (el: Element, sticky: readonly Element[]): Element | undefined => {
  const r = gb(el);
  if (!r.width || !r.height) return undefined;
  return sticky.find((c) => {
    if (c === el || c.contains(el) || el.contains(c)) return false;
    const cr = gb(c);
    return cr.width > 0 && cr.height > 0 && r.top >= cr.top && r.left >= cr.left && r.bottom <= cr.bottom && r.right <= cr.right;
  });
};

export function checkElementFocusObscured(el: Element, doc: Document | undefined = globalThis.document, sticky?: readonly Element[]): ObscuredCheckResult {
  if (!doc?.defaultView) return { obscured: false };
  const hit = findObscuring(el, sticky ?? getSticky(doc));
  return hit ? { obscured: true, code: A11Y_RULE_CODES.V06, coveredBy: hit.id ? `#${hit.id}` : hit.tagName.toLowerCase() } : { obscured: false };
}

export const ensureFocusNotObscured = (el: HTMLElement | null | undefined, doc: Document | undefined = globalThis.document, sticky?: readonly Element[]): boolean =>
  !!el?.scrollIntoView && checkElementFocusObscured(el, doc, sticky).obscured ? (el.scrollIntoView({ block: 'center', inline: 'nearest' }), true) : false;

export function observeVisualViewport(doc: Document | undefined = globalThis.document, options: { topBarSelector?: string; bottomBarSelector?: string } = {}): () => void {
  const view = doc?.defaultView, root = doc?.documentElement;
  if (!doc || !view || !root) return () => {};
  const { topBarSelector, bottomBarSelector } = options;
  let sticky: Element[] = [];
  const barSel = [topBarSelector, bottomBarSelector, 'header', 'nav', '[data-sticky]'].filter(Boolean).join(',');
  const measure = () => {
    sticky = getSticky(doc, barSel);
    const vv = view.visualViewport, kb = vv ? Math.max(0, view.innerHeight - vv.height - vv.offsetTop) : 0;
    const h = (s?: string) => (s ? doc.querySelector(s)?.getBoundingClientRect().height : 0) ?? 0;
    const { tokens } = computeScrollPadding({ topBarHeight: h(topBarSelector), bottomBarHeight: h(bottomBarSelector), keyboardInset: kb });
    for (const [k, v] of Object.entries(tokens)) root.style.setProperty(k, v);
    if (kb > 0 && isHtmlEl(doc.activeElement)) doc.activeElement.scrollIntoView({ block: 'nearest', inline: 'nearest' });
  };
  measure();
  const off = [
    on(view, 'resize', measure),
    view.visualViewport ? on(view.visualViewport, 'resize', measure) : () => {},
    on(doc, 'focusin', (e) => {
      if (isHtmlEl(e.target) && findObscuring(e.target, sticky)) e.target.scrollIntoView?.({ block: 'center', inline: 'nearest' });
    }),
  ];
  return () => off.forEach((f) => f());
}

export const isInlineRunningTextLink = (el: Element): boolean =>
  el.tagName.toLowerCase() === 'a' && !['skip', 'cdl-home', 'a11y-target'].some((c) => el.classList?.contains(c)) && /^(p|li|span)$/i.test(el.parentElement?.tagName ?? '');

export function measureHitTarget(el: Element, minPx = 44): HitTargetResult {
  const inlineExempt = isInlineRunningTextLink(el);
  let r = gb(el);
  if (el.tagName.toLowerCase() === 'input' && /^(checkbox|radio)$/i.test((el as HTMLInputElement).type ?? '')) {
    const lr = el.closest?.('label')?.getBoundingClientRect();
    if (lr) r = { ...lr, width: Math.max(r.width, lr.width), height: Math.max(r.height, lr.height) };
  }
  const passes = inlineExempt || (r.width >= minPx && r.height >= minPx);
  return { width: r.width, height: r.height, passes, inlineExempt, ...(passes ? {} : { code: A11Y_RULE_CODES.V08 }) };
}
