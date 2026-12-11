import type { KeyboardContract } from './types.ts';

export const REORDER_LIST_CONTRACT: KeyboardContract = Object.freeze({
  primitive: 'createReorderList',
  keys: ['Tab', 'Enter', 'Space'],
  behavior: 'Exposes Move earlier and Move later buttons alongside optional drag handle so reordering works identically with keyboard or single pointer (WCAG 2.5.7).',
});

export const PAN_CONTROL_CONTRACT: KeyboardContract = Object.freeze({
  primitive: 'createPanControl',
  keys: ['Tab', 'Enter', 'Space', 'ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight'],
  behavior: 'Provides single-pointer pan/zoom/reset buttons and keyboard-accessible location list alongside canvas/map views (WCAG 2.5.7).',
});

export const SLIDER_CONTRACT: KeyboardContract = Object.freeze({
  primitive: 'createSlider',
  keys: ['ArrowLeft', 'ArrowDown', 'ArrowRight', 'ArrowUp', 'PageUp', 'PageDown', 'Home', 'End'],
  behavior: 'Provides arrow-key range input, Decrease/Increase buttons, and numeric input without requiring pointer drag (WCAG 2.5.7).',
});

export interface ReorderListOptions<T> {
  readonly items: readonly T[];
  readonly getLabel: (item: T, index: number) => string;
  readonly onMove: (from: number, to: number) => void;
  readonly container?: HTMLElement;
  readonly doc?: Document;
  readonly enableDrag?: boolean;
  readonly listLabel?: string;
}

/** Button-based + drag-compatible reorder list satisfying WCAG 2.5.7 Dragging Movements. */
export function createReorderList<T>(options: ReorderListOptions<T>) {
  const doc = options.doc ?? globalThis.document;
  const root = options.container ?? doc.createElement('ol');
  root.className = root.className ? `${root.className} a11y-reorder-list` : 'a11y-reorder-list';
  if (options.listLabel) root.setAttribute?.('aria-label', options.listLabel);

  let items = [...options.items];
  let dragFromIndex: number | null = null;

  function moveItem(from: number, to: number, focusDirection?: 'earlier' | 'later'): void {
    if (from === to || from < 0 || to < 0 || from >= items.length || to >= items.length) return;
    const [moved] = items.splice(from, 1);
    if (moved === undefined) return;
    items.splice(to, 0, moved);
    options.onMove(from, to);
    render();
    if (typeof root.dispatchEvent === 'function' && typeof CustomEvent === 'function') {
      root.dispatchEvent(new CustomEvent('reorder', { detail: { from, to, items: [...items] } }));
    }
    if (focusDirection && typeof root.querySelectorAll === 'function') {
      const rows = root.querySelectorAll<HTMLElement>('[data-reorder-index]');
      const targetRow = rows[to];
      if (targetRow) {
        const preferred = targetRow.querySelector<HTMLButtonElement>(
          focusDirection === 'earlier' ? '[data-reorder-action="earlier"]' : '[data-reorder-action="later"]',
        );
        const fallback = targetRow.querySelector<HTMLButtonElement>('button:not([disabled])');
        (preferred && !preferred.disabled ? preferred : fallback)?.focus?.();
      }
    }
  }

  function render(): void {
    const children: HTMLElement[] = [];
    items.forEach((item, index) => {
      const row = doc.createElement('li');
      row.className = 'a11y-reorder-item';
      row.setAttribute?.('data-reorder-index', String(index));

      const labelText = options.getLabel(item, index);
      const label = doc.createElement('span');
      label.className = 'a11y-reorder-label';
      label.textContent = labelText;

      if (options.enableDrag !== false) {
        row.setAttribute?.('draggable', 'true');
        row.addEventListener('dragstart', () => {
          dragFromIndex = index;
        });
        row.addEventListener('dragover', (event) => {
          event.preventDefault?.();
        });
        row.addEventListener('drop', (event) => {
          event.preventDefault?.();
          if (dragFromIndex !== null && dragFromIndex !== index) {
            const from = dragFromIndex;
            dragFromIndex = null;
            moveItem(from, index);
          }
        });
      }

      const controls = doc.createElement('div');
      controls.className = 'actions a11y-reorder-controls';

      const earlier = doc.createElement('button');
      earlier.type = 'button';
      earlier.className = 'secondary a11y-btn a11y-target';
      earlier.textContent = 'Move earlier';
      earlier.setAttribute?.('aria-label', `Move ${labelText} earlier`);
      earlier.setAttribute?.('data-reorder-action', 'earlier');
      earlier.disabled = index === 0;
      earlier.addEventListener('click', () => moveItem(index, index - 1, 'earlier'));

      const later = doc.createElement('button');
      later.type = 'button';
      later.className = 'secondary a11y-btn a11y-target';
      later.textContent = 'Move later';
      later.setAttribute?.('aria-label', `Move ${labelText} later`);
      later.setAttribute?.('data-reorder-action', 'later');
      later.disabled = index === items.length - 1;
      later.addEventListener('click', () => moveItem(index, index + 1, 'later'));

      controls.append(earlier, later);
      row.append(label, controls);
      children.push(row);
    });
    root.replaceChildren(...children);
  }

  render();

  return {
    element: root,
    getItems: () => [...items] as readonly T[],
    move: (from: number, to: number) => moveItem(from, to),
    setItems(next: readonly T[]) {
      items = [...next];
      render();
    },
  };
}

