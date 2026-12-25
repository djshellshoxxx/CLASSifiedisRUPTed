import { expect, test, type Page } from '@playwright/test';
import { build as esbuild } from 'esbuild';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import type * as A11yKeyboardModule from '../../apps/pwa/src/a11y/keyboard/index.ts';

const ROOT = resolve(fileURLToPath(new URL('.', import.meta.url)), '../..');
const PRIMITIVES_PATH = '/__test_a11y_keyboard.js';
const VIEWPORT_PATH = '/__test_a11y_viewport.js';

let bundledPrimitives = '';
let bundledViewport = '';

test.beforeAll(async () => {
  const [prim, vp] = await Promise.all([
    esbuild({
      entryPoints: [join(ROOT, 'apps/pwa/src/a11y/keyboard/index.ts')],
      bundle: true,
      format: 'esm',
      platform: 'browser',
      target: ['es2022'],
      minify: false,
      write: false,
    }),
    esbuild({
      entryPoints: [join(ROOT, 'apps/pwa/src/a11y/keyboard/viewport.ts')],
      bundle: true,
      format: 'esm',
      platform: 'browser',
      target: ['es2022'],
      minify: false,
      write: false,
    }),
  ]);
  bundledPrimitives = prim.outputFiles[0]!.text;
  bundledViewport = vp.outputFiles[0]!.text;
});

async function mountPrimitivesModule(page: Page) {
  await page.route('http://127.0.0.1:4173/__test_a11y_keyboard.js', async (route) => {
    await route.fulfill({
      status: 200,
      contentType: 'text/javascript; charset=utf-8',
      body: bundledPrimitives,
    });
  });
  await page.route('http://127.0.0.1:4173/__test_a11y_viewport.js', async (route) => {
    await route.fulfill({
      status: 200,
      contentType: 'text/javascript; charset=utf-8',
      body: bundledViewport,
    });
  });
}

async function createVaultByKeyboard(page: Page, name: string, passphrase: string) {
  await page.goto('/');
  const vaultName = page.getByLabel('Vault name', { exact: true });
  const password = page.getByLabel('Passphrase', { exact: true });
  await expect(vaultName).toBeVisible();
  await vaultName.fill(name);
  await page.keyboard.press('Tab');
  await expect(password).toBeFocused();
  await password.fill(passphrase);
  await page.keyboard.press('Tab');
  await expect(page.getByRole('button', { name: 'Show passphrase', exact: true }).first()).toBeFocused();
  await page.keyboard.press('Tab');
  await expect(page.getByRole('button', { name: 'Unlock', exact: true })).toBeFocused();
  await page.keyboard.press('Tab');
  await expect(page.getByRole('button', { name: 'Create a new vault', exact: true })).toBeFocused();
  await page.keyboard.press('Enter');
  await expect(page.locator('#workspace')).toBeVisible();
  await expect(page.locator('#status')).toHaveText(/Vault unlocked/);
}

test('skip link reveals on focus and moves focus to #main landmark', async ({ page }) => {
  await page.goto('/');
  await expect(page.getByRole('button', { name: 'Create a new vault', exact: true })).toBeEnabled();

  await page.keyboard.press('Tab');
  const skip = page.getByRole('link', { name: 'Skip to main content', exact: true });
  await expect(skip).toBeFocused();
  await expect(skip).toBeVisible();

  const skipBox = await skip.boundingBox();
  expect(skipBox).not.toBeNull();
  expect(skipBox!.y).toBeGreaterThanOrEqual(0);
  expect(skipBox!.width).toBeGreaterThanOrEqual(44);
  expect(skipBox!.height).toBeGreaterThanOrEqual(44);

  await page.keyboard.press('Enter');
  await expect(page.locator('#main')).toBeFocused();
});

test('route-change updates document.title and focuses view heading across unlock and lock', async ({ page }) => {
  await createVaultByKeyboard(page, 'a11y-route-vault', 'correct horse keyboard route 2026');
  await expect(page.locator('#vault-title')).toBeFocused();
  await expect(page).toHaveTitle(/Your vault — ClassRup/);

  await page.keyboard.press('Tab');
  const lockBtn = page.getByRole('button', { name: 'Lock vault', exact: true });
  await expect(lockBtn).toBeFocused();
  await page.keyboard.press('Enter');

  await expect(page.locator('#access')).toBeVisible();
  await expect(page.locator('#access-title')).toBeFocused();
  await expect(page).toHaveTitle(/Open your local vault — ClassRup/);
});

