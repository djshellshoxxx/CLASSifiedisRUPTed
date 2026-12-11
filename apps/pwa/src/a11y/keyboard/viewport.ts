import { computeScrollPadding } from './tokens.ts';
import { A11Y_RULE_CODES, type A11yErrorCode } from './types.ts';

export interface RectLike {
  readonly top: number;
  readonly left: number;
  readonly right: number;
  readonly bottom: number;
  readonly width: number;
  readonly height: number;
}

export interface ObscuredCheckResult {
  readonly obscured: boolean;
  readonly code?: A11yErrorCode;
  readonly coveredBy?: string;
}

export interface HitTargetResult {
  readonly width: number;
  readonly height: number;
  readonly passes: boolean;
  readonly inlineExempt: boolean;
  readonly code?: A11yErrorCode;
}

function rectsOverlap(a: RectLike, b: RectLike): boolean {
  return a.left < b.right && a.right > b.left && a.top < b.bottom && a.bottom > b.top;
}

function rectContains(outer: RectLike, inner: RectLike): boolean {
  return (
    inner.top >= outer.top &&
    inner.left >= outer.left &&
    inner.bottom <= outer.bottom &&
    inner.right <= outer.right
  );
}

/** Checks if a focused element is fully covered by a sticky or fixed element (WCAG 2.4.11 / V06). */
export function checkElementFocusObscured(
  element: Element,
  doc: Document | undefined = globalThis.document,
): ObscuredCheckResult {
  const rect = element.getBoundingClientRect();
  if (rect.width === 0 || rect.height === 0) return { obscured: false };
  const view = doc?.defaultView;
  if (!doc || !view || typeof doc.querySelectorAll !== 'function') return { obscured: false };

  const candidates = Array.from(doc.querySelectorAll('*'));
  for (const candidate of candidates) {
    if (candidate === element || candidate.contains(element) || element.contains(candidate)) continue;
    const style = view.getComputedStyle(candidate);
    if (style.display === 'none' || style.visibility === 'hidden') continue;
    if (style.position !== 'fixed' && style.position !== 'sticky') continue;
    const coverRect = candidate.getBoundingClientRect();
    if (coverRect.width <= 0 || coverRect.height <= 0) continue;
    if (rectsOverlap(rect, coverRect) && rectContains(coverRect, rect)) {
      const id = candidate.id ? `#${candidate.id}` : candidate.tagName.toLowerCase();
      return { obscured: true, code: A11Y_RULE_CODES.V06, coveredBy: id };
    }
  }
  return { obscured: false };
}

/** Scrolls focused element into view if obscured by sticky bars or virtual keyboard insets. */
export function ensureFocusNotObscured(
  element: HTMLElement | null | undefined,
  doc: Document | undefined = globalThis.document,
): boolean {
  if (!element || typeof element.scrollIntoView !== 'function') return false;
  const check = checkElementFocusObscured(element, doc);
  if (check.obscured) {
    element.scrollIntoView({ block: 'center', inline: 'nearest' });
    return true;
  }
  return false;
}

/** Tracks visualViewport (virtual keyboard) and sticky bars to adjust --scroll-pad-top and --scroll-pad-bottom. */
export function observeVisualViewport(
  doc: Document | undefined = globalThis.document,
  options: { topBarSelector?: string; bottomBarSelector?: string } = {},
): () => void {
  const view = doc?.defaultView;
  const root = doc?.documentElement;
  if (!doc || !view || !root) return () => {};

  const measure = () => {
    const topEl = options.topBarSelector ? doc.querySelector(options.topBarSelector) : null;
    const bottomEl = options.bottomBarSelector ? doc.querySelector(options.bottomBarSelector) : null;
    const topBarHeight = topEl ? topEl.getBoundingClientRect().height : 0;
    const bottomBarHeight = bottomEl ? bottomEl.getBoundingClientRect().height : 0;
    const vv = view.visualViewport;
    const keyboardInset = vv ? Math.max(0, view.innerHeight - vv.height - vv.offsetTop) : 0;
    const { tokens } = computeScrollPadding({ topBarHeight, bottomBarHeight, keyboardInset });
    root.style.setProperty('--scroll-pad-top', tokens['--scroll-pad-top']);
    root.style.setProperty('--scroll-pad-bottom', tokens['--scroll-pad-bottom']);
    if (keyboardInset > 0 && doc.activeElement instanceof HTMLElement) {
      doc.activeElement.scrollIntoView({ block: 'nearest', inline: 'nearest' });
    }
  };

  measure();
  view.addEventListener('resize', measure);
  view.visualViewport?.addEventListener('resize', measure);
  const onFocusIn = (event: Event) => {
    if (event.target instanceof HTMLElement) {
      ensureFocusNotObscured(event.target, doc);
    }
  };
  doc.addEventListener('focusin', onFocusIn);

  return () => {
    view.removeEventListener('resize', measure);
    view.visualViewport?.removeEventListener('resize', measure);
    doc.removeEventListener('focusin', onFocusIn);
  };
}

export function isInlineRunningTextLink(element: Element): boolean {
  if (element.tagName.toLowerCase() !== 'a') return false;
  if (element.classList?.contains('skip') || element.classList?.contains('cdl-home') || element.classList?.contains('a11y-target')) {
    return false;
  }
  const parentTag = element.parentElement?.tagName.toLowerCase();
  return parentTag === 'p' || parentTag === 'li' || parentTag === 'span';
}

/** Measures computed hit target size against project minimum 44x44 CSS px (V08). */
export function measureHitTarget(element: Element, minPx = 44): HitTargetResult {
  const inlineExempt = isInlineRunningTextLink(element);
  let rect = element.getBoundingClientRect();
  // For labeled checkboxes/radios, the associated <label> provides the clickable hit target.
  const tag = element.tagName.toLowerCase();
  const type = (element as HTMLInputElement).type?.toLowerCase();
  if (tag === 'input' && (type === 'checkbox' || type === 'radio')) {
    const label = element.closest?.('label');
    if (label) {
      const labelRect = label.getBoundingClientRect();
      rect = {
        width: Math.max(rect.width, labelRect.width),
        height: Math.max(rect.height, labelRect.height),
        top: labelRect.top,
        left: labelRect.left,
        right: labelRect.right,
        bottom: labelRect.bottom,
        x: labelRect.x,
        y: labelRect.y,
        toJSON: labelRect.toJSON,
      };
    }
  }
  const passes = inlineExempt || (rect.width >= minPx && rect.height >= minPx);
  return {
    width: rect.width,
    height: rect.height,
    passes,
    inlineExempt,
    ...(passes ? {} : { code: A11Y_RULE_CODES.V08 }),
  };
}
