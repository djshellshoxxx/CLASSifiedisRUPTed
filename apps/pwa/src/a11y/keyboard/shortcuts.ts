import { kc, on } from './_dom.ts';
import { A11yViolationError, type KeyboardContract } from './types.ts';

export const SHORTCUT_CONTRACT: KeyboardContract = /* @__PURE__ */ kc('createShortcutRegistry', 'Modifier+Key', 'WCAG 2.1.4 guard');

export interface ShortcutBinding { readonly key: string; readonly ctrl?: boolean; readonly alt?: boolean; readonly meta?: boolean; readonly shift?: boolean }
export interface ShortcutDefinition extends ShortcutBinding {
  readonly id: string; readonly description: string; readonly allowDisable?: boolean; readonly remappable?: boolean; readonly enabled?: boolean; readonly handler: () => void;
}

export function createShortcutRegistry(options: { doc?: Document; enabled?: boolean } = {}) {
  const doc = options.doc ?? globalThis.document, entries = new Map<string, { d: ShortcutDefinition; on: boolean }>();
  let allOn = options.enabled ?? true;
  const check = (b: ShortcutBinding, dis?: boolean, rem?: boolean) => {
    if (b.key.length === 1 && !/\s/.test(b.key) && !(b.ctrl || b.alt || b.meta || dis || rem)) {
      throw new A11yViolationError('V07', 'I18N_A11Y_SINGLE_KEY_SHORTCUT', 'Needs modifier/off/remap');
    }
  };
  const off = doc ? on(doc, 'keydown', (event) => {
    if (!allOn) return;
    const ke = event as KeyboardEvent, t = ke.target as HTMLElement | null;
    if (/^(INPUT|TEXTAREA|SELECT)$/.test((t?.tagName ?? '').toUpperCase()) || t?.isContentEditable) return;
    for (const { d, on: enabled } of entries.values()) {
      if (enabled && ke.key === d.key && (['ctrl', 'alt', 'meta', 'shift'] as const).every((m) => !ke[`${m}Key`] === !d[m])) {
        ke.preventDefault?.(); d.handler(); return;
      }
    }
  }) : () => {};

  return {
    register(d: ShortcutDefinition): () => void { check(d, d.allowDisable, d.remappable); entries.set(d.id, { d, on: d.enabled ?? true }); return () => { entries.delete(d.id); }; },
    setEnabled(id: string, enabled: boolean) { const e = entries.get(id); if (e) e.on = enabled; },
    setAllEnabled(enabled: boolean) { allOn = enabled; },
    remap(id: string, b: ShortcutBinding) { const e = entries.get(id); if (e) { check(b, e.d.allowDisable, e.d.remappable); e.d = { ...e.d, ...b }; } },
    isAllEnabled: () => allOn,
    list: () => [...entries.values()].map((e) => ({ id: e.d.id, key: e.d.key, enabled: e.on })),
    destroy() { entries.clear(); off(); },
  };
}