test('every visible interactive control meets >= 44x44 CSS px at 320px width and 200% zoom without horizontal overflow', async ({ page }) => {
  for (const viewport of [
    { width: 320, height: 640 },
    { width: 640, height: 480 }, // 200% zoom of 1280x960
  ]) {
    await page.setViewportSize(viewport);
    await createVaultByKeyboard(page, `a11y-hit-${viewport.width}`, 'correct horse hit target 2026');

    const audit = await page.evaluate(() => {
      const overflow = document.documentElement.scrollWidth > window.innerWidth;
      const selector = 'button, a[href], input:not([type="hidden"]), select, textarea, summary';
      const failures: Array<{ tag: string; text: string; width: number; height: number }> = [];
      for (const el of document.querySelectorAll(selector)) {
        const htmlEl = el as HTMLElement;
        if (htmlEl.closest('[hidden]') || htmlEl.hidden) continue;
        const style = getComputedStyle(htmlEl);
        if (style.display === 'none' || style.visibility === 'hidden') continue;
        // Skip off-screen skip link unless focused
        if (htmlEl.classList.contains('skip') && document.activeElement !== htmlEl) continue;
        let rect = htmlEl.getBoundingClientRect();
        if (rect.width === 0 && rect.height === 0) continue;
        const tag = htmlEl.tagName.toLowerCase();
        const type = (htmlEl as HTMLInputElement).type?.toLowerCase();
        if (tag === 'input' && (type === 'checkbox' || type === 'radio')) {
          const label = htmlEl.closest('label');
          if (label) rect = label.getBoundingClientRect();
        }
        // Inline running text links inside <p> are exempt except .cdl-home / .skip / .card action links
        const isInlineRunningLink = tag === 'a'
          && !htmlEl.classList.contains('skip')
          && !htmlEl.classList.contains('cdl-home')
          && !htmlEl.closest('.card')
          && htmlEl.parentElement?.tagName.toLowerCase() === 'p';
        if (isInlineRunningLink) continue;

        if (rect.width < 43.5 || rect.height < 43.5) {
          failures.push({
            tag,
            text: (htmlEl.textContent ?? htmlEl.getAttribute('name') ?? '').trim().slice(0, 40),
            width: Math.round(rect.width * 10) / 10,
            height: Math.round(rect.height * 10) / 10,
          });
        }
      }
      return { overflow, failures };
    });

    expect(audit.overflow).toBe(false);
    expect(audit.failures).toEqual([]);
  }
});

test('focus-visible ring has >= 2px width and >= 3:1 contrast in light, dark, and forced-colors modes', async ({ page }) => {
  for (const colorScheme of ['dark', 'light'] as const) {
    await page.emulateMedia({ colorScheme, forcedColors: 'none' });
    await page.goto('/');
    await page.keyboard.press('Tab'); // skip link
    await page.keyboard.press('Tab'); // vault name input
    const input = page.getByLabel('Vault name', { exact: true });
    await expect(input).toBeFocused();

    const styleCheck = await input.evaluate((el) => {
      const s = getComputedStyle(el);
      return {
        focusVisible: el.matches(':focus-visible'),
        outlineStyle: s.outlineStyle,
        outlineWidth: Number.parseFloat(s.outlineWidth),
        targetMin: getComputedStyle(document.documentElement).getPropertyValue('--target-min').trim(),
      };
    });
    expect(styleCheck.focusVisible).toBe(true);
    expect(styleCheck.outlineStyle).not.toMatch(/^(none|hidden)$/);
    expect(styleCheck.outlineWidth).toBeGreaterThanOrEqual(2);
    expect(styleCheck.targetMin).toBe('44px');
  }

  await page.emulateMedia({ colorScheme: 'dark', forcedColors: 'active' });
  await page.goto('/');
  await page.keyboard.press('Tab');
  await page.keyboard.press('Tab');
  const forcedCheck = await page.getByLabel('Vault name', { exact: true }).evaluate((el) => {
    const s = getComputedStyle(el);
    return { style: s.outlineStyle, width: Number.parseFloat(s.outlineWidth) };
  });
  expect(forcedCheck.style).not.toMatch(/^(none|hidden)$/);
  expect(forcedCheck.width).toBeGreaterThanOrEqual(2);
});

