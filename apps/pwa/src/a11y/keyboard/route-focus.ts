import { ensureFocusable, isVisibleEl, kc, qa } from './_dom.ts';
import type { KeyboardContract } from './types.ts';

export const ROUTE_FOCUS_CONTRACT: KeyboardContract = /* @__PURE__ */ kc('useRouteFocus', 'Tab Shift+Tab', 'Heading focus + title');

export interface RouteFocusFallbackInfo { readonly selector: string; readonly fallback: 'heading' | 'main' | 'body' | 'none' }
export interface RouteFocusOptions { readonly doc?: Document; readonly appTitle?: string; readonly isDev?: boolean; readonly onFallback?: (info: RouteFocusFallbackInfo) => void }
export interface RouteNavigationInput { readonly routeId?: string; readonly title?: string; readonly target?: string | HTMLElement | null; readonly headingSelector?: string; readonly mainSelector?: string }
export interface RouteFocusResult { readonly focused: HTMLElement | null; readonly fallbackUsed: 'none' | 'heading' | 'main' | 'body'; readonly titleUpdated: boolean; readonly idempotentNoop: boolean; readonly durationMs: number }

const nowMs = () => (typeof performance < 'u' ? performance.now() : Date.now());
const qVis = (doc: Document, sel: string): HTMLElement | null => qa(doc, sel).find(isVisibleEl) ?? null;

export function useRouteFocus(options: RouteFocusOptions = {}) {
  const { doc = globalThis.document, appTitle = 'ClassRup', isDev, onFallback } = options;
  let lastKey: string | undefined, lastEl: HTMLElement | null = null;
  const warn = (selector: string, fallback: RouteFocusFallbackInfo['fallback']) => {
    onFallback?.({ selector, fallback });
    if (isDev) console.warn('i18n.a11y.focus_fallback', { selector, fallback });
  };

  return {
    focus(input: RouteNavigationInput = {}): RouteFocusResult {
      const start = nowMs();
      let titleUpdated = false;
      if (input.title && doc) {
        const next = input.title.includes(appTitle) ? input.title : `${input.title} — ${appTitle}`;
        if (doc.title !== next) { doc.title = next; titleUpdated = true; }
      }
      const sel = typeof input.target === 'string' ? input.target : input.target?.id ? `#${input.target.id}` : input.routeId ?? 'route-target';
      const key = `${input.routeId ?? ''}|${sel}`;
      let resolved: HTMLElement | null = typeof input.target === 'string' ? qVis(doc, input.target) : (input.target && isVisibleEl(input.target) ? input.target : null);
      let fallbackUsed: RouteFocusResult['fallbackUsed'] = 'none';
      for (const [lvl, q] of [['heading', input.headingSelector ?? 'main h1, h1, h2'], ['main', input.mainSelector ?? 'main, [role="main"]']] as const) {
        if (resolved) break;
        if ((resolved = qVis(doc, q))) { fallbackUsed = lvl; if (input.target) warn(sel, lvl); }
      }
      if (!resolved && doc?.body) { resolved = doc.body; fallbackUsed = 'body'; if (input.target) warn(sel, 'body'); }
      const idempotentNoop = !!(resolved && doc?.activeElement === resolved && lastEl === resolved && lastKey === key);
      if (!idempotentNoop) {
        if (resolved) { ensureFocusable(resolved); resolved.focus(); }
        lastKey = key; lastEl = resolved;
      }
      return { focused: resolved, fallbackUsed, titleUpdated, idempotentNoop, durationMs: Math.max(0, nowMs() - start) };
    },
  };
}

export const createRouteFocus = useRouteFocus;
