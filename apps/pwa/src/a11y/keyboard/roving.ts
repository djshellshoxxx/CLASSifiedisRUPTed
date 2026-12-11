import type { KeyboardContract } from './types.ts';

export const ROVING_LIST_CONTRACT: KeyboardContract = Object.freeze({
  primitive: 'createRovingList',
  keys: ['ArrowDown', 'ArrowUp', 'ArrowLeft', 'ArrowRight', 'Home', 'End', 'Enter', 'Space', 'Escape', 'Tab'],
  behavior: 'Maintains tabindex="0" on one active item and tabindex="-1" on siblings; Arrow/Home/End move focus; Tab always exits cleanly.',
});

export interface RovingListOptions {
  readonly container: HTMLElement;
  readonly itemSelector?: string;
  readonly orientation?: 'vertical' | 'horizontal' | 'both';
  readonly wrap?: boolean;
  readonly activateOnFocus?: boolean;
  readonly role?: 'listbox' | 'menu' | 'tablist';
  readonly onSelect?: (item: HTMLElement, index: number) => void;
  readonly onEscape?: () => void;
}

function isEnabledItem(el: HTMLElement): boolean {
  if (el.hidden) return false;
  if ((el as HTMLButtonElement).disabled) return false;
  if (el.getAttribute?.('aria-disabled') === 'true') return false;
  return true;
}

/** WAI-ARIA roving tabindex controller for lists, menus, and tabs. */
export function createRovingList(options: RovingListOptions) {
  const {
    container,
    itemSelector = '[role="option"], [role="menuitem"], [role="tab"], button, a[href], li',
    orientation = options.role === 'tablist' ? 'horizontal' : 'vertical',
    wrap = true,
    activateOnFocus = options.role === 'tablist',
    role,
    onSelect,
    onEscape,
  } = options;

  if (role && !container.getAttribute?.('role')) {
    container.setAttribute?.('role', role);
  }

  let activeIndex = 0;

  function getItems(): HTMLElement[] {
    if (typeof container.querySelectorAll === 'function') {
      return Array.from(container.querySelectorAll<HTMLElement>(itemSelector)).filter(isEnabledItem);
    }
    return [];
  }

  function syncTabIndices(items: readonly HTMLElement[]): void {
    if (items.length === 0) return;
    if (activeIndex < 0 || activeIndex >= items.length) activeIndex = 0;
    items.forEach((item, idx) => {
      const isCurrent = idx === activeIndex;
      item.setAttribute?.('tabindex', isCurrent ? '0' : '-1');
      item.tabIndex = isCurrent ? 0 : -1;
      if (role === 'tablist' || role === 'listbox') {
        item.setAttribute?.('aria-selected', isCurrent ? 'true' : 'false');
      }
    });
  }

  function focusIndex(index: number): HTMLElement | null {
    const items = getItems();
    if (items.length === 0) return null;
    const targetIdx = wrap
      ? ((index % items.length) + items.length) % items.length
      : Math.max(0, Math.min(items.length - 1, index));
    activeIndex = targetIdx;
    syncTabIndices(items);
    const target = items[targetIdx]!;
    target.focus?.();
    if (activateOnFocus) onSelect?.(target, targetIdx);
    return target;
  }

  const onKeyDown = (event: Event) => {
    const ke = event as KeyboardEvent;
    const items = getItems();
    if (items.length === 0) return;
    const currentEl = (ke.target as HTMLElement | null) ?? null;
    const foundIdx = currentEl ? items.indexOf(currentEl) : -1;
    const current = foundIdx >= 0 ? foundIdx : activeIndex;

    const allowVertical = orientation === 'vertical' || orientation === 'both';
    const allowHorizontal = orientation === 'horizontal' || orientation === 'both';

    if ((allowVertical && ke.key === 'ArrowDown') || (allowHorizontal && ke.key === 'ArrowRight')) {
      ke.preventDefault?.();
      focusIndex(current + 1);
      return;
    }
    if ((allowVertical && ke.key === 'ArrowUp') || (allowHorizontal && ke.key === 'ArrowLeft')) {
      ke.preventDefault?.();
      focusIndex(current - 1);
      return;
    }
    if (ke.key === 'Home') {
      ke.preventDefault?.();
      focusIndex(0);
      return;
    }
    if (ke.key === 'End') {
      ke.preventDefault?.();
      focusIndex(items.length - 1);
      return;
    }
    if (ke.key === 'Enter' || ke.key === ' ') {
      const target = items[current];
      if (target) {
        ke.preventDefault?.();
        activeIndex = current;
        syncTabIndices(items);
        onSelect?.(target, current);
      }
      return;
    }
    if (ke.key === 'Escape') {
      onEscape?.();
    }
    // Note: Tab / Shift+Tab are NEVER prevented so focus always leaves the component cleanly (V05).
  };

  const onFocusIn = (event: Event) => {
    const target = event.target as HTMLElement | null;
    if (!target) return;
    const items = getItems();
    const idx = items.indexOf(target);
    if (idx >= 0 && idx !== activeIndex) {
      activeIndex = idx;
      syncTabIndices(items);
    }
  };

  container.addEventListener('keydown', onKeyDown);
  container.addEventListener('focusin', onFocusIn);
  syncTabIndices(getItems());

  return {
    refresh() {
      syncTabIndices(getItems());
    },
    focusIndex,
    getActiveIndex() {
      return activeIndex;
    },
    destroy() {
      container.removeEventListener('keydown', onKeyDown);
      container.removeEventListener('focusin', onFocusIn);
    },
  };
}
