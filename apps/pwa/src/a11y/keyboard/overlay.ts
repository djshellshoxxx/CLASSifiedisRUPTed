import { A11Y_RULE_CODES, type A11yErrorCode, type A11yRuleId } from './types.ts';
import { checkElementFocusObscured, measureHitTarget } from './viewport.ts';

/** Marker string verified absent from production bundles (PS-109-05.R03 / TEST-PS-109-09.T18). */
export const A11Y_DEV_OVERLAY_MARKER = 'classrup-a11y-dev-overlay';

export interface DevOverlayFinding {
  readonly element: Element;
  readonly rule: A11yRuleId;
  readonly code: A11yErrorCode;
  readonly message: string;
}

const INTERACTIVE_SELECTOR = 'button, a[href], input:not([type="hidden"]), select, textarea, summary, [role="button"], [role="tab"], [role="menuitem"], [role="slider"]';

export function annotateOverlayFinding(element: Element, rule: A11yRuleId, code: A11yErrorCode): void {
  element.setAttribute?.('data-a11y-overlay', A11Y_DEV_OVERLAY_MARKER);
  element.setAttribute?.('data-a11y-rule', rule);
  element.setAttribute?.('data-a11y-code', code);
  element.classList?.add('a11y-dev-overlay-mark');
}

export function clearDevOverlay(root: ParentNode | undefined = globalThis.document): void {
  if (!root || typeof root.querySelectorAll !== 'function') return;
  for (const el of root.querySelectorAll('[data-a11y-overlay]')) {
    el.removeAttribute('data-a11y-overlay');
    el.removeAttribute('data-a11y-rule');
    el.removeAttribute('data-a11y-code');
    el.classList?.remove('a11y-dev-overlay-mark');
  }
}

/** Runs DOM-level keyboard & target-size overlay diagnostics in development builds only. */
export function runDevOverlayAudit(
  root: ParentNode | undefined = globalThis.document,
  doc: Document | undefined = globalThis.document,
): DevOverlayFinding[] {
  const findings: DevOverlayFinding[] = [];
  if (!root || typeof root.querySelectorAll !== 'function') return findings;
  clearDevOverlay(root);

  // V01: positive tabindex
  for (const el of root.querySelectorAll('[tabindex]')) {
    const raw = Number(el.getAttribute('tabindex'));
    if (Number.isFinite(raw) && raw > 0) {
      annotateOverlayFinding(el, 'V01', A11Y_RULE_CODES.V01);
      findings.push({ element: el, rule: 'V01', code: A11Y_RULE_CODES.V01, message: `tabindex=${raw}` });
    }
  }

  // V08: computed hit target size < 44x44
  for (const el of root.querySelectorAll(INTERACTIVE_SELECTOR)) {
    if ((el as HTMLElement).hidden) continue;
    const hit = measureHitTarget(el);
    if (!hit.passes) {
      annotateOverlayFinding(el, 'V08', A11Y_RULE_CODES.V08);
      findings.push({
        element: el,
        rule: 'V08',
        code: A11Y_RULE_CODES.V08,
        message: `${Math.round(hit.width)}x${Math.round(hit.height)} < 44x44`,
      });
    }
  }

  // V04: draggable element without button alternative inside closest widget
  for (const el of root.querySelectorAll('[draggable="true"]')) {
    const scope = el.closest?.('[data-reorder-index], .a11y-reorder-list, .widget') ?? el.parentElement ?? el;
    if (!scope.querySelector('button')) {
      annotateOverlayFinding(el, 'V04', A11Y_RULE_CODES.V04);
      findings.push({ element: el, rule: 'V04', code: A11Y_RULE_CODES.V04, message: 'Draggable without button alternative' });
    }
  }

  // V06: active element obscured by sticky/fixed overlay
  if (doc?.activeElement && doc.activeElement !== doc.body) {
    const obs = checkElementFocusObscured(doc.activeElement, doc);
    if (obs.obscured) {
      annotateOverlayFinding(doc.activeElement, 'V06', A11Y_RULE_CODES.V06);
      findings.push({ element: doc.activeElement, rule: 'V06', code: A11Y_RULE_CODES.V06, message: `Obscured by ${obs.coveredBy}` });
    }
  }

  return findings;
}

export function installA11yDevOverlay(doc: Document | undefined = globalThis.document): () => void {
  if (!doc) return () => {};
  const run = () => runDevOverlayAudit(doc, doc);
  run();
  doc.addEventListener('focusin', run);
  return () => {
    doc.removeEventListener('focusin', run);
    clearDevOverlay(doc);
  };
}
