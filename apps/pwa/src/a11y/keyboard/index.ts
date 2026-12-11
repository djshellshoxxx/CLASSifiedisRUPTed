export {
  A11Y_RULE_CODES,
  A11yViolationError,
  type A11yErrorCode,
  type A11yRuleId,
  type KeyboardContract,
  type MotionPreference,
} from './types.ts';
export {
  A11Y_TOKENS_V1,
  A11Y_TOKENS_VERSION,
  DEFAULT_A11Y_TOKENS,
  TOKEN_VERSIONS,
  applyA11yTokens,
  computeScrollPadding,
  resolveTokens,
  type A11yTokens,
  type ComputedScrollPadding,
  type StickyBarInsets,
} from './tokens.ts';
export {
  getMotionPreference,
  normalizeMotionPreference,
  prefersReducedMotion,
  setMotionPreference,
} from './motion.ts';
export {
  SKIP_LINK_CONTRACT,
  SkipLink,
  bindSkipLink,
  createSkipLink,
  focusMainLandmark,
  type SkipLinkOptions,
} from './skip-link.ts';
export {
  ROUTE_FOCUS_CONTRACT,
  createRouteFocus,
  useRouteFocus,
  type RouteFocusFallbackInfo,
  type RouteFocusOptions,
  type RouteFocusResult,
  type RouteNavigationInput,
} from './route-focus.ts';
export {
  DIALOG_CONTRACT,
  closeTopDialog,
  getOpenDialogCount,
  openDialog,
  resetDialogStack,
  type DialogOptions,
  type DialogResult,
} from './dialog.ts';
export {
  ROVING_LIST_CONTRACT,
  createRovingList,
  type RovingListOptions,
} from './roving.ts';
export {
  PAN_CONTROL_CONTRACT,
  REORDER_LIST_CONTRACT,
  SLIDER_CONTRACT,
  createPanControl,
  createReorderList,
  createSlider,
  type PanControlOptions,
  type PanLocationItem,
  type ReorderListOptions,
  type SliderOptions,
} from './pointer-alternatives.ts';
export {
  SHORTCUT_CONTRACT,
  createShortcutRegistry,
  type ShortcutBinding,
  type ShortcutDefinition,
} from './shortcuts.ts';
export {
  checkElementFocusObscured,
  ensureFocusNotObscured,
  isInlineRunningTextLink,
  measureHitTarget,
  observeVisualViewport,
  type HitTargetResult,
  type ObscuredCheckResult,
  type RectLike,
} from './viewport.ts';
export {
  renderSafeText,
  stripUnsafeFocusAttributes,
} from './sanitization.ts';