export interface PanLocationItem {
  readonly id: string;
  readonly label: string;
}

export interface PanControlOptions {
  readonly step?: number;
  readonly onPan: (dx: number, dy: number) => void;
  readonly onZoom?: (delta: number) => void;
  readonly onReset?: () => void;
  readonly locations?: readonly PanLocationItem[];
  readonly onSelectLocation?: (location: PanLocationItem) => void;
  readonly container?: HTMLElement;
  readonly doc?: Document;
  readonly label?: string;
}

/** Single-pointer button controls and keyboard-accessible location list for canvas/map panning (WCAG 2.5.7). */
export function createPanControl(options: PanControlOptions) {
  const doc = options.doc ?? globalThis.document;
  const step = options.step ?? 40;
  const root = options.container ?? doc.createElement('div');
  root.className = root.className ? `${root.className} a11y-pan-control` : 'a11y-pan-control';
  root.setAttribute?.('role', 'group');
  root.setAttribute?.('aria-label', options.label ?? 'Map pan and location controls');

  const pan = (dx: number, dy: number) => {
    options.onPan(dx, dy);
    if (typeof root.dispatchEvent === 'function' && typeof CustomEvent === 'function') {
      root.dispatchEvent(new CustomEvent('pan', { detail: { dx, dy } }));
    }
  };

  const makeBtn = (text: string, onClick: () => void) => {
    const btn = doc.createElement('button');
    btn.type = 'button';
    btn.className = 'secondary a11y-btn a11y-target';
    btn.textContent = text;
    btn.addEventListener('click', onClick);
    return btn;
  };

  const actions = doc.createElement('div');
  actions.className = 'actions a11y-pan-actions';
  actions.append(
    makeBtn('Pan left', () => pan(-step, 0)),
    makeBtn('Pan right', () => pan(step, 0)),
    makeBtn('Pan up', () => pan(0, -step)),
    makeBtn('Pan down', () => pan(0, step)),
  );
  if (options.onZoom) {
    const zoom = options.onZoom;
    actions.append(makeBtn('Zoom in', () => zoom(1)), makeBtn('Zoom out', () => zoom(-1)));
  }
  if (options.onReset) {
    actions.append(makeBtn('Reset view', options.onReset));
  }

  const children: HTMLElement[] = [actions];
  if (options.locations && options.locations.length > 0) {
    const list = doc.createElement('ul');
    list.className = 'a11y-pan-locations';
    list.setAttribute?.('aria-label', 'Accessible map locations');
    for (const loc of options.locations) {
      const li = doc.createElement('li');
      const btn = makeBtn(loc.label, () => options.onSelectLocation?.(loc));
      li.append(btn);
      list.append(li);
    }
    children.push(list);
  }

  root.replaceChildren(...children);
  root.addEventListener('keydown', (event) => {
    const ke = event as KeyboardEvent;
    if (ke.key === 'ArrowLeft') { ke.preventDefault?.(); pan(-step, 0); }
    else if (ke.key === 'ArrowRight') { ke.preventDefault?.(); pan(step, 0); }
    else if (ke.key === 'ArrowUp') { ke.preventDefault?.(); pan(0, -step); }
    else if (ke.key === 'ArrowDown') { ke.preventDefault?.(); pan(0, step); }
  });

  return { element: root, pan };
}

