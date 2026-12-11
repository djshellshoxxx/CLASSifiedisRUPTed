import { kc, mkBtn, mkEl, on, pd, sa } from './_dom.ts';
import type { KeyboardContract } from './types.ts';

export const REORDER_LIST_CONTRACT: KeyboardContract = /* @__PURE__ */ kc('createReorderList', 'Tab Enter Space', 'Button + drag');
export const PAN_CONTROL_CONTRACT: KeyboardContract = /* @__PURE__ */ kc('createPanControl', 'Tab Enter Space ArrowUp ArrowDown ArrowLeft ArrowRight', 'Pan + list');
export const SLIDER_CONTRACT: KeyboardContract = /* @__PURE__ */ kc('createSlider', 'ArrowLeft ArrowDown ArrowRight ArrowUp PageUp PageDown Home End', 'Slider + buttons');

export interface ReorderListOptions<T> {
  readonly items: readonly T[]; readonly getLabel: (item: T, index: number) => string; readonly onMove: (from: number, to: number) => void;
  readonly container?: HTMLElement; readonly doc?: Document; readonly enableDrag?: boolean; readonly listLabel?: string;
}

export function createReorderList<T>(options: ReorderListOptions<T>) {
  const { getLabel, onMove, container, doc = globalThis.document, enableDrag = true, listLabel } = options;
  const root = container ?? doc.createElement('ol');
  root.className = root.className ? `${root.className} a11y-reorder-list` : 'a11y-reorder-list';
  if (listLabel) sa(root, 'aria-label', listLabel);
  let items = [...options.items], dragFrom = -1;

  function move(from: number, to: number, dir?: 'earlier' | 'later') {
    if (from === to || from < 0 || to < 0 || from >= items.length || to >= items.length) return;
    items.splice(to, 0, items.splice(from, 1)[0]!);
    onMove(from, to); render();
    if (dir) {
      const r = root.children[to] as HTMLElement | undefined;
      const p = r?.querySelector<HTMLButtonElement>(`[data-reorder-action="${dir}"]`);
      (p && !p.disabled ? p : r?.querySelector<HTMLButtonElement>('button:not([disabled])'))?.focus?.();
    }
  }

  function render() {
    root.replaceChildren(...items.map((item, idx) => {
      const lbl = getLabel(item, idx);
      const row = mkEl(doc, 'li', 'a11y-reorder-item', undefined, enableDrag ? { draggable: 'true', 'data-reorder-index': `${idx}` } : { 'data-reorder-index': `${idx}` });
      if (enableDrag) {
        on(row, 'dragstart', () => { dragFrom = idx; });
        on(row, 'dragover', pd);
        on(row, 'drop', (e) => { pd(e); if (dragFrom >= 0 && dragFrom !== idx) { const f = dragFrom; dragFrom = -1; move(f, idx); } });
      }
      const ctrls = mkEl(doc, 'div', 'actions');
      for (const d of [-1, 1] as const) {
        const dir = d < 0 ? 'earlier' : 'later';
        const b = mkBtn(doc, `Move ${dir}`, () => move(idx, idx + d, dir), undefined, { 'aria-label': `Move ${lbl} ${dir}`, 'data-reorder-action': dir });
        b.disabled = idx + d < 0 || idx + d >= items.length; ctrls.append(b);
      }
      row.append(mkEl(doc, 'span', 'a11y-reorder-label', lbl), ctrls);
      return row;
    }));
  }
  render();
  return { element: root, getItems: () => [...items] as readonly T[], move: (f: number, t: number) => move(f, t), setItems(n: readonly T[]) { items = [...n]; render(); } };
}

export interface PanLocationItem { readonly id: string; readonly label: string }
export interface PanControlOptions {
  readonly step?: number; readonly onPan: (dx: number, dy: number) => void; readonly onZoom?: (delta: number) => void;
  readonly onReset?: () => void; readonly locations?: readonly PanLocationItem[]; readonly onSelectLocation?: (location: PanLocationItem) => void;
  readonly container?: HTMLElement; readonly doc?: Document; readonly label?: string;
}