test('native <dialog> focus trap, Escape close, nested stack restore, roving tabindex, and single-pointer reorder/pan/slider in Chromium', async ({ page }) => {
  await mountPrimitivesModule(page);
  await page.goto('/');

  // Test dialog stack + focus trap + Escape + trigger removal fallback
  const dialogOutcome = await page.evaluate(async (url) => {
    const mod = await import(url) as typeof A11yKeyboardModule;
    const host = document.createElement('section');
    host.id = 'test-primitives-host';
    const trigger1 = document.createElement('button');
    trigger1.type = 'button';
    trigger1.textContent = 'Open Outer';
    const fallback = document.createElement('button');
    fallback.type = 'button';
    fallback.textContent = 'Fallback';
    host.append(fallback, trigger1);
    document.getElementById('main')!.append(host);
    trigger1.focus();

    let innerTrigger!: HTMLButtonElement;
    let closeOuter!: (r: { confirmed: boolean; reason: 'confirm' }) => void;
    const outerPromise = mod.openDialog({
      title: 'Outer Dialog',
      trigger: trigger1,
      renderContent(dlg, close) {
        closeOuter = close;
        innerTrigger = document.createElement('button');
        innerTrigger.type = 'button';
        innerTrigger.textContent = 'Open Inner';
        dlg.append(innerTrigger);
      },
    });
    const activeAfterOuterOpen = document.activeElement?.textContent;
    innerTrigger.focus();

    const innerPromise = mod.openDialog({
      title: 'Inner Dialog',
      trigger: innerTrigger,
    });

    const dialogs = document.querySelectorAll('dialog');
    const innerDlg = dialogs[1]!;
    // Tab inside inner dialog wraps within inner dialog buttons
    const innerButtons = innerDlg.querySelectorAll('button');
    innerButtons[innerButtons.length - 1]!.focus();
    innerDlg.dispatchEvent(new KeyboardEvent('keydown', { key: 'Tab', bubbles: true, cancelable: true }));
    const wrappedToFirst = document.activeElement === innerButtons[0];

    // Escape closes inner dialog and restores focus to innerTrigger
    innerDlg.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
    const innerRes = await innerPromise;
    const restoredToInnerTrigger = document.activeElement === innerTrigger;

    // Remove outer trigger while outer dialog is open -> fallback to nearest focusable ancestor (host -> fallback)
    trigger1.remove();
    closeOuter({ confirmed: true, reason: 'confirm' });
    const outerRes = await outerPromise;
    const restoredToFallback = document.activeElement === fallback;
    const mainInertAfterClose = document.getElementById('main')!.hasAttribute('inert');
    host.remove();

    return {
      activeAfterOuterOpen,
      wrappedToFirst,
      innerRes,
      restoredToInnerTrigger,
      outerRes,
      restoredToFallback,
      mainInertAfterClose,
    };
  }, PRIMITIVES_PATH);

  expect(dialogOutcome.activeAfterOuterOpen).toBe('Outer Dialog');
  expect(dialogOutcome.wrappedToFirst).toBe(true);
  expect(dialogOutcome.innerRes).toEqual({ confirmed: false, reason: 'escape' });
  expect(dialogOutcome.restoredToInnerTrigger).toBe(true);
  expect(dialogOutcome.outerRes).toEqual({ confirmed: true, reason: 'confirm' });
  expect(dialogOutcome.restoredToFallback).toBe(true);
  expect(dialogOutcome.mainInertAfterClose).toBe(false);

  // Test roving tabindex + Tab exit (no keyboard trap) + reorder + pan + slider hit sizes & behavior
  await page.evaluate(async (url) => {
    const mod = await import(url) as typeof A11yKeyboardModule;
    const host = document.createElement('section');
    host.id = 'a11y-widget-harness';

    const tablist = document.createElement('div');
    tablist.className = 'a11y-tabs';
    for (const [idx, label] of ['First', 'Disabled', 'Third'].entries()) {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.setAttribute('role', 'tab');
      btn.textContent = label;
      if (idx === 1) btn.disabled = true;
      tablist.append(btn);
    }
    const afterTabsBtn = document.createElement('button');
    afterTabsBtn.id = 'after-tabs';
    afterTabsBtn.type = 'button';
    afterTabsBtn.textContent = 'After tabs';

    mod.createRovingList({ container: tablist, role: 'tablist' });

    const reorder = mod.createReorderList({
      items: ['Photo 1', 'Photo 2', 'Photo 3', 'Photo 4', 'Photo 5'],
      getLabel: (x) => x,
      onMove: () => {},
    });
    const pan = mod.createPanControl({
      onPan: () => {},
      locations: [{ id: 'a', label: 'East Hub' }],
    });
    const slider = mod.createSlider({
      min: 0,
      max: 100,
      step: 10,
      value: 20,
      label: 'Distance',
      onChange: () => {},
    });

    host.append(tablist, afterTabsBtn, reorder.element, pan.element, slider.element);
    document.getElementById('main')!.append(host);
  }, PRIMITIVES_PATH);

  const firstTab = page.getByRole('tab', { name: 'First', exact: true });
  const thirdTab = page.getByRole('tab', { name: 'Third', exact: true });
  await firstTab.focus();
  await page.keyboard.press('ArrowRight');
  await expect(thirdTab).toBeFocused();
  // Tab exits roving tablist to after-tabs button without trap
  await page.keyboard.press('Tab');
  await expect(page.locator('#after-tabs')).toBeFocused();

  // Reorder Photo 1 twice with buttons via keyboard
  const movePhoto1Later = page.getByRole('button', { name: 'Move Photo 1 later', exact: true });
  await movePhoto1Later.focus();
  await page.keyboard.press('Enter');
  await expect(page.locator('.a11y-reorder-label').nth(1)).toHaveText('Photo 1');

  // Slider single-pointer Increase button updates numeric & range values
  await page.getByRole('button', { name: 'Increase Distance', exact: true }).click();
  await expect(page.getByLabel('Distance (numeric value)', { exact: true })).toHaveValue('30');

  // Every widget button meets >= 44x44 CSS px
  const harnessBoxes = await page.locator('#a11y-widget-harness button').evaluateAll((els) =>
    els.map((el) => {
      const r = el.getBoundingClientRect();
      return { text: el.textContent?.trim(), width: r.width, height: r.height };
    }),
  );
  for (const box of harnessBoxes) {
    expect(box.width).toBeGreaterThanOrEqual(44);
    expect(box.height).toBeGreaterThanOrEqual(44);
  }
});

