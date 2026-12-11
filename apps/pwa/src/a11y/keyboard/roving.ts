import { ga, kc, on, pd, qa, sa } from './_dom.ts';
import type { KeyboardContract } from './types.ts';

export const ROVING_LIST_CONTRACT: KeyboardContract = /* @__PURE__ */ kc('createRovingList', 'ArrowDown ArrowUp ArrowLeft ArrowRight Home End Enter Space Escape Tab', 'Roving tabindex');

export interface RovingListOptions {
  readonly container: HTMLElement; readonly itemSelector?: string; readonly orientation?: 'vertical' | 'horizontal' | 'both';
  readonly wrap?: boolean; readonly activateOnFocus?: boolean; readonly role?: 'listbox' | 'menu' | 'tablist';
  readonly onSelect?: (item: HTMLElement, index: number) => void; readonly onEscape?: () => void;
}
const ROLE_SEL: Record<string, string> = { tablist: '[role="tab"]', menu: '[role="menuitem"],[role="menuitemcheckbox"],[role="menuitemradio"]', listbox: '[role="option"]' };

export function createRovingList(options: RovingListOptions) {
  const { container, role, itemSelector = (role && ROLE_SEL[role]) || '[role="option"],[role="menuitem"],[role="tab"],button,a[href]',
    orientation = role === 'tablist' ? 'horizontal' : 'vertical', wrap = true, activateOnFocus = role === 'tablist', onSelect, onEscape } = options;
  if (role && !ga(container, 'role')) sa(container, 'role', role);
  let active = 0;
  const getItems = () => qa<HTMLElement>(container, itemSelector).filter((el) => !el.hidden && !(el as HTMLButtonElement).disabled && ga(el, 'aria-disabled') !== 'true');
  const sync = (items: readonly HTMLElement[]) => {
    if (!items.length) return;
    if (active < 0 || active >= items.length) active = 0;
    items.forEach((el, i) => {
      const a = i === active;
      el.tabIndex = a ? 0 : -1;
      if (role === 'tablist' || role === 'listbox') sa(el, 'aria-selected', `${a}`);
    });
  };
  function focusIndex(index: number): HTMLElement | null {
    const items = getItems();
    if (!items.length) return null;
    active = wrap ? ((index % items.length) + items.length) % items.length : Math.max(0, Math.min(items.length - 1, index));
    sync(items);
    const t = items[active]!;
    t.focus?.();
    if (activateOnFocus) onSelect?.(t, active);
    return t;
  }
  const off = [
    on(container, 'keydown', (ev) => {
      const ke = ev as KeyboardEvent, items = getItems();
      if (!items.length) return;
      const idx = ke.target ? items.indexOf(ke.target as HTMLElement) : -1, cur = idx >= 0 ? idx : active;
      const v = orientation !== 'horizontal', h = orientation !== 'vertical', k = ke.key;
      const step = (v && k === 'ArrowDown') || (h && k === 'ArrowRight') ? 1 : (v && k === 'ArrowUp') || (h && k === 'ArrowLeft') ? -1 : 0;
      if (step) { pd(ke); focusIndex(cur + step); }
      else if (k === 'Home' || k === 'End') { pd(ke); focusIndex(k === 'Home' ? 0 : items.length - 1); }
      else if ((k === 'Enter' || k === ' ') && items[cur]) { pd(ke); active = cur; sync(items); onSelect?.(items[cur]!, cur); }
      else if (k === 'Escape') onEscape?.();
    }),
    on(container, 'focusin', (e) => { const i = e.target ? getItems().indexOf(e.target as HTMLElement) : -1; if (i >= 0 && i !== active) { active = i; sync(getItems()); } }),
  ];
  sync(getItems());
  return { refresh: () => sync(getItems()), focusIndex, getActiveIndex: () => active, destroy: () => off.forEach((f) => f()) };
}
