// Shared lightweight DOM & formatting primitives for apps/pwa.
// Kept free of heavy domain/package imports so main.ts preserves its OBS-5 initial chunk budget.

/** Base32 geohash character class accepted by coarse location fields (4–5 chars or exact 5 chars). */
export const GEOHASH_4_OR_5 = '[0123456789bcdefghjkmnpqrstuvwxyz]{4,5}';
export const GEOHASH_5 = '[0123456789bcdefghjkmnpqrstuvwxyz]{5}';
export const GEOHASH_4_OR_5_RE = /^[0123456789bcdefghjkmnpqrstuvwxyz]{4,5}$/;
export const GEOHASH_5_RE = /^[0123456789bcdefghjkmnpqrstuvwxyz]{5}$/;

export function node<K extends keyof HTMLElementTagNameMap>(tag: K, text?: string): HTMLElementTagNameMap[K] {
  const element = document.createElement(tag);
  if (text !== undefined) element.textContent = text;
  return element;
}

export function actionRow(...elements: HTMLElement[]): HTMLDivElement {
  const row = node('div');
  row.className = 'actions';
  row.append(...elements);
  return row;
}

export function clearFileInput(input: HTMLInputElement, selected: File | undefined): void {
  if (input.files?.[0] === selected) input.value = '';
}

export function bytesToHex(bytes: Uint8Array): string {
  return Array.from(bytes, (byte) => byte.toString(16).padStart(2, '0')).join('');
}