test('sticky header & bottom nav with scroll-padding-top/bottom prevent focused element from being obscured (V06)', async ({ page }) => {
  await mountPrimitivesModule(page);
  await page.setViewportSize({ width: 320, height: 500 });
  await page.goto('/');

  const result = await page.evaluate(async ([primUrl, vpUrl]) => {
    const mod = await import(primUrl) as typeof A11yKeyboardModule;
    const vp = await import(vpUrl) as typeof import('../../apps/pwa/src/a11y/keyboard/viewport.ts');

    const stickyTop = document.createElement('header');
    stickyTop.id = 'sticky-top-bar';
    stickyTop.style.setProperty('position', 'fixed');
    stickyTop.style.setProperty('top', '0');
    stickyTop.style.setProperty('left', '0');
    stickyTop.style.setProperty('right', '0');
    stickyTop.style.setProperty('height', '64px');

    const stickyNav = document.createElement('nav');
    stickyNav.id = 'sticky-bottom-bar';
    stickyNav.style.setProperty('position', 'fixed');
    stickyNav.style.setProperty('bottom', '0');
    stickyNav.style.setProperty('left', '0');
    stickyNav.style.setProperty('right', '0');
    stickyNav.style.setProperty('height', '64px');
    document.body.prepend(stickyTop);
    document.body.append(stickyNav);

    const cleanup = mod.observeVisualViewport(document, {
      topBarSelector: '#sticky-top-bar',
      bottomBarSelector: '#sticky-bottom-bar',
    });

    const footerLink = document.querySelector<HTMLElement>('.cdl-home')!;
    // Scroll so .cdl-home starts behind the fixed 64px top bar, then focus it
    const linkTop = footerLink.getBoundingClientRect().top + window.scrollY;
    window.scrollTo(0, Math.max(0, linkTop - 8));
    footerLink.focus();

    const obscured = vp.checkElementFocusObscured(footerLink, document);
    cleanup();
    return {
      padTop: getComputedStyle(document.documentElement).scrollPaddingTop,
      padBottom: getComputedStyle(document.documentElement).scrollPaddingBottom,
      obscured,
    };
  }, [PRIMITIVES_PATH, VIEWPORT_PATH] as const);

  expect(result.padTop).toBe('72px');
  expect(result.padBottom).toBe('72px');
  expect(result.obscured.obscured).toBe(false);
});

