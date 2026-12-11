export type A11yRuleId = 'V01' | 'V02' | 'V03' | 'V04' | 'V05' | 'V06' | 'V07' | 'V08';

export type A11yErrorCode =
  | 'I18N_A11Y_TABINDEX_POSITIVE'
  | 'I18N_A11Y_NON_INTERACTIVE_HANDLER'
  | 'I18N_A11Y_TARGET_SIZE'
  | 'I18N_A11Y_NO_DRAG_ALTERNATIVE'
  | 'I18N_A11Y_KEYBOARD_TRAP'
  | 'I18N_A11Y_FOCUS_OBSCURED'
  | 'I18N_A11Y_SINGLE_KEY_SHORTCUT';

export type MotionPreference = 'system' | 'reduced';

export interface KeyboardContract {
  readonly primitive: string;
  readonly keys: readonly string[];
  readonly behavior: string;
}

const P = 'I18N_A11Y_';
export const A11Y_RULE_CODES: Readonly<Record<A11yRuleId, A11yErrorCode>> = /* @__PURE__ */ Object.freeze({
  V01: `${P}TABINDEX_POSITIVE`,
  V02: `${P}NON_INTERACTIVE_HANDLER`,
  V03: `${P}TARGET_SIZE`,
  V04: `${P}NO_DRAG_ALTERNATIVE`,
  V05: `${P}KEYBOARD_TRAP`,
  V06: `${P}FOCUS_OBSCURED`,
  V07: `${P}SINGLE_KEY_SHORTCUT`,
  V08: `${P}TARGET_SIZE`,
} as Record<A11yRuleId, A11yErrorCode>);

export class A11yViolationError extends Error {
  readonly rule: A11yRuleId;
  readonly code: A11yErrorCode;
  readonly selector: string;
  constructor(rule: A11yRuleId, code: A11yErrorCode, message: string, selector = '') {
    super(`${code}: ${message}`);
    this.name = 'A11yViolationError';
    this.rule = rule;
    this.code = code;
    this.selector = selector;
  }
}
