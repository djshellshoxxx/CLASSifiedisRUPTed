import type { MotionPreference } from './types.ts';

let currentPreference: MotionPreference = 'system';

export function normalizeMotionPreference(value: unknown): MotionPreference {
  return value === 'reduced' ? 'reduced' : 'system';
}

/** Applies the validated motion preference parameter passed by the PWA shell (never reads vault storage). */
export function setMotionPreference(value: unknown, doc: Document | undefined = globalThis.document): MotionPreference {
  const next = normalizeMotionPreference(value);
  const changed = next !== currentPreference;
  currentPreference = next;
  const root = doc?.documentElement;
  if (root && (changed || root.getAttribute('data-a11y-motion') !== next)) {
    root.setAttribute('data-a11y-motion', next);
  }
  return next;
}

export function getMotionPreference(): MotionPreference {
  return currentPreference;
}

export function prefersReducedMotion(win: Window | undefined = globalThis.window): boolean {
  if (currentPreference === 'reduced') return true;
  if (win && typeof win.matchMedia === 'function') {
    return win.matchMedia('(prefers-reduced-motion: reduce)').matches;
  }
  return false;
}
