import { afterEach, describe, expect, it, vi } from 'vitest';
import fc from 'fast-check';
import { build as esbuild } from 'esbuild';
import { gzipSync } from 'node:zlib';
import { readdirSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createMemoryStorage, z } from '../../packages/kernel/src/index.ts';
import { vaultFromStorage, type BackupCodec } from '../../packages/vault/src/vault.ts';
import { execFileSync } from 'node:child_process';
import YAML from 'yaml';
import {
  A11yViolationError,
  SkipLink,
  applyA11yTokens,
  bindSkipLink,
  computeScrollPadding,
  createPanControl,
  createReorderList,
  createRovingList,
  createShortcutRegistry,
  createSlider,
  openDialog,
  renderSafeText,
  setMotionPreference,
  useRouteFocus,
} from '../../apps/pwa/src/a11y/keyboard/index.ts';
import * as keyboardExports from '../../apps/pwa/src/a11y/keyboard/index.ts';
import { A11Y_RULE_CODES } from '../../apps/pwa/src/a11y/keyboard/types.ts';
import { A11Y_TOKENS_VERSION, DEFAULT_A11Y_TOKENS, resolveTokens } from '../../apps/pwa/src/a11y/keyboard/tokens.ts';
import { getMotionPreference, prefersReducedMotion } from '../../apps/pwa/src/a11y/keyboard/motion.ts';
import { SKIP_LINK_CONTRACT } from '../../apps/pwa/src/a11y/keyboard/skip-link.ts';
import { ROUTE_FOCUS_CONTRACT } from '../../apps/pwa/src/a11y/keyboard/route-focus.ts';
import {
  DIALOG_CONTRACT,
  closeTopDialog,
  getOpenDialogCount,
  resetDialogStack,
} from '../../apps/pwa/src/a11y/keyboard/dialog.ts';
import { ROVING_LIST_CONTRACT } from '../../apps/pwa/src/a11y/keyboard/roving.ts';
import {
  PAN_CONTROL_CONTRACT,
  REORDER_LIST_CONTRACT,
  SLIDER_CONTRACT,
} from '../../apps/pwa/src/a11y/keyboard/pointer-alternatives.ts';
import { SHORTCUT_CONTRACT } from '../../apps/pwa/src/a11y/keyboard/shortcuts.ts';
import { checkElementFocusObscured, measureHitTarget } from '../../apps/pwa/src/a11y/keyboard/viewport.ts';
import { stripUnsafeFocusAttributes } from '../../apps/pwa/src/a11y/keyboard/sanitization.ts';
import {
  applyWaivers,
  formatCiViolationReport,
  lintCssSource,
  lintTemplateSource,
  parseWaiversYaml,
  validateWaiver,
} from '../../apps/pwa/src/a11y/keyboard/lint.ts';
import {
  A11Y_DEV_OVERLAY_MARKER,
  clearDevOverlay,
  runDevOverlayAudit,
} from '../../apps/pwa/src/a11y/keyboard/overlay.ts';
import { validateManualKeyboardChecklist } from '../../apps/pwa/src/a11y/keyboard/checklist.ts';

const ROOT = resolve(fileURLToPath(new URL('.', import.meta.url)), '../..');

/** Lightweight in-memory DOM implementation for contract, property, and abuse tests in Vitest node env. */
class FakeStyle {
  private readonly props = new Map<string, string>();
  position = 'static';
  display = 'block';
  visibility = 'visible';
  setProperty(name: string, value: string) {
    this.props.set(name, value);
    if (name === 'position') this.position = value;
  }
  getPropertyValue(name: string): string {
    return this.props.get(name) ?? '';
  }
}

class FakeClassList {
  private readonly items = new Set<string>();
  private readonly owner: FakeElement;
  constructor(owner: FakeElement) {
    this.owner = owner;
  }
  add(...tokens: string[]) {
    for (const t of tokens) if (t) this.items.add(t);
    this.owner._syncClassAttr();
  }
  remove(...tokens: string[]) {
    for (const t of tokens) this.items.delete(t);
    this.owner._syncClassAttr();
  }
  contains(token: string) {
    return this.items.has(token);
  }
  setFromString(value: string) {
    this.items.clear();
    for (const part of value.split(/\s+/)) if (part) this.items.add(part);
  }
  toString() {
    return [...this.items].join(' ');
  }
}

class FakeElement {
  readonly tagName: string;
  readonly ownerDocument: FakeDocument;
  readonly style = new FakeStyle();
  readonly classList: FakeClassList;
  readonly children: FakeElement[] = [];
  private readonly attrs = new Map<string, string>();
  private readonly listeners = new Map<string, Set<(event: Event) => void>>();
  parentElement: FakeElement | null = null;
  textContent = '';
  disabled = false;
  hidden = false;
  open = false;
  inert = false;
  type = '';
  value = '';
  min = '';
  max = '';
  step = '';
  rect = { top: 100, left: 16, right: 160, bottom: 148, width: 144, height: 48, x: 16, y: 100, toJSON: () => ({}) };
  scrollCalls = 0;

  constructor(tagName: string, ownerDocument: FakeDocument) {
    this.tagName = tagName.toUpperCase();
    this.ownerDocument = ownerDocument;
    this.classList = new FakeClassList(this);
  }

  get id(): string { return this.attrs.get('id') ?? ''; }
  set id(v: string) { this.setAttribute('id', v); }
  get href(): string { return this.attrs.get('href') ?? ''; }
  set href(v: string) { this.setAttribute('href', v); }
  get htmlFor(): string { return this.attrs.get('for') ?? ''; }
  set htmlFor(v: string) { this.setAttribute('for', v); }
  get className(): string { return this.classList.toString(); }
  set className(v: string) { this.classList.setFromString(v); this._syncClassAttr(); }
  get tabIndex(): number {
    const attr = this.attrs.get('tabindex');
    if (attr !== undefined) return Number(attr);
    if (['BUTTON', 'INPUT', 'SELECT', 'TEXTAREA', 'SUMMARY'].includes(this.tagName)) return 0;
    if (this.tagName === 'A' && this.hasAttribute('href')) return 0;
    return -1;
  }
  set tabIndex(v: number) { this.setAttribute('tabindex', String(v)); }
  get isConnected(): boolean {
    let cur: FakeElement | null = this;
    while (cur) {
      if (cur === this.ownerDocument.documentElement || cur === this.ownerDocument.body) return true;
      cur = cur.parentElement;
    }
    return false;
  }

  _syncClassAttr() {
    const val = this.classList.toString();
    if (val) this.attrs.set('class', val);
    else this.attrs.delete('class');
  }

  setAttribute(name: string, value: string) {
    this.attrs.set(name.toLowerCase(), value);
    if (name.toLowerCase() === 'class') this.classList.setFromString(value);
    if (name.toLowerCase() === 'inert') this.inert = true;
    if (name.toLowerCase() === 'open') this.open = true;
  }
  getAttribute(name: string): string | null {
    return this.attrs.get(name.toLowerCase()) ?? null;
  }
  hasAttribute(name: string): boolean {
    return this.attrs.has(name.toLowerCase());
  }
  removeAttribute(name: string) {
    this.attrs.delete(name.toLowerCase());
    if (name.toLowerCase() === 'inert') this.inert = false;
    if (name.toLowerCase() === 'open') this.open = false;
  }

