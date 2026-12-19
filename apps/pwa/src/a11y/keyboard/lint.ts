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
  readonly invalidWaivers: readonly string[];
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

const NON_INTERACTIVE_DOM_TAGS = new Set([
  'div', 'span', 'p', 'li', 'ul', 'ol', 'article', 'section', 'header', 'footer',
  'nav', 'main', 'aside', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'img', 'svg',
  'td', 'tr', 'th', 'table', 'figure', 'figcaption',
]);

const INTERACTIVE_ROLES = new Set([
  'button', 'link', 'menuitem', 'menuitemcheckbox', 'menuitemradio', 'option',
  'radio', 'checkbox', 'switch', 'tab', 'treeitem', 'slider', 'spinbutton', 'textbox', 'combobox',
]);

const TARGET_PRIMITIVES = [
  'button', '.a11y-btn', '.a11y-target', 'select', 'textarea', 'summary',
  '.skip', '.cdl-home', '[role="tab"]', '[role="menuitem"]', '[role="option"]',
] as const;

const NINETY_DAYS_MS = 90 * 86_400_000;
const FOURTEEN_DAYS_MS = 14 * 86_400_000;

function lineAt(source: string, index: number): number {
  let line = 1;
  for (let i = 0; i < index && i < source.length; i++) {
    if (source.charCodeAt(i) === 10) line++;
  }
  return line;
}

