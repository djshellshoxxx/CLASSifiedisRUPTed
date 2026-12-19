export interface A11yTokens {
  readonly '--target-min': string; readonly '--focus-ring-width': string; readonly '--focus-outline-width': string;
  readonly '--focus-ring-offset': string; readonly '--scroll-pad-top': string; readonly '--scroll-pad-bottom': string; readonly '--target-inline-spacing': string;
}

export const A11Y_TOKENS_VERSION = '1.1.0';
export const A11Y_TOKENS_V1: Readonly<Omit<A11yTokens, '--focus-outline-width'>> = {
  '--target-min': '44px', '--focus-ring-width': '2px', '--focus-ring-offset': '2px',
  '--scroll-pad-top': '0px', '--scroll-pad-bottom': '0px', '--target-inline-spacing': '8px',
};
export const DEFAULT_A11Y_TOKENS: Readonly<A11yTokens> = {
  '--target-min': '44px', '--focus-ring-width': '2px', '--focus-outline-width': '2px',
  '--focus-ring-offset': '2px', '--scroll-pad-top': '0px', '--scroll-pad-bottom': '0px', '--target-inline-spacing': '8px',
};
export const TOKEN_VERSIONS = { '1.0': A11Y_TOKENS_V1, '1.1': DEFAULT_A11Y_TOKENS } as const;

export interface StickyBarInsets { readonly topBarHeight?: number; readonly bottomBarHeight?: number; readonly keyboardInset?: number; readonly extraMargin?: number }
export interface ComputedScrollPadding { readonly scrollPadTopPx: number; readonly scrollPadBottomPx: number; readonly tokens: { readonly '--scroll-pad-top': string; readonly '--scroll-pad-bottom': string } }

const pos = (v: number | undefined) => (typeof v === 'number' && Number.isFinite(v) && v > 0 ? Math.round(v) : 0);

export function computeScrollPadding(insets: StickyBarInsets = {}): ComputedScrollPadding {
  const m = pos(insets.extraMargin ?? 8), t = pos(insets.topBarHeight), b = pos(insets.bottomBarHeight) + pos(insets.keyboardInset);
  const scrollPadTopPx = t > 0 ? t + m : 0, scrollPadBottomPx = b > 0 ? b + m : 0;
  return { scrollPadTopPx, scrollPadBottomPx, tokens: { '--scroll-pad-top': `${scrollPadTopPx}px`, '--scroll-pad-bottom': `${scrollPadBottomPx}px` } };
}

export function resolveTokens(overrides?: Readonly<Record<string, string | undefined>>, version: keyof typeof TOKEN_VERSIONS = '1.1'): A11yTokens {
  const out: Record<string, string> = { ...DEFAULT_A11Y_TOKENS, ...(TOKEN_VERSIONS[version] ?? DEFAULT_A11Y_TOKENS) };
  if (overrides) for (const k of Object.keys(DEFAULT_A11Y_TOKENS)) if (overrides[k]?.trim()) out[k] = overrides[k]!.trim();
  return out as unknown as A11yTokens;
}

export function applyA11yTokens(root: HTMLElement | null | undefined, overrides?: Readonly<Record<string, string | undefined>>): A11yTokens {
  const out: Record<string, string> = {};
  for (const [k, d] of Object.entries(DEFAULT_A11Y_TOKENS)) {
    const v = overrides?.[k]?.trim() || d;
    out[k] = v;
    root?.style?.setProperty?.(k, v);
  }
  return out as unknown as A11yTokens;
}
