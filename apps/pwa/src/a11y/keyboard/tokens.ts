export interface A11yTokens {
  readonly '--target-min': string;
  readonly '--focus-ring-width': string;
  readonly '--focus-outline-width': string;
  readonly '--focus-ring-offset': string;
  readonly '--scroll-pad-top': string;
  readonly '--scroll-pad-bottom': string;
  readonly '--target-inline-spacing': string;
}

export const A11Y_TOKENS_VERSION = '1.1.0';

export const A11Y_TOKENS_V1: Readonly<Omit<A11yTokens, '--focus-outline-width'>> = Object.freeze({
  '--target-min': '44px',
  '--focus-ring-width': '2px',
  '--focus-ring-offset': '2px',
  '--scroll-pad-top': '0px',
  '--scroll-pad-bottom': '0px',
  '--target-inline-spacing': '8px',
});

export const DEFAULT_A11Y_TOKENS: Readonly<A11yTokens> = Object.freeze({
  ...A11Y_TOKENS_V1,
  '--focus-outline-width': '2px',
});

export const TOKEN_VERSIONS = Object.freeze({
  '1.0': A11Y_TOKENS_V1,
  '1.1': DEFAULT_A11Y_TOKENS,
});

export interface StickyBarInsets {
  readonly topBarHeight?: number;
  readonly bottomBarHeight?: number;
  readonly keyboardInset?: number;
  readonly extraMargin?: number;
}

export interface ComputedScrollPadding {
  readonly scrollPadTopPx: number;
  readonly scrollPadBottomPx: number;
  readonly tokens: {
    readonly '--scroll-pad-top': string;
    readonly '--scroll-pad-bottom': string;
  };
}

function clampNonNegative(value: number | undefined): number {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? Math.round(value) : 0;
}

/** Computes scroll-padding tokens so sticky bars and virtual keyboards never obscure focused controls (WCAG 2.4.11). */
export function computeScrollPadding(insets: StickyBarInsets = {}): ComputedScrollPadding {
  const margin = clampNonNegative(insets.extraMargin ?? 8);
  const top = clampNonNegative(insets.topBarHeight);
  const bottom = clampNonNegative(insets.bottomBarHeight) + clampNonNegative(insets.keyboardInset);
  const scrollPadTopPx = top > 0 ? top + margin : 0;
  const scrollPadBottomPx = bottom > 0 ? bottom + margin : 0;
  return {
    scrollPadTopPx,
    scrollPadBottomPx,
    tokens: {
      '--scroll-pad-top': `${scrollPadTopPx}px`,
      '--scroll-pad-bottom': `${scrollPadBottomPx}px`,
    },
  };
}

/** Resolves versioned token maps (v1 or v1.1) and partial overrides with safe defaults for rollback/upgrade. */
export function resolveTokens(
  overrides?: Readonly<Record<string, string | undefined>>,
  version: keyof typeof TOKEN_VERSIONS = '1.1',
): A11yTokens {
  const base = TOKEN_VERSIONS[version] ?? DEFAULT_A11Y_TOKENS;
  const resolved: Record<string, string> = { ...DEFAULT_A11Y_TOKENS, ...base };
  if (overrides) {
    for (const key of Object.keys(DEFAULT_A11Y_TOKENS) as Array<keyof A11yTokens>) {
      const value = overrides[key];
      if (typeof value === 'string' && value.trim()) resolved[key] = value.trim();
    }
  }
  return resolved as unknown as A11yTokens;
}

/** Applies CSS custom properties via style.setProperty (CSP-safe without inline style attributes). */
export function applyA11yTokens(
  root: HTMLElement | null | undefined,
  overrides?: Readonly<Record<string, string | undefined>>,
): A11yTokens {
  const tokens = resolveTokens(overrides);
  if (root && root.style && typeof root.style.setProperty === 'function') {
    for (const [key, value] of Object.entries(tokens)) {
      root.style.setProperty(key, value);
    }
  }
  return tokens;
}