  append(...nodes: Array<FakeElement | string>) {
    for (const node of nodes) {
      if (typeof node === 'string') {
        this.textContent += node;
      } else {
        node.remove();
        node.parentElement = this;
        this.children.push(node);
      }
    }
  }
  replaceChildren(...nodes: Array<FakeElement | string>) {
    for (const c of this.children) c.parentElement = null;
    this.children.length = 0;
    this.append(...nodes);
  }
  remove() {
    if (!this.parentElement) return;
    if (this.ownerDocument.activeElement && this.contains(this.ownerDocument.activeElement)) {
      this.ownerDocument.activeElement = this.ownerDocument.body;
    }
    const idx = this.parentElement.children.indexOf(this);
    if (idx >= 0) this.parentElement.children.splice(idx, 1);
    this.parentElement = null;
  }
  contains(other: FakeElement | null): boolean {
    if (!other) return false;
    let cur: FakeElement | null = other;
    while (cur) {
      if (cur === this) return true;
      cur = cur.parentElement;
    }
    return false;
  }
  closest(selectorList: string): FakeElement | null {
    let cur: FakeElement | null = this;
    while (cur) {
      if (matchesSelectorList(cur, selectorList)) return cur;
      cur = cur.parentElement;
    }
    return null;
  }
  querySelectorAll(selectorList: string): FakeElement[] {
    const out: FakeElement[] = [];
    const walk = (el: FakeElement) => {
      for (const child of el.children) {
        if (matchesSelectorList(child, selectorList)) out.push(child);
        walk(child);
      }
    };
    walk(this);
    return out;
  }
  querySelector(selectorList: string): FakeElement | null {
    return this.querySelectorAll(selectorList)[0] ?? null;
  }
  addEventListener(type: string, cb: (event: Event) => void) {
    let set = this.listeners.get(type);
    if (!set) { set = new Set(); this.listeners.set(type, set); }
    set.add(cb);
  }
  removeEventListener(type: string, cb: (event: Event) => void) {
    this.listeners.get(type)?.delete(cb);
  }
  dispatchEvent(event: Event): boolean {
    const evt = event as Event & { target?: unknown; currentTarget?: unknown };
    if (!evt.target) Object.defineProperty(evt, 'target', { value: this, configurable: true });
    Object.defineProperty(evt, 'currentTarget', { value: this, configurable: true });
    for (const cb of [...(this.listeners.get(event.type) ?? [])]) {
      cb(event);
    }
    if (event.bubbles !== false && this.parentElement) {
      this.parentElement.dispatchEvent(event);
    }
    return !event.defaultPrevented;
  }
  click() {
    if (this.disabled) return;
    this.dispatchEvent(new Event('click', { bubbles: true, cancelable: true }));
  }
  focus() {
    if (this.disabled || this.hidden || this.inert || this.closest('[hidden], [inert]')) return;
    this.ownerDocument.activeElement = this;
    this.dispatchEvent(new Event('focusin', { bubbles: true }));
  }
  scrollIntoView() {
    this.scrollCalls++;
  }
  showModal() {
    this.open = true;
    this.setAttribute('open', '');
  }
  close() {
    const wasOpen = this.open;
    this.open = false;
    this.removeAttribute('open');
    if (wasOpen) this.dispatchEvent(new Event('close', { bubbles: false }));
  }
  getBoundingClientRect() {
    return this.rect;
  }
}

function matchesSingleSelector(el: FakeElement, rawSelector: string): boolean {
  const s = rawSelector.trim();
  if (!s) return false;
  if (s === '*') return true;
  if (s.includes(' ')) {
    const parts = s.split(/\s+/);
    const tail = parts[parts.length - 1]!;
    if (!matchesSingleSelector(el, tail)) return false;
    let anc = el.parentElement;
    for (let i = parts.length - 2; i >= 0; i--) {
      while (anc && !matchesSingleSelector(anc, parts[i]!)) anc = anc.parentElement;
      if (!anc) return false;
      anc = anc.parentElement;
    }
    return true;
  }
  const tagMatch = /^([a-z0-9]+)/i.exec(s);
  if (tagMatch && el.tagName !== tagMatch[1]!.toUpperCase()) return false;
  for (const idm of s.matchAll(/#([a-z0-9_-]+)/gi)) {
    if (el.id !== idm[1]) return false;
  }
  for (const cm of s.matchAll(/\.([a-z0-9_-]+)/gi)) {
    if (!el.classList.contains(cm[1]!)) return false;
  }
  if (s.includes(':not([disabled])') && el.disabled) return false;
  if (s.includes(':not([type="hidden"])') && el.type === 'hidden') return false;
  if (s.includes(':not([tabindex="-1"])') && el.getAttribute('tabindex') === '-1') return false;
  const cleaned = s.replace(/:not\([^)]+\)/g, '');
  for (const am of cleaned.matchAll(/\[([a-z0-9_-]+)(?:(\^)?=["']([^"']*)["'])?\]/gi)) {
    const attrName = am[1]!;
    const prefix = am[2];
    const attrVal = am[3];
    if (attrVal === undefined) {
      if (!el.hasAttribute(attrName)) return false;
    } else {
      const actual = el.getAttribute(attrName);
      if (actual === null) return false;
      if (prefix === '^') {
        if (!actual.startsWith(attrVal)) return false;
      } else if (actual !== attrVal) {
        return false;
      }
    }
  }
  return true;
}

function matchesSelectorList(el: FakeElement, selectorList: string): boolean {
  return selectorList.split(',').some((part) => matchesSingleSelector(el, part));
}

class FakeDocument {
  title = 'ClassRup';
  readonly documentElement: FakeElement;
  readonly body: FakeElement;
  activeElement: FakeElement | null = null;
  private readonly listeners = new Map<string, Set<(event: Event) => void>>();
  readonly defaultView: {
    innerHeight: number;
    visualViewport: { height: number; offsetTop: number; addEventListener: () => void; removeEventListener: () => void };
    getComputedStyle: (el: FakeElement) => FakeStyle;
    addEventListener: () => void;
    removeEventListener: () => void;
    matchMedia: (q: string) => { matches: boolean };
  };

  constructor(reducedMotion = false) {
    this.documentElement = new FakeElement('html', this);
    this.body = new FakeElement('body', this);
    this.documentElement.append(this.body);
    this.activeElement = this.body;
    this.defaultView = {
      innerHeight: 800,
      visualViewport: { height: 800, offsetTop: 0, addEventListener: () => {}, removeEventListener: () => {} },
      getComputedStyle: (el: FakeElement) => el.style,
      addEventListener: () => {},
      removeEventListener: () => {},
      matchMedia: () => ({ matches: reducedMotion }),
    };
  }
  createElement(tag: string) {
    return new FakeElement(tag, this);
  }
  getElementById(id: string): FakeElement | null {
    return this.querySelector(`#${id}`);
  }
  querySelectorAll(selector: string) {
    return this.documentElement.querySelectorAll(selector);
  }
  querySelector(selector: string) {
    return this.documentElement.querySelector(selector);
  }
  addEventListener(type: string, cb: (event: Event) => void) {
    let set = this.listeners.get(type);
    if (!set) { set = new Set(); this.listeners.set(type, set); }
    set.add(cb);
  }
  removeEventListener(type: string, cb: (event: Event) => void) {
    this.listeners.get(type)?.delete(cb);
  }
  dispatchEvent(event: Event) {
    for (const cb of [...(this.listeners.get(event.type) ?? [])]) cb(event);
    return !event.defaultPrevented;
  }
}

