import { ensureFocusable, kc, mkEl, on, pd, qa } from './_dom.ts';
import type { KeyboardContract } from './types.ts';

export const SKIP_LINK_CONTRACT: KeyboardContract = /* @__PURE__ */ kc('SkipLink', 'Tab Enter', 'Focuses #main');
export interface SkipLinkOptions { readonly targetId?: string; readonly label?: string; readonly doc?: Document }

export function focusMainLandmark(target: HTMLElement | null | undefined): boolean {
  if (!target) return false;
  ensureFocusable(target); target.focus({ preventScroll: false }); return true;
}

export function SkipLink(options: SkipLinkOptions = {}): HTMLAnchorElement {
  const { targetId = 'main', label = 'Skip to main content', doc = globalThis.document } = options;
  const link = mkEl(doc, 'a', 'skip a11y-target', label, { href: `#${targetId}` });
  on(link, 'click', (e) => { const t = doc.getElementById(targetId); if (t) { pd(e); focusMainLandmark(t); } });
  return link;
}

export const createSkipLink = SkipLink;

export function bindSkipLink(root: Document | HTMLElement = globalThis.document): () => void {
  const doc = 'ownerDocument' in root && root.ownerDocument ? root.ownerDocument : (root as Document);
  const off = qa<HTMLAnchorElement>(root, 'a.skip[href^="#"]').map((link) =>
    on(link, 'click', (e) => {
      const h = link.getAttribute('href'), t = h && h.length > 1 ? doc.getElementById(h.slice(1)) : null;
      if (t) { pd(e); focusMainLandmark(t); }
    }),
  );
  return () => off.forEach((f) => f());
}