export function createPanControl(options: PanControlOptions) {
  const { step = 40, onPan, onZoom, onReset, locations, onSelectLocation, container, doc = globalThis.document, label = 'Map pan controls' } = options;
  const root = container ?? doc.createElement('div');
  root.className = root.className ? `${root.className} actions` : 'actions';
  sa(root, 'role', 'group'); sa(root, 'aria-label', label);
  const pan = (dx: number, dy: number) => onPan(dx, dy);
  const dirs = [['left', -step, 0], ['right', step, 0], ['up', 0, -step], ['down', 0, step]] as const;
  const ch: HTMLElement[] = dirs.map(([n, dx, dy]) => mkBtn(doc, `Pan ${n}`, () => pan(dx, dy)));
  if (onZoom) ch.push(mkBtn(doc, 'Zoom in', () => onZoom(1)), mkBtn(doc, 'Zoom out', () => onZoom(-1)));
  if (onReset) ch.push(mkBtn(doc, 'Reset view', onReset));
  if (locations?.length) {
    const list = mkEl(doc, 'ul', 'a11y-pan-locations', undefined, { 'aria-label': 'Locations' });
    for (const loc of locations) { const li = doc.createElement('li'); li.append(mkBtn(doc, loc.label, () => onSelectLocation?.(loc))); list.append(li); }
    ch.push(list);
  }
  root.replaceChildren(...ch);
  on(root, 'keydown', (e) => {
    const hit = dirs.find(([n]) => n === (e as KeyboardEvent).key.slice(5).toLowerCase());
    if (hit) { pd(e); pan(hit[1], hit[2]); }
  });
  return { element: root, pan };
}

export interface SliderOptions {
  readonly min: number; readonly max: number; readonly step?: number; readonly value: number;
  readonly label: string; readonly onChange: (value: number) => void; readonly container?: HTMLElement; readonly doc?: Document;
}

let sliderSeq = 0;
export function createSlider(options: SliderOptions) {
  const { min, max, step = 1, value, label, onChange, container, doc = globalThis.document } = options;
  const clamp = (n: number) => Math.max(min, Math.min(max, Number.isFinite(n) ? n : min));
  let cur = clamp(value);
  const root = container ?? doc.createElement('div'), idB = `s-${++sliderSeq}`;
  const [range, numeric] = (['range', 'number'] as const).map((type, i) =>
    Object.assign(mkEl(doc, 'input', 'a11y-target'), { type, id: `${idB}-${i}`, min: `${min}`, max: `${max}`, step: `${step}`, value: `${cur}` }),
  ) as [HTMLInputElement, HTMLInputElement];
  const [dec, inc] = ([['Decrease', -step], ['Increase', step]] as const).map(([w, d]) =>
    mkBtn(doc, w, () => set(cur + d), undefined, { 'aria-label': `${w} ${label}` }),
  ) as [HTMLButtonElement, HTMLButtonElement];

  function set(next: number, notify = true) {
    cur = clamp(next); range.value = numeric.value = `${cur}`; sa(range, 'aria-valuenow', `${cur}`);
    dec.disabled = cur <= min; inc.disabled = cur >= max;
    if (notify) onChange(cur);
  }
  on(range, 'input', () => set(Number(range.value)));
  on(numeric, 'change', () => set(Number(numeric.value)));
  const ctrls = mkEl(doc, 'div', 'actions a11y-slider-controls'); ctrls.append(dec, range, inc);
  root.replaceChildren(Object.assign(mkEl(doc, 'label', '', label), { htmlFor: range.id }), ctrls,
    Object.assign(mkEl(doc, 'label', '', `${label} (numeric value)`), { htmlFor: numeric.id }), numeric);
  set(cur, false);
  return { element: root, getValue: () => cur, setValue: (n: number) => set(n) };
}