export interface SliderOptions {
  readonly min: number;
  readonly max: number;
  readonly step?: number;
  readonly value: number;
  readonly label: string;
  readonly onChange: (value: number) => void;
  readonly container?: HTMLElement;
  readonly doc?: Document;
}

/** Accessible slider with keyboard arrows, step buttons, and numeric input (WCAG 2.5.7). */
export function createSlider(options: SliderOptions) {
  const doc = options.doc ?? globalThis.document;
  const step = options.step ?? 1;
  const clamp = (n: number) => Math.max(options.min, Math.min(options.max, Number.isFinite(n) ? n : options.min));
  let currentValue = clamp(options.value);

  const root = options.container ?? doc.createElement('div');
  root.className = root.className ? `${root.className} a11y-slider` : 'a11y-slider';

  const idBase = `a11y-slider-${Math.random().toString(36).slice(2, 7)}`;
  const rangeLabel = doc.createElement('label');
  rangeLabel.htmlFor = `${idBase}-range`;
  rangeLabel.textContent = options.label;

  const range = doc.createElement('input');
  range.type = 'range';
  range.id = `${idBase}-range`;
  range.className = 'a11y-target';
  range.min = String(options.min);
  range.max = String(options.max);
  range.step = String(step);
  range.value = String(currentValue);
  range.setAttribute?.('aria-valuemin', String(options.min));
  range.setAttribute?.('aria-valuemax', String(options.max));
  range.setAttribute?.('aria-valuenow', String(currentValue));

  const numberLabel = doc.createElement('label');
  numberLabel.htmlFor = `${idBase}-num`;
  numberLabel.textContent = `${options.label} (numeric value)`;

  const numeric = doc.createElement('input');
  numeric.type = 'number';
  numeric.id = `${idBase}-num`;
  numeric.className = 'a11y-target';
  numeric.min = String(options.min);
  numeric.max = String(options.max);
  numeric.step = String(step);
  numeric.value = String(currentValue);

  const dec = doc.createElement('button');
  dec.type = 'button';
  dec.className = 'secondary a11y-btn a11y-target';
  dec.textContent = 'Decrease';
  dec.setAttribute?.('aria-label', `Decrease ${options.label}`);

  const inc = doc.createElement('button');
  inc.type = 'button';
  inc.className = 'secondary a11y-btn a11y-target';
  inc.textContent = 'Increase';
  inc.setAttribute?.('aria-label', `Increase ${options.label}`);

  function setValue(next: number, emit = true): void {
    const clamped = clamp(next);
    currentValue = clamped;
    range.value = String(clamped);
    range.setAttribute?.('aria-valuenow', String(clamped));
    numeric.value = String(clamped);
    dec.disabled = clamped <= options.min;
    inc.disabled = clamped >= options.max;
    if (emit) {
      options.onChange(clamped);
      if (typeof root.dispatchEvent === 'function' && typeof CustomEvent === 'function') {
        root.dispatchEvent(new CustomEvent('change', { detail: { value: clamped } }));
      }
    }
  }

  dec.addEventListener('click', () => setValue(currentValue - step));
  inc.addEventListener('click', () => setValue(currentValue + step));
  range.addEventListener('input', () => setValue(Number(range.value)));
  range.addEventListener('keydown', (event) => {
    const ke = event as KeyboardEvent;
    if (ke.key === 'ArrowLeft' || ke.key === 'ArrowDown') { ke.preventDefault?.(); setValue(currentValue - step); }
    else if (ke.key === 'ArrowRight' || ke.key === 'ArrowUp') { ke.preventDefault?.(); setValue(currentValue + step); }
    else if (ke.key === 'PageDown') { ke.preventDefault?.(); setValue(currentValue - step * 10); }
    else if (ke.key === 'PageUp') { ke.preventDefault?.(); setValue(currentValue + step * 10); }
    else if (ke.key === 'Home') { ke.preventDefault?.(); setValue(options.min); }
    else if (ke.key === 'End') { ke.preventDefault?.(); setValue(options.max); }
  });
  numeric.addEventListener('change', () => setValue(Number(numeric.value)));

  const controls = doc.createElement('div');
  controls.className = 'actions a11y-slider-controls';
  controls.append(dec, range, inc);
  root.replaceChildren(rangeLabel, controls, numberLabel, numeric);
  setValue(currentValue, false);

  return {
    element: root,
    getValue: () => currentValue,
    setValue: (next: number) => setValue(next),
  };
}