/** Extracts top-level (depth-1) content of a `{ ... }` object literal starting at `openBraceIndex`. */
function extractTopLevelObjectText(source: string, openBraceIndex: number): { topLevel: string; endIndex: number } | null {
  if (source[openBraceIndex] !== '{') return null;
  let depth = 0;
  let out = '';
  let i = openBraceIndex;
  while (i < source.length) {
    const ch = source[i]!;
    const next = source[i + 1];
    // Skip line comments
    if (ch === '/' && next === '/') {
      const nl = source.indexOf('\n', i + 2);
      i = nl === -1 ? source.length : nl + 1;
      continue;
    }
    // Skip block comments
    if (ch === '/' && next === '*') {
      const end = source.indexOf('*/', i + 2);
      i = end === -1 ? source.length : end + 2;
      continue;
    }
    // Skip string / template literals (preserve depth-1 string values for regex checks)
    if (ch === "'" || ch === '"' || ch === '`') {
      const quote = ch;
      let j = i + 1;
      while (j < source.length) {
        if (source[j] === '\\') { j += 2; continue; }
        if (source[j] === quote) { j++; break; }
        j++;
      }
      if (depth === 1) out += source.slice(i, j);
      i = j;
      continue;
    }
    if (ch === '{') {
      depth++;
      if (depth === 2) out += '{';
    } else if (ch === '}') {
      if (depth === 2) out += '}';
      depth--;
      if (depth === 0) return { topLevel: out, endIndex: i };
    } else if (depth === 1) {
      out += ch;
    }
    i++;
  }
  return null;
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

  // V02 in TypeScript/JS DOM creation: track createElement/createElementNS variable bindings across full scope
  const directChainRe = /\bcreateElement(?:NS)?\(\s*(?:[^,)]+,\s*)?['"]([a-z0-9-]+)['"]\s*\)\s*\.\s*addEventListener\(\s*['"](?:click|pointerdown|pointerup|mousedown)['"]/gi;
  for (const m of source.matchAll(directChainRe)) {
    const tag = (m[1] ?? '').toLowerCase();
    if (!NON_INTERACTIVE_DOM_TAGS.has(tag)) continue;
    violations.push({
      rule: 'V02',
      code: A11Y_RULE_CODES.V02,
      file,
      component,
      line: lineAt(source, m.index ?? 0),
      message: `Pointer/click listener on non-interactive <${tag}> requires an interactive role and keyboard listener.`,
    });
  }

  const varBindings = new Map<string, { tag: string; declIndex: number }>();
  const varDeclRe = /\b(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*=\s*[^;\n]*?\bcreateElement(?:NS)?\(\s*(?:[^,)]+,\s*)?['"]([a-z0-9-]+)['"]\s*\)/gi;
  for (const m of source.matchAll(varDeclRe)) {
    const varName = m[1]!;
    const tag = m[2]!.toLowerCase();
    if (NON_INTERACTIVE_DOM_TAGS.has(tag)) {
      varBindings.set(varName, { tag, declIndex: m.index ?? 0 });
    }
  }

  for (const [varName, info] of varBindings) {
    const esc = varName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const tail = source.slice(info.declIndex);
    const clickRe = new RegExp(`\\b${esc}\\.(?:addEventListener\\(\\s*['"](?:click|pointerdown|pointerup|mousedown)['"]|on(?:click|pointerdown|pointerup|mousedown)\\s*=)`);
    const cm = clickRe.exec(tail);
    if (!cm) continue;
    const roleRe = new RegExp(`\\b${esc}\\.(?:setAttribute\\(\\s*['"]role['"]\\s*,\\s*['"]([a-z-]+)['"]|role\\s*=\\s*['"]([a-z-]+)['"])`, 'i');
    const rm = roleRe.exec(tail);
    const roleVal = (rm?.[1] ?? rm?.[2] ?? '').toLowerCase();
    const hasInteractiveRole = roleVal !== '' && INTERACTIVE_ROLES.has(roleVal);
    const keyRe = new RegExp(`\\b${esc}\\.(?:addEventListener\\(\\s*['"]key(?:down|up|press)['"]|onkey(?:down|up|press)\\s*=)`);
    if (!hasInteractiveRole || !keyRe.test(tail)) {
      violations.push({
        rule: 'V02',
        code: A11Y_RULE_CODES.V02,
        file,
        component,
        line: lineAt(source, info.declIndex + cm.index),
        message: `Pointer/click listener on non-interactive <${info.tag}> (${varName}) requires an interactive role and keyboard listener.`,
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

  // V05: keyboard trap (preventDefault on Tab or Escape scoped to its enclosing listener/dialog block)
  const trapRe = /key\s*===\s*['"](?:Tab|Escape)['"][\s\S]{0,120}?(?:preventDefault\(|pd\()/g;
  for (const m of source.matchAll(trapRe)) {
    const idx = m.index ?? 0;
    let balance = 0;
    let openBrace = -1;
    for (let p = idx - 1; p >= 0 && idx - p <= 600; p--) {
      const ch = source[p];
      if (ch === '}') balance++;
      else if (ch === '{') {
        if (balance === 0) { openBrace = p; break; }
        balance--;
      }
    }
    const headerStart = openBrace >= 0
      ? Math.max(0, source.lastIndexOf('\n', Math.max(0, openBrace - 1)) + 1, source.lastIndexOf(';', openBrace) + 1)
      : Math.max(0, idx - 200);
    const blockEnd = Math.min(source.length, idx + m[0].length + 80);
    const localContext = source.slice(headerStart, blockEnd);
    const hasScopedDialogTrap = /<dialog\b|aria-modal|showModal|dialogStack|\bopenDialog\(|on\(\s*dialog\s*,|dialog\.addEventListener|stack\.at\(-1\)/i.test(localContext);
    if (!hasScopedDialogTrap) {
      violations.push({
        rule: 'V05',
        code: A11Y_RULE_CODES.V05,
        file,
        component,
        line: lineAt(source, idx),
        message: 'Preventing Tab or Escape outside a modal dialog risks trapping keyboard focus.',
      });
    }
  }

  // V07: single-character shortcut registration (both registerShortcut(...) and .register(...)) with balanced-brace extraction
  const shortcutCallRe = /(?:\bregisterShortcut|\.[ \t]*register)\s*\(\s*\{/g;
  for (const m of source.matchAll(shortcutCallRe)) {
    const braceIndex = (m.index ?? 0) + m[0].length - 1;
    const extracted = extractTopLevelObjectText(source, braceIndex);
    if (!extracted) continue;
    const top = extracted.topLevel;
    const keyMatch = /\bkey\s*:\s*['"]([^'"]+)['"]/.exec(top);
    if (keyMatch && keyMatch[1]!.length === 1 && !/\s/.test(keyMatch[1]!)) {
      const hasModifier = /\b(?:ctrl|alt|meta)\s*:\s*true/.test(top);
      const hasOffSwitch = /\b(?:allowDisable|remappable)\s*:\s*true/.test(top);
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

function isTargetMinSizeValue(raw: string): boolean {
  const val = raw.trim().toLowerCase();
  if (/var\(\s*--target-min\b/.test(val)) return true;
  const px = /^(\d+(?:\.\d+)?)px$/.exec(val);
  if (px) return Number(px[1]) >= 44;
  const rem = /^(\d+(?:\.\d+)?)rem$/.exec(val);
  if (rem) return Number(rem[1]) >= 2.75;
  return false;
}

function selectorMatchesPrimitive(part: string, primitive: string): boolean {
  const trimmed = part.trim();
  // Skip state pseudo-classes, pseudo-elements, or descendant image/svg rules
  if (/:(?:hover|focus|focus-visible|focus-within|active|disabled|visited)\b|::|\baria-busy\b/.test(trimmed)) return false;
  if (/\s+(?:img|svg|span)\b/.test(trimmed)) return false;
  if (primitive.startsWith('.') || primitive.startsWith('[')) {
    const esc = primitive.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    return new RegExp(`(?:^|[\\s,])${esc}(?=$|[\\s,:{\\[.])`).test(trimmed);
  }
  return new RegExp(`(?:^|[\\s,])${primitive}(?=$|[\\s,:{\\[.])`, 'i').test(trimmed);
}

/** Static CSS linter for V03 (--target-min, interactive primitive min-inline/block-size, fixed sizes < 44px) and V06. */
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

  const strippedCss = css.replace(/\/\*[\s\S]*?\*\//g, '');
  const primitiveCoverage = new Map<string, { seen: boolean; line: number; hasInline: boolean; hasBlock: boolean; hasFixedSizeError: boolean }>();

  const ruleBlockRe = /([^{}]+)\{([^{}]*)\}/g;
  for (const m of strippedCss.matchAll(ruleBlockRe)) {
    const selector = (m[1] ?? '').trim();
    const body = m[2] ?? '';
    const blockLine = lineAt(strippedCss, m.index ?? 0);
    if (selector.startsWith('@') || /\.inline-link\b/.test(selector)) continue;
    const isInteractive = /(?:^|[\s,])(?:button|summary|a(?:\.skip|\.cdl-home|\.a11y-target)?|input|select|textarea|\.a11y-btn|\.a11y-target|\[role=["'](?:button|tab|menuitem|option|slider)["']\])(?=$|[\s,:{[.])/i.test(selector);
    if (!isInteractive) continue;
    if (/\.check\s+input|input\[type=["'](?:checkbox|radio)["']\]/.test(selector)) continue;

    let blockFixedSizeError = false;
    const fixedSizeRe = /(?<![-a-z0-9])(?:min-height|min-block-size|height|block-size|min-width|min-inline-size|width|inline-size)\s*:\s*(\d+(?:\.\d+)?)(px|rem)\b/gi;
    for (const sm of body.matchAll(fixedSizeRe)) {
      const n = Number(sm[1]);
      const unit = sm[2]!.toLowerCase();
      const tooSmall = unit === 'px' ? (n > 0 && n < 44) : (n > 0 && n < 2.75);
      if (tooSmall) {
        blockFixedSizeError = true;
        violations.push({
          rule: 'V03',
          code: A11Y_RULE_CODES.V03,
          file,
          component,
          line: blockLine,
          message: `Interactive selector "${selector}" sets ${sm[0]} (< 44px / 2.75rem) instead of var(--target-min).`,
        });
      }
    }

    const inlineMinMatch = /(?<![-a-z0-9])min-(?:inline-size|width)\s*:\s*([^;]+)/i.exec(body);
    const blockMinMatch = /(?<![-a-z0-9])min-(?:block-size|height)\s*:\s*([^;]+)/i.exec(body);
    const setsInline = !!(inlineMinMatch && isTargetMinSizeValue(inlineMinMatch[1]!));
    const setsBlock = !!(blockMinMatch && isTargetMinSizeValue(blockMinMatch[1]!));

    for (const part of selector.split(',')) {
      for (const prim of TARGET_PRIMITIVES) {
        if (!selectorMatchesPrimitive(part, prim)) continue;
        const cur = primitiveCoverage.get(prim) ?? { seen: true, line: blockLine, hasInline: false, hasBlock: false, hasFixedSizeError: false };
        if (setsInline) cur.hasInline = true;
        if (setsBlock) cur.hasBlock = true;
        if (blockFixedSizeError) cur.hasFixedSizeError = true;
        primitiveCoverage.set(prim, cur);
      }
    }
  }

  for (const [prim, cov] of primitiveCoverage) {
    if (cov.seen && !cov.hasFixedSizeError && (!cov.hasInline || !cov.hasBlock)) {
      violations.push({
        rule: 'V03',
        code: A11Y_RULE_CODES.V03,
        file,
        component,
        line: cov.line,
        message: `Interactive primitive "${prim}" must set min-inline-size and min-block-size using var(--target-min) (or >= 44px).`,
      });
    }
  }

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

/** Validates a waiver entry against F14.S01.M03 V04 schema (single target, reason, owner, created, expires <= created + 90d). */
export function validateWaiver(w: WaiverEntry): string[] {
  const errors: string[] = [];
  if (!w.rule?.trim()) errors.push('Waiver missing required "rule".');
  const targetKeys = [w.target.component, w.target.glob, w.target.route].filter((v) => typeof v === 'string' && v.trim() !== '');
  if (targetKeys.length !== 1) {
    errors.push(`Waiver for ${w.rule || '<unknown>'} must specify exactly one target key (component, glob, or route); found ${targetKeys.length}.`);
  }
  if (!w.reason?.trim()) errors.push(`Waiver for ${w.rule || '<unknown>'} missing required "reason".`);
  if (!w.owner?.trim()) errors.push(`Waiver for ${w.rule || '<unknown>'} missing required "owner".`);
  const createdMs = Date.parse(w.created);
  const expiresMs = Date.parse(w.expires);
  if (!w.created?.trim() || !Number.isFinite(createdMs)) errors.push(`Waiver for ${w.rule || '<unknown>'} has invalid or missing "created" date.`);
  if (!w.expires?.trim() || !Number.isFinite(expiresMs)) errors.push(`Waiver for ${w.rule || '<unknown>'} has invalid or missing "expires" date.`);
  if (Number.isFinite(createdMs) && Number.isFinite(expiresMs)) {
    if (expiresMs < createdMs) errors.push(`Waiver for ${w.rule} expires (${w.expires}) before created (${w.created}).`);
    else if (expiresMs - createdMs > NINETY_DAYS_MS) {
      errors.push(`Waiver for ${w.rule} exceeds 90-day maximum duration (${w.created} -> ${w.expires}).`);
    }
  }
  return errors;
}

/** Parses waiver entries from tests/a11y/waivers.yaml format without external dependencies. */
export function parseWaiversYaml(yamlText: string): WaiverEntry[] {
  const entries: WaiverEntry[] = [];
  const lines = yamlText.split(/\r?\n/);
  let current: Record<string, string> | null = null;
  let targetIndent = -1;

  const flush = () => {
    if (!current || Object.keys(current).length === 0) return;
    entries.push({
      rule: current['rule'] ?? '',
      target: {
        ...(current['target.component'] ? { component: current['target.component'] } : {}),
        ...(current['target.glob'] ? { glob: current['target.glob'] } : {}),
        ...(current['target.route'] ? { route: current['target.route'] } : {}),
      },
      reason: current['reason'] ?? '',
      owner: current['owner'] ?? '',
      created: current['created'] ?? '',
      expires: current['expires'] ?? '',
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

/** Evaluates violations against waivers (PS-109-02.R03 & F14.S01.M03 V04): invalid, expired, or non-matching waivers fail. */
export function applyWaivers(
  violations: readonly LintViolation[],
  waivers: readonly WaiverEntry[],
  now: Date = new Date(),
): WaiverEvaluation {
  const activeViolations: LintViolation[] = [];
  const waivedViolations: LintViolation[] = [];
  const warnings: string[] = [];
  const invalidWaivers: string[] = [];
  const nowMs = now.getTime();
  const validWaivers: WaiverEntry[] = [];

  for (const w of waivers) {
    const schemaErrors = validateWaiver(w);
    if (schemaErrors.length > 0) {
      invalidWaivers.push(...schemaErrors);
      warnings.push(...schemaErrors);
    } else {
      validWaivers.push(w);
    }
  }

  for (const v of violations) {
    const matching = validWaivers.find((w) => {
      if (w.rule !== v.rule && w.rule !== v.code) return false;
      if (w.target.component && v.component === w.target.component) return true;
      if (w.target.glob && globMatches(w.target.glob, v.file)) return true;
      if (w.target.route && v.file.includes(w.target.route)) return true;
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
    if (expiresMs - nowMs <= FOURTEEN_DAYS_MS) {
      warnings.push(`Waiver for ${v.code} on ${v.component ?? v.file} expires within 14 days (${matching.expires})`);
    }
    waivedViolations.push(v);
  }

  return { activeViolations, waivedViolations, warnings, invalidWaivers };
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