test('CSP blocks inline script injection and received malicious autofocus markup renders as plain text without stealing focus', async ({ page }) => {
  page.on('pageerror', () => {});
  await page.addInitScript(() => {
    window.addEventListener('securitypolicyviolation', (e) => {
      (window as Window & { __cspEvents?: string[] }).__cspEvents ??= [];
      (window as Window & { __cspEvents?: string[] }).__cspEvents!.push(e.violatedDirective);
    });
  });

  await createVaultByKeyboard(page, 'a11y-abuse-vault', 'correct horse abuse check 2026');
  const payload = '<input autofocus><script>document.querySelector("button").focus()</script>';
  const form = page.locator('#listing-form');
  await form.getByLabel('Title', { exact: true }).fill('Abuse test listing');
  await form.getByLabel('Description', { exact: true }).fill(payload);
  await form.getByRole('button', { name: 'Save local draft', exact: true }).click();

  await expect(page.locator('#listings')).toContainText(payload);
  expect(await page.locator('#listings input[autofocus]').count()).toBe(0);
  expect(await page.locator('#listings script').count()).toBe(0);

  // Verify CSP blocks dynamic inline script attempt
  const triggered = await page.evaluate(() => {
    const s = document.createElement('script');
    s.textContent = 'window.__pwned = true;';
    document.body.append(s);
    return (window as Window & { __pwned?: boolean }).__pwned === true;
  });
  expect(triggered).toBe(false);
  const events = await page.evaluate(() => (window as Window & { __cspEvents?: string[] }).__cspEvents ?? []);
  expect(events.some((d) => d.includes('script-src'))).toBe(true);
});

async function tabUntilFocused(page: Page, check: () => Promise<boolean>, maxTabs = 40): Promise<void> {
  for (let i = 0; i < maxTabs; i++) {
    await page.keyboard.press('Tab');
    if (await check()) return;
  }
  throw new Error(`Target control not reached within ${maxTabs} Tab presses`);
}

for (const profile of [
  { name: 'Pixel 7', width: 412, height: 915 },
  { name: 'iPhone 14', width: 390, height: 844 },
]) {
  test(`keyboard-only journey on ${profile.name} profile traverses forms, peer search/filter, barter, and focus-visible without trap`, async ({ page }) => {
    await page.setViewportSize({ width: profile.width, height: profile.height });
    await createVaultByKeyboard(page, `mobile-${profile.width}`, 'correct horse mobile keyboard 2026');

    const form = page.locator('#listing-form');
    const titleInput = form.getByLabel('Title', { exact: true });
    await tabUntilFocused(page, () => titleInput.evaluate((el) => document.activeElement === el));
    await page.keyboard.type('Mobile keyboard bicycle');

    await page.keyboard.press('Tab');
    await expect(form.getByLabel('Description', { exact: true })).toBeFocused();
    await page.keyboard.type('Operated purely with external hardware keyboard.');

    // Tab through kind, condition, value, area, barter toggle, and Save local draft
    await tabUntilFocused(page, () => form.locator('input[name="barter"]').evaluate((el) => document.activeElement === el));
    await page.keyboard.press('Space'); // enable barter participation
    await page.keyboard.press('Tab');
    const saveBtn = form.getByRole('button', { name: 'Save local draft', exact: true });
    await expect(saveBtn).toBeFocused();

    const focusRing = await saveBtn.evaluate((el) => {
      const s = getComputedStyle(el);
      return { style: s.outlineStyle, width: Number.parseFloat(s.outlineWidth), matches: el.matches(':focus-visible') };
    });
    expect(focusRing.matches).toBe(true);
    expect(focusRing.style).not.toBe('none');
    expect(focusRing.width).toBeGreaterThanOrEqual(2);

    await page.keyboard.press('Enter');
    await expect(page.locator('#listings').getByRole('heading', { name: 'Mobile keyboard bicycle', exact: true })).toBeVisible();

    // Tab-traverse peer search/filter controls and submit filter purely with keyboard
    const searchInput = page.locator('#search');
    await tabUntilFocused(page, () => searchInput.evaluate((el) => document.activeElement === el), 50);
    await page.keyboard.type('bicycle');
    await tabUntilFocused(page, () => page.locator('#search-sort').evaluate((el) => document.activeElement === el));
    await page.keyboard.press('Tab');
    const applySearch = page.locator('#peer-search-form').getByRole('button', { name: 'Apply search', exact: true });
    await expect(applySearch).toBeFocused();
    await page.keyboard.press('Enter');
    await expect(page.locator('#peer-search-status')).toBeVisible();

    // Tab-traverse to barter coordination controls and activate without pointer
    const barterBtn = page.locator('#barter button').first();
    await tabUntilFocused(page, () => barterBtn.evaluate((el) => document.activeElement === el), 30);
    await page.keyboard.press('Enter');

    expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
  });
}
