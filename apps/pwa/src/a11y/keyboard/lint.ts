import { A11Y_RULE_CODES, type A11yErrorCode, type A11yRuleId } from './types.ts';

export interface LintViolation {
  readonly rule: A11yRuleId;
  readonly code: A11yErrorCode;
  readonly file: string;
  readonly component?: string;
  readonly line: number;
  readonly message: string;
}

export interface WaiverEntry {
  readonly rule: string;
  readonly target: {
    readonly component?: string;
    readonly glob?: string;
    readonly route?: string;
  };
  readonly reason: string;
  readonly owner: string;
  readonly created: string;
  readonly expires: string;
}

export interface WaiverEvaluation {
  readonly activeViolations: readonly LintViolation[];
  readonly waivedViolations: readonly LintViolation[];
  readonly warnings: readonly string[];
}

export interface CiViolationReport {
  readonly countsByRule: Readonly<Record<string, number>>;
  readonly countsByScreen: Readonly<Record<string, number>>;
  readonly durationMs: number;
  readonly findings: readonly LintViolation[];
}

const INTERACTIVE_TAGS = new Set([
  'a', 'button', 'input', 'select', 'textarea', 'summary', 'details', 'dialog',
]);

const INTERACTIVE_ROLES = new Set([
  'button', 'link', 'menuitem', 'menuitemcheckbox', 'menuitemradio', 'option',
  'radio', 'checkbox', 'switch', 'tab', 'treeitem', 'slider', 'spinbutton', 'textbox', 'combobox',
]);

function lineAt(source: string, index: number): number {
  let line = 1;
  for (let i = 0; i < index && i < source.length; i++) {
    if (source.charCodeAt(i) === 10) line++;
  }
  return line;
}