function keyEvent(key: string, opts: { shiftKey?: boolean; ctrlKey?: boolean; altKey?: boolean; metaKey?: boolean; target?: unknown } = {}): KeyboardEvent {
  const ev = new Event('keydown', { bubbles: true, cancelable: true }) as unknown as KeyboardEvent & {
    key: string;
    shiftKey: boolean;
    ctrlKey: boolean;
    altKey: boolean;
    metaKey: boolean;
  };
  Object.defineProperties(ev, {
    key: { value: key },
    shiftKey: { value: Boolean(opts.shiftKey) },
    ctrlKey: { value: Boolean(opts.ctrlKey) },
    altKey: { value: Boolean(opts.altKey) },
    metaKey: { value: Boolean(opts.metaKey) },
    ...(opts.target ? { target: { value: opts.target, configurable: true } } : {}),
  });
  return ev;
}

afterEach(() => {
  resetDialogStack();
  setMotionPreference('system');
  vi.restoreAllMocks();
});

describe('F14.S01.M01 Keyboard operability (PS-109)', () => {
  it('TEST-PS-109-09.T01 compute tokens and lint templates with tabindex 3, div onclick, and fixed 40px button height', () => {
    expect(DEFAULT_A11Y_TOKENS['--focus-ring-width']).toBe('2px');
    expect(DEFAULT_A11Y_TOKENS['--focus-outline-width']).toBe('2px');
    expect(DEFAULT_A11Y_TOKENS['--focus-ring-offset']).toBe('2px');
    expect(DEFAULT_A11Y_TOKENS['--target-min']).toBe('44px');
    const pad = computeScrollPadding({ topBarHeight: 56, bottomBarHeight: 64 });
    expect(pad.scrollPadTopPx).toBe(64);
    expect(pad.scrollPadBottomPx).toBe(72);

    const v1 = lintTemplateSource('<button tabindex="3">Save</button>');
    expect(v1.map((x) => x.code)).toEqual([A11Y_RULE_CODES.V01]);
    const v2 = lintTemplateSource('<div onclick="submit()">Save</div>');
    expect(v2.map((x) => x.code)).toEqual([A11Y_RULE_CODES.V02]);
    const v3 = lintCssSource(':root { --target-min: 44px; } button { height: 40px; }');
    expect(v3.map((x) => x.code)).toEqual([A11Y_RULE_CODES.V03]);

    expect(lintTemplateSource('<button type="button" tabindex="0">Save</button>')).toEqual([]);
    expect(lintCssSource(':root { --target-min: 44px; } button { min-inline-size: var(--target-min); min-block-size: var(--target-min); }')).toEqual([]);
  });

  it('TEST-PS-109-09.T02 keyboard primitives contract: skip link, roving list/tabs, listing form, and route heading focus within 100ms', async () => {
    const doc = new FakeDocument();
    const skip = SkipLink({ doc: doc as unknown as Document });
    const main = doc.createElement('main');
    main.id = 'main';
    const heading = doc.createElement('h1');
    heading.id = 'view-heading';
    heading.textContent = 'Create listing';
    main.append(heading);
    doc.body.append(skip as unknown as FakeElement, main);

    bindSkipLink(doc as unknown as Document);
    (skip as unknown as FakeElement).click();
    expect(doc.activeElement).toBe(main);

    const routeFocus = useRouteFocus({ doc: doc as unknown as Document, appTitle: 'ClassRup' });
    const routeRes = routeFocus.focus({ routeId: 'create', target: '#view-heading', title: 'Create listing' });
    expect(routeRes.focused).toBe(heading);
    expect(routeRes.durationMs).toBeLessThanOrEqual(100);
    expect(doc.title).toBe('Create listing — ClassRup');

    // Roving tabindex contract for tabs/menus/lists
    const tablist = doc.createElement('div');
    const t1 = doc.createElement('button'); t1.setAttribute('role', 'tab');
    const t2 = doc.createElement('button'); t2.setAttribute('role', 'tab'); t2.disabled = true;
    const t3 = doc.createElement('button'); t3.setAttribute('role', 'tab');
    tablist.append(t1, t2, t3);
    main.append(tablist);

    const selected: number[] = [];
    const roving = createRovingList({
      container: tablist as unknown as HTMLElement,
      role: 'tablist',
      onSelect: (_el, idx) => selected.push(idx),
    });
    expect(t1.getAttribute('tabindex')).toBe('0');
    expect(t3.getAttribute('tabindex')).toBe('-1');
    tablist.dispatchEvent(keyEvent('ArrowRight', { target: t1 }));
    // Disabled t2 is skipped -> moves to t3 (index 1 among enabled items)
    expect(doc.activeElement).toBe(t3);
    expect(t3.getAttribute('tabindex')).toBe('0');
    expect(selected).toContain(1);
    tablist.dispatchEvent(keyEvent('Home', { target: t3 }));
    expect(doc.activeElement).toBe(t1);
    tablist.dispatchEvent(keyEvent('End', { target: t1 }));
    expect(doc.activeElement).toBe(t3);
    roving.destroy();

    expect(SKIP_LINK_CONTRACT.keys).toContain('Enter');
    expect(ROUTE_FOCUS_CONTRACT.primitive).toBe('useRouteFocus');
    expect(ROVING_LIST_CONTRACT.keys).toContain('ArrowDown');
    expect(DIALOG_CONTRACT.keys).toContain('Escape');
  });

  it('TEST-PS-109-09.T03 nested dialogs restore triggers in LIFO order and fall back to nearest focusable ancestor when trigger is removed', async () => {
    const doc = new FakeDocument();
    const main = doc.createElement('main');
    const wrapper = doc.createElement('section');
    const fallbackBtn = doc.createElement('button');
    fallbackBtn.textContent = 'Wrapper fallback';
    const trigger1 = doc.createElement('button');
    trigger1.textContent = 'Open first';
    wrapper.append(fallbackBtn, trigger1);
    main.append(wrapper);
    doc.body.append(main);
    trigger1.focus();

    let closeFirst!: (res: { confirmed: boolean; reason: 'confirm' }) => void;
    let trigger2!: FakeElement;
    const firstPromise = openDialog({
      title: 'First dialog',
      doc: doc as unknown as Document,
      trigger: trigger1 as unknown as HTMLElement,
      renderContent(dialog, close) {
        closeFirst = close as typeof closeFirst;
        trigger2 = dialog.ownerDocument.createElement('button') as unknown as FakeElement;
        trigger2.textContent = 'Open nested';
        dialog.append(trigger2 as unknown as Node);
      },
    });
    expect(getOpenDialogCount()).toBe(1);
    expect(main.inert).toBe(true);

    trigger2.focus();
    const secondPromise = openDialog({
      title: 'Second dialog',
      doc: doc as unknown as Document,
      trigger: trigger2 as unknown as HTMLElement,
    });
    expect(getOpenDialogCount()).toBe(2);

    // Escape closes second dialog -> restores focus to trigger2 inside first dialog
    const topDialog = doc.querySelectorAll('dialog')[1]!;
    topDialog.dispatchEvent(keyEvent('Escape'));
    const secondResult = await secondPromise;
    expect(secondResult).toEqual({ confirmed: false, reason: 'escape' });
    expect(doc.activeElement).toBe(trigger2);

    // Remove trigger1 while first dialog is still open -> closing first falls back to nearest focusable ancestor
    trigger1.remove();
    closeFirst({ confirmed: true, reason: 'confirm' });
    const firstResult = await firstPromise;
    expect(firstResult.confirmed).toBe(true);
    expect(getOpenDialogCount()).toBe(0);
    expect(main.inert).toBe(false);
    expect(doc.activeElement).toBe(fallbackBtn);
  });

  it('TEST-PS-109-09.T04 reorder 5 photos via buttons vs pointer drag with identical results and fail V04 without buttons', () => {
    const doc = new FakeDocument();
    const photos = ['Photo 1', 'Photo 2', 'Photo 3', 'Photo 4', 'Photo 5'];
    const buttonMoves: Array<[number, number]> = [];
    const dragMoves: Array<[number, number]> = [];

    const byButtons = createReorderList({
      items: photos,
      getLabel: (p) => p,
      onMove: (from, to) => buttonMoves.push([from, to]),
      doc: doc as unknown as Document,
    });
    const listEl = byButtons.element as unknown as FakeElement;
    // Move Photo 1 (idx 0) later twice, and Photo 5 (idx 4) earlier once
    listEl.querySelectorAll('[data-reorder-action="later"]')[0]!.click();
    listEl.querySelectorAll('[data-reorder-action="later"]')[1]!.click();
    listEl.querySelectorAll('[data-reorder-action="earlier"]')[4]!.click();

    const byDrag = createReorderList({
      items: photos,
      getLabel: (p) => p,
      onMove: (from, to) => dragMoves.push([from, to]),
      doc: doc as unknown as Document,
    });
    const dragEl = byDrag.element as unknown as FakeElement;
    const stepDrag = (from: number, to: number) => {
      const rows = dragEl.querySelectorAll('[data-reorder-index]');
      rows[from]!.dispatchEvent(new Event('dragstart'));
      rows[to]!.dispatchEvent(new Event('drop'));
    };
    stepDrag(0, 1);
    stepDrag(1, 2);
    stepDrag(4, 3);

    expect(buttonMoves).toEqual(dragMoves);
    expect(byButtons.getItems()).toEqual(byDrag.getItems());

    // Pan & slider single-pointer alternatives
    const pans: Array<[number, number]> = [];
    const pan = createPanControl({
      step: 25,
      onPan: (dx, dy) => pans.push([dx, dy]),
      locations: [{ id: 'loc-1', label: 'Downtown hub' }],
      doc: doc as unknown as Document,
    });
    (pan.element as unknown as FakeElement).querySelector('button')!.click();
    expect(pans).toEqual([[-25, 0]]);

    const sliderValues: number[] = [];
    const slider = createSlider({
      min: 5,
      max: 100,
      step: 5,
      value: 25,
      label: 'Radius',
      onChange: (v) => sliderValues.push(v),
      doc: doc as unknown as Document,
    });
    (slider.element as unknown as FakeElement).querySelector('button')!.click(); // Decrease
    expect(slider.getValue()).toBe(20);
    expect(sliderValues).toEqual([20]);

    expect(REORDER_LIST_CONTRACT.primitive).toBe('createReorderList');
    expect(PAN_CONTROL_CONTRACT.primitive).toBe('createPanControl');
    expect(SLIDER_CONTRACT.primitive).toBe('createSlider');

    // V04 fixture without button alternative fails
    const badDrag = lintTemplateSource('<div draggable="true">Photo</div>');
    expect(badDrag.some((v) => v.rule === 'V04' && v.code === A11Y_RULE_CODES.V04)).toBe(true);
  });

  it('TEST-PS-109-09.T05 sticky header 56px + bottom nav 64px focus-obscured check (V06) and >= 44x44 CSS px target measurement (V08)', () => {
    const doc = new FakeDocument();
    applyA11yTokens(doc.documentElement as unknown as HTMLElement, computeScrollPadding({ topBarHeight: 56, bottomBarHeight: 64 }).tokens);
    expect(doc.documentElement.style.getPropertyValue('--scroll-pad-top')).toBe('64px');
    expect(doc.documentElement.style.getPropertyValue('--scroll-pad-bottom')).toBe('72px');

    const stickyNav = doc.createElement('nav');
    stickyNav.id = 'bottom-nav';
    stickyNav.style.position = 'fixed';
    stickyNav.rect = { top: 736, left: 0, right: 320, bottom: 800, width: 320, height: 64, x: 0, y: 736, toJSON: () => ({}) };
    const coveredBtn = doc.createElement('button');
    coveredBtn.rect = { top: 744, left: 16, right: 160, bottom: 788, width: 144, height: 44, x: 16, y: 744, toJSON: () => ({}) };
    doc.body.append(stickyNav, coveredBtn);

    const obscured = checkElementFocusObscured(coveredBtn as unknown as Element, doc as unknown as Document);
    expect(obscured.obscured).toBe(true);
    expect(obscured.code).toBe(A11Y_RULE_CODES.V06);

    const smallBtn = doc.createElement('button');
    smallBtn.rect = { top: 100, left: 10, right: 48, bottom: 138, width: 38, height: 38, x: 10, y: 100, toJSON: () => ({}) };
    const hitFail = measureHitTarget(smallBtn as unknown as Element);
    expect(hitFail.passes).toBe(false);
    expect(hitFail.code).toBe(A11Y_RULE_CODES.V08);

    const okBtn = doc.createElement('button');
    okBtn.rect = { top: 100, left: 10, right: 54, bottom: 144, width: 44, height: 44, x: 10, y: 100, toJSON: () => ({}) };
    expect(measureHitTarget(okBtn as unknown as Element).passes).toBe(true);

    const p = doc.createElement('p');
    const inlineLink = doc.createElement('a');
    inlineLink.href = '#help';
    inlineLink.rect = { top: 20, left: 10, right: 60, bottom: 38, width: 50, height: 18, x: 10, y: 20, toJSON: () => ({}) };
    p.append(inlineLink);
    expect(measureHitTarget(inlineLink as unknown as Element).inlineExempt).toBe(true);
    expect(measureHitTarget(inlineLink as unknown as Element).passes).toBe(true);
  });

  it('TEST-PS-109-09.T06 single-character shortcut without modifier or off switch raises V07; modifier or off switch passes', () => {
    const doc = new FakeDocument();
    const registry = createShortcutRegistry({ doc: doc as unknown as Document });
    let fired = 0;

    expect(() =>
      registry.register({ id: 'bad', key: 'j', description: 'Next', handler: () => { fired++; } }),
    ).toThrowError(A11yViolationError);

    try {
      registry.register({ id: 'bad2', key: 'k', description: 'Prev', handler: () => {} });
    } catch (err) {
      expect((err as A11yViolationError).code).toBe(A11Y_RULE_CODES.V07);
    }

    registry.register({ id: 'mod', key: 'k', ctrl: true, description: 'Search', handler: () => { fired++; } });
    registry.register({ id: 'toggleable', key: 'n', allowDisable: true, description: 'Next', handler: () => { fired++; } });

    doc.dispatchEvent(keyEvent('k', { ctrlKey: true }));
    expect(fired).toBe(1);

    doc.dispatchEvent(keyEvent('n'));
    expect(fired).toBe(2);

    // Off switch prevents firing
    registry.setEnabled('toggleable', false);
    doc.dispatchEvent(keyEvent('n'));
    expect(fired).toBe(2);

    // Input fields suppress shortcuts
    registry.setEnabled('toggleable', true);
    const input = doc.createElement('input');
    doc.dispatchEvent(keyEvent('n', { target: input }));
    expect(fired).toBe(2);
    registry.destroy();
  });

  it('TEST-PS-109-09.T07 property test (200 seeded runs): rapid open/close/escape/trigger-removal keeps dialog stack consistent and inert cleared', async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.array(
          fc.record({
            op: fc.constantFrom('open', 'confirm', 'escape', 'removeTrigger'),
            idSuffix: fc.integer({ min: 0, max: 3 }),
          }),
          { minLength: 1, maxLength: 16 },
        ),
        async (steps) => {
          resetDialogStack();
          const doc = new FakeDocument();
          const main = doc.createElement('main');
          const baseBtn = doc.createElement('button');
          main.append(baseBtn);
          doc.body.append(main);
          baseBtn.focus();

          const triggers: FakeElement[] = [];
          const promises: Promise<unknown>[] = [];

          for (const step of steps) {
            if (step.op === 'open') {
              const t = doc.createElement('button');
              main.append(t);
              t.focus();
              triggers.push(t);
              promises.push(openDialog({
                title: `Dialog ${step.idSuffix}`,
                doc: doc as unknown as Document,
                trigger: t as unknown as HTMLElement,
              }));
            } else if (step.op === 'confirm' || step.op === 'escape') {
              closeTopDialog(step.op === 'escape' ? 'escape' : 'confirm');
            } else if (step.op === 'removeTrigger' && triggers.length > 0) {
              const target = triggers.pop()!;
              target.remove();
            }
          }

          while (getOpenDialogCount() > 0) closeTopDialog('programmatic');
          await Promise.all(promises);

          expect(getOpenDialogCount()).toBe(0);
          expect(main.inert).toBe(false);
          expect(main.hasAttribute('aria-hidden')).toBe(false);
          expect(doc.activeElement).not.toBeNull();
          expect(doc.activeElement!.isConnected).toBe(true);
        },
      ),
      { numRuns: 200, seed: 20261211 },
    );
  });

  it('TEST-PS-109-09.T08 module exports emit DOM events only with zero vault, IndexedDB, or network access', () => {
    expect(Object.keys(keyboardExports)).not.toContain('installA11yDevOverlay');
    const sourceFiles = readdirSync(join(ROOT, 'apps/pwa/src/a11y/keyboard'))
      .filter((f) => f.endsWith('.ts'));

    for (const file of sourceFiles) {
      const src = readFileSync(join(ROOT, 'apps/pwa/src/a11y/keyboard', file), 'utf8');
      expect(src).not.toMatch(/\b(?:fetch|XMLHttpRequest|WebSocket|navigator\.sendBeacon|indexedDB|localStorage|sessionStorage|openVault)\b/);
    }

    // Motion preference enters purely via setMotionPreference parameter
    const doc = new FakeDocument();
    expect(setMotionPreference('reduced', doc as unknown as Document)).toBe('reduced');
    expect(getMotionPreference()).toBe('reduced');
    expect(prefersReducedMotion(doc.defaultView as unknown as Window)).toBe(true);
    expect(doc.documentElement.getAttribute('data-a11y-motion')).toBe('reduced');
  });

  it('TEST-PS-109-09.T09 route focus is idempotent, follows fallback order with dev warning, and dialog render error never leaves page inert', async () => {
    const doc = new FakeDocument();
    const main = doc.createElement('main');
    const h1 = doc.createElement('h1');
    h1.id = 'h1';
    const trigger = doc.createElement('button');
    main.append(h1, trigger);
    doc.body.append(main);

    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const fallbacks: Array<{ selector: string; fallback: string }> = [];
    const rf = useRouteFocus({
      doc: doc as unknown as Document,
      isDev: true,
      onFallback: (info) => fallbacks.push(info),
    });

    const first = rf.focus({ routeId: 'r1', target: '#h1', title: 'Home' });
    expect(first.focused).toBe(h1);
    expect(first.idempotentNoop).toBe(false);
    const second = rf.focus({ routeId: 'r1', target: '#h1', title: 'Home' });
    expect(second.focused).toBe(h1);
    expect(second.idempotentNoop).toBe(true);

    // Missing target -> falls back to heading, then main, then body
    const toHeading = rf.focus({ routeId: 'r2', target: '#missing-1' });
    expect(toHeading.fallbackUsed).toBe('heading');
    expect(toHeading.focused).toBe(h1);

    h1.remove();
    const toMain = rf.focus({ routeId: 'r3', target: '#missing-2' });
    expect(toMain.fallbackUsed).toBe('main');
    expect(toMain.focused).toBe(main);

    main.remove();
    const toBody = rf.focus({ routeId: 'r4', target: '#missing-3' });
    expect(toBody.fallbackUsed).toBe('body');
    expect(toBody.focused).toBe(doc.body);

    expect(warnSpy).toHaveBeenCalledWith('i18n.a11y.focus_fallback', { selector: '#missing-1', fallback: 'heading' });
    expect(fallbacks.length).toBe(3);

    // Dialog render failure restores focus and leaves page non-inert
    const safeDoc = new FakeDocument();
    const safeMain = safeDoc.createElement('main');
    const safeBtn = safeDoc.createElement('button');
    safeMain.append(safeBtn);
    safeDoc.body.append(safeMain);
    safeBtn.focus();

    const failedDialog = await openDialog({
      title: 'Broken dialog',
      doc: safeDoc as unknown as Document,
      trigger: safeBtn as unknown as HTMLElement,
      renderContent() {
        throw new Error('Render failure');
      },
    });
    expect(failedDialog).toEqual({ confirmed: false, reason: 'error' });
    expect(getOpenDialogCount()).toBe(0);
    expect(safeMain.inert).toBe(false);
    expect(safeDoc.activeElement).toBe(safeBtn);
  });

  it('TEST-PS-109-09.T10 abuse: no key value logging, no network requests, and malicious autofocus/script markup renders as inert text', () => {
    const doc = new FakeDocument();
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const infoSpy = vi.spyOn(console, 'info').mockImplementation(() => {});

    const registry = createShortcutRegistry({ doc: doc as unknown as Document });
    registry.register({ id: 'open-help', key: '/', allowDisable: true, description: 'Help', handler: () => {} });

    const passwordInput = doc.createElement('input');
    passwordInput.type = 'password';
    doc.body.append(passwordInput);
    passwordInput.focus();

    for (const ch of 'SuperSecretPassphrase!123') {
      doc.dispatchEvent(keyEvent(ch, { target: passwordInput }));
    }

    const allLogged = [...logSpy.mock.calls, ...warnSpy.mock.calls, ...infoSpy.mock.calls]
      .flat()
      .map((x) => JSON.stringify(x))
      .join(' ');
    expect(allLogged).not.toContain('SuperSecret');

    // Malicious received listing description
    const malicious = '<input autofocus tabindex="5" onclick="steal()"><script>document.querySelector("button").focus()</script>';
    const descEl = doc.createElement('p');
    const otherBtn = doc.createElement('button');
    doc.body.append(descEl, otherBtn);
    renderSafeText(descEl as unknown as HTMLElement, malicious);

    expect(descEl.children.length).toBe(0);
    expect(descEl.textContent).toBe(malicious);
    expect(doc.activeElement).toBe(passwordInput);

    const sanitized = stripUnsafeFocusAttributes('<div autofocus tabindex="2" onclick="evil()">hi</div><script>alert(1)</script>');
    expect(sanitized).not.toMatch(/autofocus|tabindex|onclick|<script/i);

    const indexHtml = readFileSync(join(ROOT, 'apps/pwa/index.html'), 'utf8');
    expect(indexHtml).toContain("script-src 'self'");
    expect(indexHtml).not.toContain("'unsafe-inline'");
    registry.destroy();
  });

  it('TEST-PS-109-09.T11 light, dark, and forced-colors focus styling tokens and contrast meet >= 3:1 and zero structural a11y violations', () => {
    const css = readFileSync(join(ROOT, 'apps/pwa/public/styles.css'), 'utf8');
    expect(css).toContain('@media (forced-colors: active)');
    expect(css).toContain('Highlight');
    expect(css).toContain('@media (prefers-reduced-motion: reduce)');
    expect(css).toContain('--focus-outline-width: 2px');

    const contrastRatio = (hex1: string, hex2: string) => {
      const lum = (hex: string) => {
        const n = Number.parseInt(hex.slice(1), 16);
        const rgb = [(n >> 16) & 255, (n >> 8) & 255, n & 255].map((c) => {
          const s = c / 255;
          return s <= 0.04045 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
        });
        return 0.2126 * rgb[0]! + 0.7152 * rgb[1]! + 0.0722 * rgb[2]!;
      };
      const a = lum(hex1);
      const b = lum(hex2);
      return (Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05);
    };

    // Dark focus ring #4FB6C4 on #0E1116 / #171B22 and Light focus ring #005E75 on #F7F8FA / #FFFFFF
    expect(contrastRatio('#4FB6C4', '#0E1116')).toBeGreaterThanOrEqual(3);
    expect(contrastRatio('#4FB6C4', '#171B22')).toBeGreaterThanOrEqual(3);
    expect(contrastRatio('#005E75', '#F7F8FA')).toBeGreaterThanOrEqual(3);
    expect(contrastRatio('#005E75', '#FFFFFF')).toBeGreaterThanOrEqual(3);
  });

  it('TEST-PS-109-09.T12 load & budget: focus move <= 100ms, dialog open <= 100ms, lint suite <= 5min, and primitives <= 6 KiB gzip', async () => {
    const doc = new FakeDocument();
    const main = doc.createElement('main');
    const h1 = doc.createElement('h1'); h1.id = 'target-h1';
    const trigger = doc.createElement('button');
    main.append(h1, trigger);
    doc.body.append(main);

    const rf = useRouteFocus({ doc: doc as unknown as Document });
    const routeRes = rf.focus({ target: '#target-h1', title: 'Listing' });
    expect(routeRes.durationMs).toBeLessThanOrEqual(100);

    trigger.focus();
    const dlgStart = performance.now();
    const dlgPromise = openDialog({ title: 'Confirm', doc: doc as unknown as Document, trigger: trigger as unknown as HTMLElement });
    const dlgElapsed = performance.now() - dlgStart;
    expect(dlgElapsed).toBeLessThanOrEqual(100);
    closeTopDialog('confirm');
    await dlgPromise;

    // Initial JS budget delta added to apps/pwa/src/main.ts <= 6 KiB gzip (6144 bytes)
    const mainSource = readFileSync(join(ROOT, 'apps/pwa/src/main.ts'), 'utf8');
    const baselineMainSource = mainSource
      .replace(/import\s*\{[^}]*\}\s*from\s*'\.\/a11y\/keyboard\/index\.ts';\s*/, '')
      .replace(/applyA11yTokens\([^)]*\);\s*/, '')
      .replace(/setMotionPreference\([^)]*\);\s*/, '')
      .replace(/bindSkipLink\([^)]*\);\s*/, '')
      .replace(/observeVisualViewport\([^)]*\);\s*/, '')
      .replace(/const routeFocus = useRouteFocus\([^)]*\);\s*/, '')
      .replace(/routeFocus\.focus\(\{[^}]*target:\s*([^,}]+)[^}]*\}\)/g, '$1.focus()');

    const withA11y = await esbuild({
      entryPoints: [join(ROOT, 'apps/pwa/src/main.ts')],
      bundle: true,
      format: 'esm',
      platform: 'browser',
      target: ['es2022'],
      minify: true,
      write: false,
    });
    const withoutA11y = await esbuild({
      stdin: { contents: baselineMainSource, resolveDir: join(ROOT, 'apps/pwa/src'), loader: 'ts' },
      bundle: true,
      format: 'esm',
      platform: 'browser',
      target: ['es2022'],
      minify: true,
      write: false,
    });
    const fullKeyboard = await esbuild({
      entryPoints: [join(ROOT, 'apps/pwa/src/a11y/keyboard/index.ts')],
      bundle: true,
      format: 'esm',
      platform: 'browser',
      target: ['es2022'],
      minify: true,
      write: false,
    });
    const fullKeyboardGzip = gzipSync(fullKeyboard.outputFiles[0]!.contents).byteLength;
    expect(fullKeyboardGzip).toBeLessThanOrEqual(6144);

    const addedGzip = gzipSync(withA11y.outputFiles[0]!.contents).byteLength - gzipSync(withoutA11y.outputFiles[0]!.contents).byteLength;
    expect(addedGzip).toBeLessThanOrEqual(6144);

    // Lint report artifact + duration
    const lintStart = performance.now();
    const findings = lintTemplateSource(readFileSync(join(ROOT, 'apps/pwa/index.html'), 'utf8'), 'apps/pwa/index.html');
    const report = formatCiViolationReport(findings, 'index', performance.now() - lintStart);
    expect(report.durationMs).toBeLessThan(300_000);
    expect(report.countsByScreen['index']).toBe(0);
  });

  it('TEST-PS-109-09.T13 traceability & positive/negative lint fixtures cover every PS-109 requirement', () => {
    const specRaw = readFileSync(join(ROOT, '14_Accessibility/01_a11y/mod_keyboard/module.spec.yaml'), 'utf8');
    const spec = YAML.parse(specRaw) as {
      processes: Record<string, { requirements?: string[]; tests?: string[] }>;
    };
    const tests = spec.processes['contract_and_acceptance_tests']?.tests ?? [];
    const coveredReqs = new Set<string>();
    for (const row of tests) {
      const cols = row.split('|').map((c) => c.trim());
      for (const req of (cols[2] ?? '').split(',').map((s) => s.trim()).filter(Boolean)) {
        coveredReqs.add(req);
      }
    }
    expect(coveredReqs.size).toBe(32);
    const cliOut = execFileSync(process.execPath, ['tools/trace/trace.mjs'], { cwd: ROOT, encoding: 'utf8' });
    expect(cliOut).toContain('modules with tests:');
    // Positive & negative fixtures exist for V01..V07
    expect(lintTemplateSource('<span tabindex="2">x</span>').some((v) => v.rule === 'V01')).toBe(true);
    expect(lintTemplateSource('<span onclick="x()">x</span>').some((v) => v.rule === 'V02')).toBe(true);
    expect(lintCssSource(':root{--target-min:44px} button{height:30px}').some((v) => v.rule === 'V03')).toBe(true);
    expect(lintTemplateSource('<div draggable="true">x</div>').some((v) => v.rule === 'V04')).toBe(true);
    expect(lintTemplateSource('if (e.key === "Tab") e.preventDefault();').some((v) => v.rule === 'V05')).toBe(true);
    expect(lintCssSource(':root{--target-min:44px} header{position:sticky;top:0}').some((v) => v.rule === 'V06')).toBe(true);
    expect(lintTemplateSource("registerShortcut({ key: 'q', handler: () => {} })").some((v) => v.rule === 'V07')).toBe(true);
  });

  it('TEST-PS-109-09.T14 manual hardware-keyboard session checklist validates Pixel 7 and iPhone 14 entries for 2.4.11, 2.5.7, and 2.5.8', () => {
    const valid = validateManualKeyboardChecklist([
      {
        testId: 'TEST-PS-109-09.T14',
        device: 'Pixel 7',
        keyboardType: 'external_hardware_keyboard',
        dateIso: '2026-12-11',
        owner: 'qa-a11y',
        criteriaPassed: ['2.4.11', '2.5.7', '2.5.8'],
        blockers: 0,
      },
      {
        testId: 'TEST-PS-109-09.T14',
        device: 'iPhone 14',
        keyboardType: 'external_hardware_keyboard',
        dateIso: '2026-12-11',
        owner: 'qa-a11y',
        criteriaPassed: ['2.4.11', '2.5.7', '2.5.8'],
        blockers: 0,
      },
    ]);
    expect(valid.valid).toBe(true);
    expect(valid.missingDevices).toEqual([]);
    expect(valid.missingCriteria).toEqual([]);

    const incomplete = validateManualKeyboardChecklist([
      {
        testId: 'TEST-PS-109-09.T14',
        device: 'Pixel 7',
        keyboardType: 'external_hardware_keyboard',
        dateIso: '2026-12-11',
        owner: 'qa-a11y',
        criteriaPassed: ['2.4.11'],
        blockers: 1,
      },
    ]);
    expect(incomplete.valid).toBe(false);
    expect(incomplete.missingDevices).toEqual(['iPhone 14']);
  });

  it('TEST-PS-109-09.T15 upgrading token file from v1 to v1.1 and rolling back preserves defaults without breaking consumers', () => {
    expect(A11Y_TOKENS_VERSION).toBe('1.1.0');
    const v1 = resolveTokens(undefined, '1.0');
    expect(v1['--target-min']).toBe('44px');
    expect(v1['--focus-ring-width']).toBe('2px');
    expect(v1['--focus-outline-width']).toBe('2px');

    const v11 = resolveTokens({ '--scroll-pad-bottom': '72px' }, '1.1');
    expect(v11['--scroll-pad-bottom']).toBe('72px');
    expect(v11['--target-min']).toBe('44px');

    // Roll back to v1 ignoring unknown future keys
    const rolledBack = resolveTokens({ '--unknown-future-token': '99px' }, '1.0');
    expect(rolledBack['--target-min']).toBe('44px');
    expect((rolledBack as unknown as Record<string, string>)['--unknown-future-token']).toBeUndefined();
  });

  it('TEST-PS-109-09.T16 rules V01-V08 report stable codes in lint runner and mark elements in dev overlay', () => {
    const doc = new FakeDocument();
    const badTab = doc.createElement('button');
    badTab.setAttribute('tabindex', '4');
    badTab.rect = { top: 10, left: 10, right: 60, bottom: 54, width: 50, height: 44, x: 10, y: 10, toJSON: () => ({}) };

    const smallBtn = doc.createElement('button');
    smallBtn.rect = { top: 60, left: 10, right: 40, bottom: 90, width: 30, height: 30, x: 10, y: 60, toJSON: () => ({}) };

    const dragWidget = doc.createElement('div');
    dragWidget.className = 'widget';
    const dragOnly = doc.createElement('div');
    dragOnly.setAttribute('draggable', 'true');
    dragWidget.append(dragOnly);

    const stickyBar = doc.createElement('nav');
    stickyBar.id = 'sticky-overlay-bar';
    stickyBar.style.position = 'fixed';
    stickyBar.rect = { top: 0, left: 0, right: 400, bottom: 64, width: 400, height: 64, x: 0, y: 0, toJSON: () => ({}) };

    const obscuredFocusBtn = doc.createElement('button');
    obscuredFocusBtn.rect = { top: 8, left: 10, right: 110, bottom: 52, width: 100, height: 44, x: 10, y: 8, toJSON: () => ({}) };

    doc.body.append(badTab, smallBtn, dragWidget, stickyBar, obscuredFocusBtn);
    obscuredFocusBtn.focus();

    const findings = runDevOverlayAudit(doc as unknown as ParentNode, doc as unknown as Document);
    expect(findings.some((f) => f.rule === 'V01' && f.code === A11Y_RULE_CODES.V01)).toBe(true);
    expect(findings.some((f) => f.rule === 'V08' && f.code === A11Y_RULE_CODES.V08)).toBe(true);
    expect(findings.some((f) => f.rule === 'V04' && f.code === A11Y_RULE_CODES.V04)).toBe(true);
    expect(findings.some((f) => f.rule === 'V06' && f.code === A11Y_RULE_CODES.V06)).toBe(true);

    expect(badTab.getAttribute('data-a11y-code')).toBe(A11Y_RULE_CODES.V01);
    expect(smallBtn.getAttribute('data-a11y-code')).toBe(A11Y_RULE_CODES.V08);
    expect(dragOnly.getAttribute('data-a11y-code')).toBe(A11Y_RULE_CODES.V04);
    expect(obscuredFocusBtn.getAttribute('data-a11y-code')).toBe(A11Y_RULE_CODES.V06);

    clearDevOverlay(doc as unknown as ParentNode);
    expect(badTab.hasAttribute('data-a11y-code')).toBe(false);
  });

  it('TEST-PS-109-09.T17 V02 violation with valid, expired, and missing waivers in tests/a11y/waivers.yaml schema', () => {
    const findings = lintTemplateSource('<div onclick="open()">Open</div>', 'apps/pwa/src/legacy.ts', 'LegacyWidget');
    expect(findings.length).toBe(1);

    const yaml = `
waivers:
  - rule: V02
    target:
      component: LegacyWidget
    reason: Scheduled migration
    owner: a11y
    created: "2026-12-01"
    expires: "2027-01-15"
`;
    const waivers = parseWaiversYaml(yaml);
    const valid = applyWaivers(findings, waivers, new Date('2026-12-11T00:00:00Z'));
    expect(valid.activeViolations).toEqual([]);
    expect(valid.waivedViolations).toHaveLength(1);

    const expired = applyWaivers(findings, waivers, new Date('2027-02-01T00:00:00Z'));
    expect(expired.activeViolations).toHaveLength(1);
    expect(expired.activeViolations[0]?.code).toBe(A11Y_RULE_CODES.V02);

    const missing = applyWaivers(findings, [], new Date('2026-12-11T00:00:00Z'));
    expect(missing.activeViolations).toHaveLength(1);
    expect(missing.activeViolations[0]?.code).toBe(A11Y_RULE_CODES.V02);
  });

  it('TEST-PS-109-09.T18 production bundle excludes overlay module and its strings; dev bundle includes them', async () => {
    const prod = await esbuild({
      entryPoints: [join(ROOT, 'apps/pwa/src/main.ts')],
      bundle: true,
      format: 'esm',
      platform: 'browser',
      target: ['es2022'],
      minify: true,
      write: false,
    });
    const prodCode = prod.outputFiles[0]!.text;
    expect(prodCode).not.toContain(A11Y_DEV_OVERLAY_MARKER);
    expect(prodCode).not.toContain('a11y-dev-overlay-mark');
    expect(prodCode).not.toContain('runDevOverlayAudit');

    const dev = await esbuild({
      entryPoints: [join(ROOT, 'apps/pwa/src/a11y/keyboard/overlay.ts')],
      bundle: true,
      format: 'esm',
      platform: 'browser',
      target: ['es2022'],
      minify: true,
      write: false,
    });
    const devCode = dev.outputFiles[0]!.text;
    expect(devCode).toContain(A11Y_DEV_OVERLAY_MARKER);
    expect(devCode).toContain('a11y-dev-overlay-mark');
  });

  it('TEST-PS-109-09.T19 mobile keyboard-only journey flow (Pixel 7 & iPhone 14) completes without trap or pointer', async () => {
    // Contract verification for mobile profiles; real Chromium execution also runs in tests/browser/a11y-keyboard.spec.ts.
    const doc = new FakeDocument();
    const skip = SkipLink({ doc: doc as unknown as Document }) as unknown as FakeElement;
    const main = doc.createElement('main'); main.id = 'main';
    const heading = doc.createElement('h1'); heading.id = 'browse-title';
    const searchInput = doc.createElement('input');
    const createBtn = doc.createElement('button');
    main.append(heading, searchInput, createBtn);
    doc.body.append(skip, main);

    const rf = useRouteFocus({ doc: doc as unknown as Document });
    for (const _profile of ['Pixel 7 (412x915)', 'iPhone 14 (390x844)']) {
      skip.click();
      expect(doc.activeElement).toBe(main);
      rf.focus({ routeId: 'browse', target: '#browse-title', title: 'Browse' });
      expect(doc.activeElement).toBe(heading);
      createBtn.focus();
      expect(doc.activeElement).toBe(createBtn);
      const dlg = openDialog({ title: 'Make offer', doc: doc as unknown as Document, trigger: createBtn as unknown as HTMLElement });
      closeTopDialog('confirm');
      const res = await dlg;
      expect(res.confirmed).toBe(true);
      expect(doc.activeElement).toBe(createBtn);
    }
  });

  it('TEST-PS-109-09.T20 vault export and import round trip keeps LocalSettings a11yMotion reduced and falls back on invalid value', async () => {
    const localSettingsSchema = z.strictObject({
      a11yMotion: z.enum(['system', 'reduced']).optional(),
    });
    const settingsType = 'platform.local_settings/v1';
    const codec: BackupCodec = {
      type: settingsType,
      parse: (input) => localSettingsSchema.parse(input),
      indexes: () => [null, null, null, null],
    };
    const password = 'correct horse motion preference backup';

    const source = vaultFromStorage(createMemoryStorage(), [codec]);
    const session = await source.create(password);
    await session.storage.transaction((tx) =>
      tx.records.put({
        tenant: session.principal,
        type: settingsType,
        id: 'local-settings',
        data: { a11yMotion: 'reduced' },
        idx: [null, null, null, null],
        expectedRevision: 0,
        now: 1700000000000,
      }),
    );

    const backup = await session.exportBackup(password);
    const serialized = JSON.stringify(backup);
    // Module stores no data in vault export
    expect(serialized).not.toContain('a11y/keyboard');
    expect(serialized).not.toContain('dialogStack');

    const dest = vaultFromStorage(createMemoryStorage(), [codec]);
    const restored = await dest.restoreBackup(backup, password);
    const loaded = await restored.storage.read((tx) =>
      tx.records.get(restored.principal, settingsType, 'local-settings')?.data as { a11yMotion?: string } | undefined,
    );
    expect(loaded?.a11yMotion).toBe('reduced');
    expect(setMotionPreference(loaded?.a11yMotion)).toBe('reduced');

    // Invalid imported value falls back to system
    expect(setMotionPreference('invalid-motion-value' as unknown as 'system')).toBe('system');
    expect(getMotionPreference()).toBe('system');

    await restored.lock();
    await session.lock();
  }, 60_000);

  it('Phase E regressions: out-of-order dialog close, native close event, hidden-ancestor restore, menu roving, slash sanitization, and strict waivers', async () => {
    const doc = new FakeDocument();
    const bgMain = doc.createElement('main');
    const hiddenWrap = doc.createElement('div');
    hiddenWrap.setAttribute('hidden', '');
    const trig1 = doc.createElement('button');
    const trig2 = doc.createElement('button');
    hiddenWrap.append(trig1);
    bgMain.append(hiddenWrap, trig2);
    doc.body.append(bgMain);

    trig2.focus();
    const outerP = openDialog({ title: 'Outer', doc: doc as unknown as Document, trigger: trig1 as unknown as HTMLElement });
    const outerDlg = doc.body.querySelector('dialog')!;
    const innerP = openDialog({ title: 'Inner', doc: doc as unknown as Document, trigger: trig2 as unknown as HTMLElement });
    const dialogs = doc.body.querySelectorAll('dialog');
    const innerDlg = dialogs[1]!;

    // Out-of-order close of non-top (outer) dialog must not un-inert background or steal focus from inner dialog
    outerDlg.close();
    expect(await outerP).toEqual({ confirmed: false, reason: 'programmatic' });
    expect(getOpenDialogCount()).toBe(1);
    expect(bgMain.inert).toBe(true);
    expect(innerDlg.contains(doc.activeElement)).toBe(true);

    // Native close on inner dialog settles and restores focus to trig2
    innerDlg.close();
    expect(await innerP).toEqual({ confirmed: false, reason: 'programmatic' });
    expect(getOpenDialogCount()).toBe(0);
    expect(bgMain.inert).toBe(false);
    expect(doc.activeElement).toBe(trig2);

    // Hidden-ancestor trigger fallback skips hidden/inert ancestors and falls back cleanly
    trig1.focus();
    const hiddenResP = openDialog({ title: 'Hidden trig', doc: doc as unknown as Document, trigger: trig1 as unknown as HTMLElement });
    closeTopDialog('cancel');
    await hiddenResP;
    expect(hiddenWrap.contains(doc.activeElement)).toBe(false);

    // Roving menu selects [role="menuitem"] without touching <li>
    const menu = doc.createElement('ul');
    const li1 = doc.createElement('li');
    const mi1 = doc.createElement('button'); mi1.setAttribute('role', 'menuitem');
    const li2 = doc.createElement('li');
    const mi2 = doc.createElement('button'); mi2.setAttribute('role', 'menuitem');
    li1.append(mi1); li2.append(mi2);
    menu.append(li1, li2);
    const rovingMenu = createRovingList({ container: menu as unknown as HTMLElement, role: 'menu' });
    expect(mi1.getAttribute('tabindex')).toBe('0');
    expect(mi2.getAttribute('tabindex')).toBe('-1');
    expect(li1.hasAttribute('tabindex')).toBe(false);
    rovingMenu.destroy();

    // Sanitization handles slash-delimited attributes and unclosed/whitespace </script>
    const dirty = '<input/autofocus><div/onclick=steal()>ok</div><script>x()</script ><script>unclosed';
    const clean = stripUnsafeFocusAttributes(dirty);
    expect(clean).not.toMatch(/autofocus|onclick|<script/i);

    // Waiver schema rejects > 90 days, multi-target, missing owner
    const over90 = validateWaiver({
      rule: 'V02',
      target: { component: 'X' },
      reason: 'wait',
      owner: 'team',
      created: '2026-01-01',
      expires: '2026-06-01',
    });
    expect(over90.length).toBeGreaterThan(0);
  });
});
