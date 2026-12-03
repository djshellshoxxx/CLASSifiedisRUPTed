import { expect, test } from '@playwright/test';

// PS-111-09: verify the real footer focus indicator, not just its presence.
for (const colorScheme of ['light', 'dark'] as const) {
  for (const width of [320, 1280]) {
    test(`CDL footer keyboard focus contrast in ${colorScheme} at ${width}px`, async ({ page }) => {
      await page.emulateMedia({ colorScheme });
      await page.setViewportSize({ width, height: 800 });
      await page.goto('/');
      await expect(page.getByRole('button', { name: 'Create a new vault', exact: true })).toBeEnabled();
      const link = page.getByRole('link', { name: 'Circuit Drift Labs', exact: true });
      await expect(link).toBeVisible();
      // Traverse the actual locked-page tab order without activating links or creating a vault.
      for (let step = 0; step < 64; step++) {
        await page.keyboard.press('Tab');
        if (await link.evaluate(element => element === document.activeElement)) break;
      }
      await expect(link).toBeFocused();
      const focus = await link.evaluate(element => {
        const style = getComputedStyle(element);
        const canvas = document.createElement('canvas');
        canvas.width = canvas.height = 1;
        const ctx = canvas.getContext('2d');
        if (!ctx) throw new Error('No 2D canvas for contrast measurement');
        const rgba = (color: string) => {
          ctx.clearRect(0, 0, 1, 1);
          ctx.fillStyle = color;
          ctx.fillRect(0, 0, 1, 1);
          return Array.from(ctx.getImageData(0, 0, 1, 1).data);
        };
        // The outline is outside the link. Find its surrounding flat background,
        // rather than comparing to the dark brand tile in both themes.
        let background;
        for (let ancestor = element.parentElement; ancestor; ancestor = ancestor.parentElement) {
          const ancestorStyle = getComputedStyle(ancestor);
          if (ancestorStyle.backgroundImage !== 'none') throw new Error('Non-flat outline background');
          const sample = rgba(ancestorStyle.backgroundColor);
          if (sample[3] === 0) continue;
          if (sample[3] !== 255) throw new Error('Translucent outline background requires compositing');
          background = sample;
          break;
        }
        if (!background) throw new Error('No opaque outline background');
        const outline = rgba(style.outlineColor);
        const luminance = (channels: number[]) => {
          const linear = channels.slice(0, 3).map(channel => {
            const value = channel / 255;
            return value <= 0.04045 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4;
          });
          return 0.2126 * linear[0]! + 0.7152 * linear[1]! + 0.0722 * linear[2]!;
        };
        const a = luminance(outline);
        const b = luminance(background);
        return {
          visible: element.matches(':focus-visible'),
          style: style.outlineStyle,
          width: Number.parseFloat(style.outlineWidth),
          offset: Number.parseFloat(style.outlineOffset),
          alpha: outline[3],
          contrast: (Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05),
        };
      });
      expect(focus.visible).toBe(true);
      expect(focus.style).not.toMatch(/^(none|hidden)$/);
      expect(focus.width).toBeGreaterThanOrEqual(2);
      expect(focus.offset).toBeGreaterThanOrEqual(0);
      expect(focus.alpha).toBe(255);
      expect(focus.contrast).toBeGreaterThanOrEqual(3);
    });
  }
}
