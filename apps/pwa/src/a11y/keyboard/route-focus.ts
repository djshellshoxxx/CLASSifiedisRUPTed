import type { KeyboardContract } from './types.ts';

export const ROUTE_FOCUS_CONTRACT: KeyboardContract = Object.freeze({
  primitive: 'useRouteFocus',
  keys: ['Tab', 'Shift+Tab'],
  behavior: 'Moves focus to new view heading and updates document.title after navigation; idempotent and falls back to heading, main, then body.',
});

export interface RouteFocusFallbackInfo {
  readonly selector: string;
  readonly fallback: 'heading' | 'main' | 'body' | 'none';
}

export interface RouteFocusOptions {
  readonly doc?: Document;
  readonly appTitle?: string;
  readonly isDev?: boolean;
  readonly onFallback?: (info: RouteFocusFallbackInfo) => void;
}

export interface RouteNavigationInput {
  readonly routeId?: string;
  readonly title?: string;
  readonly target?: string | HTMLElement | null;
  readonly headingSelector?: string;
  readonly mainSelector?: string;
}

export interface RouteFocusResult {
  readonly focused: HTMLElement | null;
  readonly fallbackUsed: 'none' | 'heading' | 'main' | 'body';
  readonly titleUpdated: boolean;
  readonly idempotentNoop: boolean;
  readonly durationMs: number;
}

function nowMs(): number {
  return typeof performance !== 'undefined' && typeof performance.now === 'function'
    ? performance.now()
    : Date.now();
}

function isVisibleElement(element: Element | null): element is HTMLElement {
  if (!element || typeof (element as HTMLElement).focus !== 'function') return false;
  if ((element as HTMLElement).hidden) return false;
  if (typeof element.closest === 'function' && element.closest('[hidden], [inert]')) return false;
  return true;
}

function queryVisible(doc: Document, selector: string): HTMLElement | null {
  if (typeof doc.querySelectorAll === 'function') {
    for (const el of doc.querySelectorAll(selector)) {
      if (isVisibleElement(el)) return el;
    }
  }
  const single = typeof doc.querySelector === 'function' ? doc.querySelector(selector) : null;
  return isVisibleElement(single) ? single : null;
}

function makeFocusableAndFocus(element: HTMLElement): void {
  if (typeof element.getAttribute === 'function' && element.getAttribute('tabindex') === null && element.tabIndex < 0) {
    element.setAttribute('tabindex', '-1');
  }
  element.focus();
}

export function useRouteFocus(options: RouteFocusOptions = {}) {
  const doc = options.doc ?? globalThis.document;
  const appTitle = options.appTitle ?? 'ClassRup';
  let lastRouteKey: string | undefined;
  let lastFocused: HTMLElement | null = null;

  function warnFallback(selector: string, fallback: RouteFocusFallbackInfo['fallback']): void {
    options.onFallback?.({ selector, fallback });
    if (options.isDev) {
      // Log selector and fallback level only — never input or field values (PS-109-07.R02).
      console.warn('i18n.a11y.focus_fallback', { selector, fallback });
    }
  }

  function focus(input: RouteNavigationInput = {}): RouteFocusResult {
    const start = nowMs();
    let titleUpdated = false;
    if (input.title && doc) {
      const nextTitle = input.title.includes(appTitle) ? input.title : `${input.title} — ${appTitle}`;
      if (doc.title !== nextTitle) {
        doc.title = nextTitle;
        titleUpdated = true;
      }
    }

    const selectorDesc = typeof input.target === 'string'
      ? input.target
      : input.target?.id ? `#${input.target.id}` : input.routeId ?? 'route-target';
    const routeKey = `${input.routeId ?? ''}|${selectorDesc}`;

    let resolved: HTMLElement | null = null;
    let fallbackUsed: RouteFocusResult['fallbackUsed'] = 'none';

    if (typeof input.target === 'string') {
      resolved = queryVisible(doc, input.target);
    } else if (input.target && isVisibleElement(input.target)) {
      resolved = input.target;
    }

    if (!resolved) {
      const heading = queryVisible(doc, input.headingSelector ?? 'main h1, h1, h2');
      if (heading) {
        resolved = heading;
        if (input.target) {
          fallbackUsed = 'heading';
          warnFallback(selectorDesc, 'heading');
        }
      }
    }

    if (!resolved) {
      const main = queryVisible(doc, input.mainSelector ?? 'main, [role="main"]');
      if (main) {
        resolved = main;
        fallbackUsed = 'main';
        if (input.target) warnFallback(selectorDesc, 'main');
      }
    }

    if (!resolved && doc?.body) {
      resolved = doc.body;
      fallbackUsed = 'body';
      if (input.target) warnFallback(selectorDesc, 'body');
    }

    // Idempotency (PS-109-06.R01): calling twice on the same active target leaves focus untouched.
    if (resolved && doc?.activeElement === resolved && lastFocused === resolved && lastRouteKey === routeKey) {
      return {
        focused: resolved,
        fallbackUsed,
        titleUpdated,
        idempotentNoop: true,
        durationMs: Math.max(0, nowMs() - start),
      };
    }

    if (resolved) {
      makeFocusableAndFocus(resolved);
    }
    lastRouteKey = routeKey;
    lastFocused = resolved;

    return {
      focused: resolved,
      fallbackUsed,
      titleUpdated,
      idempotentNoop: false,
      durationMs: Math.max(0, nowMs() - start),
    };
  }

  return { focus };
}

export const createRouteFocus = useRouteFocus;
