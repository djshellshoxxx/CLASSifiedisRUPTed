import { A11Y_RULE_CODES, A11yViolationError, type KeyboardContract } from './types.ts';

export const SHORTCUT_CONTRACT: KeyboardContract = Object.freeze({
  primitive: 'createShortcutRegistry',
  keys: ['Modifier+Key'],
  behavior: 'Rejects single-character shortcuts without a modifier or off/remap control (WCAG 2.1.4); never logs key values.',
});

export interface ShortcutBinding {
  readonly key: string;
  readonly ctrl?: boolean;
  readonly alt?: boolean;
  readonly meta?: boolean;
  readonly shift?: boolean;
}

export interface ShortcutDefinition extends ShortcutBinding {
  readonly id: string;
  readonly description: string;
  readonly allowDisable?: boolean;
  readonly remappable?: boolean;
  readonly enabled?: boolean;
  readonly handler: () => void;
}

interface StoredShortcut {
  definition: ShortcutDefinition;
  enabled: boolean;
}

function isSinglePrintableChar(key: string): boolean {
  return key.length === 1 && !/\s/.test(key);
}

function hasModifier(binding: ShortcutBinding): boolean {
  return Boolean(binding.ctrl || binding.alt || binding.meta);
}

function isEditableTarget(target: EventTarget | null): boolean {
  if (!target || typeof target !== 'object') return false;
  const el = target as HTMLElement;
  const tag = (el.tagName ?? '').toUpperCase();
  return tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || Boolean(el.isContentEditable);
}

/** Enforces WCAG 2.1.4 Character Key Shortcuts and prevents keystroke logging (PS-109-07.R01). */
export function createShortcutRegistry(options: { doc?: Document; enabled?: boolean } = {}) {
  const doc = options.doc ?? globalThis.document;
  const entries = new Map<string, StoredShortcut>();
  let globalEnabled = options.enabled ?? true;

  function validateBinding(binding: ShortcutBinding, allowDisable?: boolean, remappable?: boolean): void {
    if (isSinglePrintableChar(binding.key) && !hasModifier(binding) && !allowDisable && !remappable) {
      throw new A11yViolationError(
        'V07',
        A11Y_RULE_CODES.V07,
        'Single-character keyboard shortcuts require a modifier key, off switch, or remap capability (WCAG 2.1.4).',
      );
    }
  }

  function register(definition: ShortcutDefinition): () => void {
    validateBinding(definition, definition.allowDisable, definition.remappable);
    entries.set(definition.id, {
      definition,
      enabled: definition.enabled ?? true,
    });
    return () => {
      entries.delete(definition.id);
    };
  }

  function setEnabled(id: string, enabled: boolean): void {
    const item = entries.get(id);
    if (item) item.enabled = enabled;
  }

  function setAllEnabled(enabled: boolean): void {
    globalEnabled = enabled;
  }

  function remap(id: string, binding: ShortcutBinding): void {
    const item = entries.get(id);
    if (!item) return;
    validateBinding(binding, item.definition.allowDisable, item.definition.remappable);
    item.definition = { ...item.definition, ...binding };
  }

  const onKeyDown = (event: Event) => {
    if (!globalEnabled) return;
    const ke = event as KeyboardEvent;
    if (isEditableTarget(ke.target ?? null)) return;
    for (const item of entries.values()) {
      if (!item.enabled) continue;
      const d = item.definition;
      if (
        ke.key === d.key &&
        Boolean(ke.ctrlKey) === Boolean(d.ctrl) &&
        Boolean(ke.altKey) === Boolean(d.alt) &&
        Boolean(ke.metaKey) === Boolean(d.meta) &&
        Boolean(ke.shiftKey) === Boolean(d.shift)
      ) {
        ke.preventDefault?.();
        d.handler();
        return;
      }
    }
  };

  doc?.addEventListener?.('keydown', onKeyDown);

  return {
    register,
    setEnabled,
    setAllEnabled,
    remap,
    isAllEnabled: () => globalEnabled,
    list: () => Array.from(entries.values()).map((e) => ({ id: e.definition.id, key: e.definition.key, enabled: e.enabled })),
    destroy() {
      entries.clear();
      doc?.removeEventListener?.('keydown', onKeyDown);
    },
  };
}