/** Static linter for V01, V02, V04, V05, V07 on HTML templates and TypeScript UI sources. */
export function lintTemplateSource(
  source: string,
  file = '<inline>',
  component?: string,
): LintViolation[] {
  const violations: LintViolation[] = [];

  // V01: tabindex > 0 in HTML attributes or DOM assignments
  const htmlTabindexRe = /\btabindex\s*=\s*["']?\s*([1-9]\d*)\s*["']?/gi;
  for (const m of source.matchAll(htmlTabindexRe)) {
    violations.push({
      rule: 'V01',
      code: A11Y_RULE_CODES.V01,
      file,
      component,
      line: lineAt(source, m.index ?? 0),
      message: `Positive tabindex="${m[1]}" disrupts natural keyboard tab order.`,
    });
  }
  const jsTabindexRe = /\.tabIndex\s*=\s*([1-9]\d*)|\.setAttribute\(\s*['"]tabindex['"]\s*,\s*['"]([1-9]\d*)['"]\s*\)/g;
  for (const m of source.matchAll(jsTabindexRe)) {
    violations.push({
      rule: 'V01',
      code: A11Y_RULE_CODES.V01,
      file,
      component,
      line: lineAt(source, m.index ?? 0),
      message: `Positive tabIndex=${m[1] ?? m[2]} disrupts natural keyboard tab order.`,
    });
  }

  // V02: click / pointer handlers on non-interactive HTML elements without role + key handler
  const tagWithClickRe = /<([a-z][a-z0-9-]*)\b([^>]*\bon(?:click|pointerdown|pointerup|mousedown)\s*=[^>]*)>/gi;
  for (const m of source.matchAll(tagWithClickRe)) {
    const tag = (m[1] ?? '').toLowerCase();
    const attrs = m[2] ?? '';
    if (INTERACTIVE_TAGS.has(tag)) continue;
    const roleMatch = /\brole\s*=\s*["']([a-z-]+)["']/i.exec(attrs);
    const hasRole = roleMatch ? INTERACTIVE_ROLES.has(roleMatch[1]!.toLowerCase()) : false;
    const hasKeyHandler = /\bonkey(?:down|up|press)\s*=/i.test(attrs);
    if (!hasRole || !hasKeyHandler) {
      violations.push({
        rule: 'V02',
        code: A11Y_RULE_CODES.V02,
        file,
        component,
        line: lineAt(source, m.index ?? 0),
        message: `Click/pointer handler on non-interactive <${tag}> requires an interactive role and keyboard handler.`,
      });
    }
  }

  // V02 in TypeScript DOM creation: createElement('div'|'span'|'p'|'li'|'article'|'section') followed by click without role + keydown
  const tsClickRe = /\bcreateElement\(\s*['"](div|span|p|li|article|section|td|tr)['"]\s*\)[\s\S]{0,240}?\.addEventListener\(\s*['"](?:click|pointerdown|pointerup)['"]/g;
  for (const m of source.matchAll(tsClickRe)) {
    const snippet = m[0];
    const hasRole = /\bsetAttribute\(\s*['"]role['"]/.test(snippet);
    const hasKey = /\.addEventListener\(\s*['"]key(?:down|up|press)['"]/.test(snippet);
    if (!hasRole || !hasKey) {
      violations.push({
        rule: 'V02',
        code: A11Y_RULE_CODES.V02,
        file,
        component,
        line: lineAt(source, m.index ?? 0),
        message: `Pointer/click listener on non-interactive <${m[1]}> requires an interactive role and keyboard listener.`,
      });
    }
  }

  // V04: drag/swipe interaction without a button or single-pointer alternative in the component/template
  const hasDrag = /(?<!\[)\bdraggable\s*=\s*["']true["']|addEventListener\(\s*['"]dragstart['"]|setAttribute\(\s*['"]draggable['"]\s*,\s*['"]true['"]/i.test(source);
  if (hasDrag) {
    const hasAlternative = /<button\b|createElement\(\s*['"]button['"]\)|Move earlier|Move later|createReorderList|createPanControl|createSlider/i.test(source);
    if (!hasAlternative) {
      const m = /(?<!\[)\bdraggable\s*=\s*["']true["']|addEventListener\(\s*['"]dragstart['"]|setAttribute\(\s*['"]draggable['"]/i.exec(source);
      violations.push({
        rule: 'V04',
        code: A11Y_RULE_CODES.V04,
        file,
        component,
        line: lineAt(source, m?.index ?? 0),
        message: 'Drag interaction must provide a button or single-pointer alternative (WCAG 2.5.7).',
      });
    }
  }

  // V05: keyboard trap (preventDefault on Tab or Escape outside modal dialog)
  const trapRe = /key\s*===\s*['"](?:Tab|Escape)['"][\s\S]{0,120}?preventDefault\(/g;
  const isModalDialog = /<dialog\b|aria-modal|openDialog/i.test(source);
  if (!isModalDialog) {
    for (const m of source.matchAll(trapRe)) {
      violations.push({
        rule: 'V05',
        code: A11Y_RULE_CODES.V05,
        file,
        component,
        line: lineAt(source, m.index ?? 0),
        message: 'Preventing Tab or Escape outside a modal dialog risks trapping keyboard focus.',
      });
    }
  }

  // V07: single-character shortcut registration without modifier or off switch
  const shortcutRe = /registerShortcut\(\s*\{([^}]*)\}/g;
  for (const m of source.matchAll(shortcutRe)) {
    const body = m[1] ?? '';
    const keyMatch = /\bkey\s*:\s*['"]([^'"]+)['"]/.exec(body);
    if (keyMatch && keyMatch[1]!.length === 1) {
      const hasModifier = /\b(?:ctrl|alt|meta)\s*:\s*true/.test(body);
      const hasOffSwitch = /\b(?:allowDisable|remappable)\s*:\s*true/.test(body);
      if (!hasModifier && !hasOffSwitch) {
        violations.push({
          rule: 'V07',
          code: A11Y_RULE_CODES.V07,
          file,
          component,
          line: lineAt(source, m.index ?? 0),
          message: `Single-character shortcut "${keyMatch[1]}" lacks modifier or off/remap control.`,
        });
      }
    }
  }

  return violations;
}

/** Static CSS linter for V03 (--target-min & fixed interactive sizes < 44px) and V06 (sticky bars without scroll-padding). */
export function lintCssSource(
  css: string,
  file = '<styles.css>',
  component?: string,
): LintViolation[] {
  const violations: LintViolation[] = [];

  if (!/--target-min\s*:\s*44px/.test(css)) {
    violations.push({
      rule: 'V03',
      code: A11Y_RULE_CODES.V03,
      file,
      component,
      line: 1,
      message: 'Stylesheet must define --target-min: 44px.',
    });
  }

  // Strip comments so prose inside comments never triggers selector checks
  const strippedCss = css.replace(/\/\*[\s\S]*?\*\//g, '');

  // Scan CSS rule blocks for interactive selectors with fixed height/width/min-block-size/min-inline-size < 44px
  const ruleBlockRe = /([^{}]+)\{([^{}]*)\}/g;
  for (const m of strippedCss.matchAll(ruleBlockRe)) {
    const selector = (m[1] ?? '').trim();
    const body = m[2] ?? '';
    // Skip media query wrappers or inline text links
    if (selector.startsWith('@') || /\.inline-link\b/.test(selector)) continue;
    const isInteractive = /(?:^|[\s,])(?:button|summary|a(?:\.skip|\.cdl-home|\.a11y-target)?|input|select|textarea|\.a11y-btn|\.a11y-target|\[role=["'](?:button|tab|menuitem|slider)["']\])(?=$|[\s,:{[.])/i.test(selector);
    if (!isInteractive) continue;
    // Allow checkbox/radio boxes when explicitly inside .check label (44px label)
    if (/\.check\s+input/.test(selector)) continue;

    const fixedSizeRe = /(?<![-a-z0-9])(?:min-height|min-block-size|height|block-size|min-width|min-inline-size|width|inline-size)\s*:\s*(\d+(?:\.\d+)?)px\b/gi;
    for (const sm of body.matchAll(fixedSizeRe)) {
      const px = Number(sm[1]);
      if (px > 0 && px < 44) {
        violations.push({
          rule: 'V03',
          code: A11Y_RULE_CODES.V03,
          file,
          component,
          line: lineAt(strippedCss, m.index ?? 0),
          message: `Interactive selector "${selector}" sets ${sm[0]} (< 44px) instead of var(--target-min).`,
        });
      }
    }
  }

  // V06: sticky or fixed bars must accompany scroll-padding-top/bottom
  if (/position\s*:\s*(?:sticky|fixed)\b/i.test(strippedCss) && !/scroll-padding-(?:top|bottom)\s*:/.test(strippedCss)) {
    violations.push({
      rule: 'V06',
      code: A11Y_RULE_CODES.V06,
      file,
      component,
      line: 1,
      message: 'Sticky or fixed layout elements require scroll-padding-top / scroll-padding-bottom (WCAG 2.4.11).',
    });
  }

  return violations;
}

/** Parses waiver entries from tests/a11y/waivers.yaml format without external dependencies. */
export function parseWaiversYaml(yamlText: string): WaiverEntry[] {
  const entries: WaiverEntry[] = [];
  const lines = yamlText.split(/\r?\n/);
  let current: Record<string, string> | null = null;
  let targetIndent = -1;

  const flush = () => {
    if (!current || !current['rule'] || !current['expires']) return;
    entries.push({
      rule: current['rule'],
      target: {
        ...(current['target.component'] ? { component: current['target.component'] } : {}),
        ...(current['target.glob'] ? { glob: current['target.glob'] } : {}),
        ...(current['target.route'] ? { route: current['target.route'] } : {}),
      },
      reason: current['reason'] ?? '',
      owner: current['owner'] ?? '',
      created: current['created'] ?? '',
      expires: current['expires'],
    });
  };

  for (const rawLine of lines) {
    const line = rawLine.replace(/#.*$/, '').trimEnd();
    if (!line.trim()) continue;
    const itemStart = /^\s*-\s*(.*)$/.exec(line);
    if (itemStart) {
      flush();
      current = {};
      targetIndent = -1;
      const rest = itemStart[1]!.trim();
      const kv = /^([a-zA-Z0-9_]+)\s*:\s*(.+)$/.exec(rest);
      if (kv) current[kv[1]!] = kv[2]!.replace(/^["']|["']$/g, '').trim();
      continue;
    }
    if (!current) continue;
    const targetLine = /^(\s+)target\s*:\s*$/.exec(line);
    if (targetLine) {
      targetIndent = targetLine[1]!.length;
      continue;
    }
    const indentedKv = /^(\s+)([a-zA-Z0-9_]+)\s*:\s*(.*)$/.exec(line);
    if (indentedKv) {
      const indent = indentedKv[1]!.length;
      const key = indentedKv[2]!;
      const val = indentedKv[3]!.replace(/^["']|["']$/g, '').trim();
      if (targetIndent >= 0 && indent > targetIndent) {
        current[`target.${key}`] = val;
      } else {
        targetIndent = -1;
        current[key] = val;
      }
    }
  }
  flush();
  return entries;
}

function globMatches(pattern: string, targetPath: string): boolean {
  const escaped = pattern
    .replace(/[.+^${}()|[\]\\]/g, '\\$&')
    .replace(/\*\*/g, '.*')
    .replace(/\*/g, '[^/]*');
  return new RegExp(`^${escaped}$`).test(targetPath);
}

/** Evaluates violations against waivers (PS-109-02.R03): expired or non-matching waivers fail with the original rule code. */
export function applyWaivers(
  violations: readonly LintViolation[],
  waivers: readonly WaiverEntry[],
  now: Date = new Date(),
): WaiverEvaluation {
  const activeViolations: LintViolation[] = [];
  const waivedViolations: LintViolation[] = [];
  const warnings: string[] = [];
  const nowMs = now.getTime();
  const fourteenDaysMs = 14 * 86_400_000;

  for (const v of violations) {
    const matching = waivers.find((w) => {
      if (w.rule !== v.rule && w.rule !== v.code) return false;
      if (w.target.component && v.component === w.target.component) return true;
      if (w.target.glob && globMatches(w.target.glob, v.file)) return true;
      return false;
    });
    if (!matching) {
      activeViolations.push(v);
      continue;
    }
    const expiresMs = Date.parse(matching.expires);
    if (!Number.isFinite(expiresMs) || expiresMs < nowMs) {
      warnings.push(`Expired waiver for ${v.code} on ${v.component ?? v.file} (expired ${matching.expires})`);
      activeViolations.push(v);
      continue;
    }
    if (expiresMs - nowMs <= fourteenDaysMs) {
      warnings.push(`Waiver for ${v.code} on ${v.component ?? v.file} expires within 14 days (${matching.expires})`);
    }
    waivedViolations.push(v);
  }

  return { activeViolations, waivedViolations, warnings };
}

export function formatCiViolationReport(
  findings: readonly LintViolation[],
  screenName = 'pwa',
  durationMs = 0,
): CiViolationReport {
  const countsByRule: Record<string, number> = {};
  const countsByScreen: Record<string, number> = { [screenName]: findings.length };
  for (const f of findings) {
    countsByRule[f.rule] = (countsByRule[f.rule] ?? 0) + 1;
  }
  return { countsByRule, countsByScreen, durationMs, findings };
}
