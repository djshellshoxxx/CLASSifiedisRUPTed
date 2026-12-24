import { publicLocationCell, snap, type LocationView, type PublicLocationLevel } from '../../../packages/discovery/src/index.ts';
import { uuidv7, z } from '../../../packages/kernel/src/index.ts';
import { t } from './ui-text.ts';
import { UiError } from './ui-error.ts';

type PositionResult = { readonly ok: true; readonly cell5: string } | { readonly ok: false; readonly reason: 'unavailable' | 'cancelled' };
type PositionProvider = Pick<Geolocation, 'getCurrentPosition'>;

/** Only a snapped tile leaves the synchronous success callback. No raw point is retained, logged or returned. */
export function requestCoarsePosition(provider: PositionProvider | undefined, signal?: AbortSignal): Promise<PositionResult> {
  return new Promise(resolve => {
    if (!provider || signal?.aborted) { resolve({ ok: false, reason: signal?.aborted ? 'cancelled' : 'unavailable' }); return; }
    let completed = false;
    const finish = (result: PositionResult) => {
      if (completed) return;
      completed = true; clearTimeout(timer); signal?.removeEventListener('abort', abort); resolve(result);
    };
    const abort = () => finish({ ok: false, reason: 'cancelled' });
    const timer = setTimeout(() => finish({ ok: false, reason: 'unavailable' }), 10_000);
    signal?.addEventListener('abort', abort, { once: true });
    try {
      provider.getCurrentPosition(position => {
        if (completed) return;
        const cell = snap(position.coords.latitude, position.coords.longitude, 'L2');
        finish(cell.ok ? { ok: true, cell5: cell.value } : { ok: false, reason: 'unavailable' });
      }, () => finish({ ok: false, reason: 'unavailable' }), { enableHighAccuracy: false, maximumAge: 0, timeout: 10_000 });
    } catch { finish({ ok: false, reason: 'unavailable' }); }
  });
}

interface LocationPorts {
  readonly container: HTMLElement;
  command(name: string, input: unknown): Promise<unknown>;
  query(name: string, input: unknown): Promise<unknown>;
  action(fn: () => Promise<void>): Promise<void>;
  message(text: string): void;
  applyToListing?(cell: string): void;
  applyToSearch?(cell: string): void;
  readonly geolocation?: PositionProvider;
}
const viewSchema = z.strictObject({ settingId: z.string().optional(), publicLevel: z.enum(['L0', 'L1', 'L2']),
  publicCell: z.string().regex(/^[0123456789bcdefghjkmnpqrstuvwxyz]{4,5}$/).optional(),
  homeCell5: z.string().regex(/^[0123456789bcdefghjkmnpqrstuvwxyz]{5}$/).optional(), revision: z.int().positive().optional() });
const receiptSchema = viewSchema.omit({ homeCell5: true }).extend({ settingId: uuidv7(), revision: z.int().positive() });

function node<K extends keyof HTMLElementTagNameMap>(tag: K, text?: string): HTMLElementTagNameMap[K] {
  const result = document.createElement(tag); if (text !== undefined) result.textContent = text; return result;
}

/** Offline cell entry with optional, explicitly requested one-shot GPS. Saving never publishes a location. */
export function mountLocationPreferences(ports: LocationPorts) {
  let active = true;
  let generation = 0;
  let inputGeneration = 0;
  let dirty = false;
  let entryMode: 'map_tile' | 'device_gps_once' = 'map_tile';
  let everLoaded = false;
  let saved: LocationView = { publicLevel: 'L0' };
  let positionRequest: AbortController | undefined;
  const heading = node('h2', t('location.title')); heading.id = 'location-preferences-title';
  ports.container.setAttribute('aria-labelledby', heading.id);
  const form = node('form'); form.setAttribute('aria-label', t('location.form'));
  const cellLabel = node('label', t('location.cell'));
  const cell = node('input'); cell.id = 'location-home-cell'; cellLabel.htmlFor = cell.id;
  cell.type = 'text'; cell.maxLength = 5; cell.pattern = '[0123456789bcdefghjkmnpqrstuvwxyz]{5}'; cell.autocomplete = 'off'; cell.spellcheck = false;
  const help = node('p', t('location.help'));
  help.id = 'location-help'; cell.setAttribute('aria-describedby', help.id);
  const levelLabel = node('label', t('location.level'));
  const level = node('select'); level.id = 'location-public-level'; levelLabel.htmlFor = level.id;
  for (const [value, text] of [['L0', t('location.hidden')], ['L1', t('location.region')], ['L2', t('location.area')]]) {
    const option = node('option', text); option.value = value!; level.append(option);
  }
  const preview = node('p'); preview.id = 'location-preview'; preview.setAttribute('aria-live', 'polite');
  const status = node('p'); status.id = 'location-status'; status.setAttribute('role', 'status'); status.setAttribute('aria-live', 'polite');
  function run(fn: () => Promise<void>) { if (active) void ports.action(async () => { if (active) await fn(); }); }
  function button(text: string, id: string, fn: () => Promise<void>) {
    const button = node('button', text); button.id = id; button.type = 'button'; button.addEventListener('click', () => run(fn)); return button;
  }
  function previewInput() {
    const valid = /^[0123456789bcdefghjkmnpqrstuvwxyz]{5}$/.test(cell.value);
    preview.textContent = level.value === 'L0' ? t('location.preview_hidden') : !valid ? t('location.preview_choose')
      : t('location.preview', { cell: cell.value.slice(0, level.value === 'L1' ? 4 : 5) });
  }
  function edited() {
    inputGeneration++; dirty = true;
    positionRequest?.abort(); positionRequest = undefined;
    updateCopyButtons(); previewInput();
    status.textContent = t('location.unsaved');
  }
  cell.addEventListener('input', () => { entryMode = 'map_tile'; edited(); });
  level.addEventListener('change', edited);
  const gps = button(t('location.gps'), 'location-gps-once', async () => {
    const request = ++generation;
    const inputs = inputGeneration;
    positionRequest?.abort(); const controller = new AbortController(); positionRequest = controller;
    status.textContent = t('location.gps_waiting');
    const result = await requestCoarsePosition(ports.geolocation ?? globalThis.navigator?.geolocation, controller.signal);
    if (!active || request !== generation || inputs !== inputGeneration) return;
    positionRequest = undefined;
    if (!result.ok) { status.textContent = t('location.gps_failed'); return; }
    cell.value = result.cell5; entryMode = 'device_gps_once'; inputGeneration++; dirty = true; updateCopyButtons(); previewInput();
    status.textContent = t('location.gps_done');
  });
  const submit = node('button', t('location.save')); submit.type = 'submit'; submit.id = 'location-save';
  const clear = node('button', t('location.clear')); clear.id = 'location-clear'; clear.type = 'button';
  clear.addEventListener('click', () => {
    const submittedInputs = inputGeneration;
    run(async () => {
      const before = saved;
      if (before.revision === undefined) return;
      const result = await ports.command('discovery.location.clear_home', { expectedRevision: before.revision });
      if (!active) return;
      acceptReceipt(result, before, undefined, 'L0', submittedInputs);
      await refresh(inputGeneration !== submittedInputs);
      if (active) ports.message(t('location.cleared'));
    });
  });
  const useListing = button(t('location.use_listing'), 'location-use-listing', async () => {
    if (!dirty && saved.publicCell !== undefined) { ports.applyToListing?.(saved.publicCell); ports.message(t('location.used_listing')); }
  });
  const useSearch = button(t('location.use_search'), 'location-use-search', async () => {
    if (!dirty && saved.homeCell5 !== undefined) { ports.applyToSearch?.(saved.homeCell5); ports.message(t('location.used_search')); }
  });
  function updateCopyButtons() {
    useListing.hidden = dirty || saved.publicCell === undefined || !ports.applyToListing;
    useSearch.hidden = dirty || saved.homeCell5 === undefined || !ports.applyToSearch;
  }
  updateCopyButtons();
  const actions = node('div'); actions.className = 'actions'; actions.append(gps, submit, clear, useListing, useSearch);
  form.append(cellLabel, cell, help, levelLabel, level, preview, actions);
  form.addEventListener('submit', event => {
    event.preventDefault();
    const home = cell.value;
    const publicLevel = level.value as PublicLocationLevel;
    const selectedEntry = entryMode;
    const submittedInputs = inputGeneration;
    run(async () => {
      const before = saved;
      const result = await ports.command('discovery.location.set_home', { ...(home ? { cell5: home } : {}), publicLevel,
        entryMode: selectedEntry, expectedRevision: before.revision ?? 0, ...(selectedEntry === 'device_gps_once' ? { fromGpsOnce: true } : {}) });
      if (!active) return;
      acceptReceipt(result, before, home || undefined, publicLevel, submittedInputs);
      await refresh(inputGeneration !== submittedInputs);
      if (active) ports.message(t('location.saved'));
    });
  });
  ports.container.replaceChildren(heading,
    node('p', t('location.note')),
    form, status);
  function displaySaved(preserveDraft: boolean) {
    if (!preserveDraft) {
      cell.value = saved.homeCell5 ?? ''; level.value = saved.publicLevel; entryMode = 'map_tile'; dirty = false;
    }
    clear.hidden = saved.homeCell5 === undefined;
    updateCopyButtons();
    previewInput(); status.textContent = dirty ? t('location.unsaved')
      : t(saved.homeCell5 ? 'location.loaded' : 'location.none');
  }
  function acceptReceipt(input: unknown, before: LocationView, home: string | undefined, publicLevel: PublicLocationLevel, submittedInputs: number) {
    const invalid = (): never => {
      dirty = true; updateCopyButtons();
      status.textContent = t('location.unconfirmed');
      throw new UiError('location.mismatch');
    };
    const parsed = receiptSchema.safeParse(input);
    if (!parsed.success) return invalid();
    const receipt = parsed.data;
    const revision = before.revision ?? 0;
    const submitted = { publicLevel, ...(home !== undefined ? { homeCell5: home } : {}) };
    const unchanged = before.homeCell5 === home && before.publicLevel === publicLevel;
    if ((before.settingId !== undefined && receipt.settingId !== before.settingId)
      || (receipt.revision !== revision + 1 && !(unchanged && receipt.revision === revision))
      || receipt.publicLevel !== publicLevel || receipt.publicCell !== publicLocationCell(submitted)) {
      invalid();
    }
    // Public receipts omit the private home. Keep only the submitted local tile,
    // after validation, so a failed follow-up read cannot revive cleared state.
    const confirmed = viewSchema.safeParse({ ...receipt, ...submitted });
    if (!confirmed.success) return invalid();
    saved = confirmed.data;
    displaySaved(inputGeneration !== submittedInputs);
  }
  async function refresh(preserveDraft = false) {
    if (!active) return;
    const request = ++generation;
    const inputs = inputGeneration;
    // UX-2: say that the first read is in progress; later reads keep what is already shown.
    if (!everLoaded) status.textContent = t('shell.loading_records');
    ports.container.setAttribute('aria-busy', 'true');
    let result: unknown;
    try { result = await ports.query('discovery.location.get_own', { includeHomeCell: true }); }
    catch (error) { if (!everLoaded) status.textContent = ''; throw error; }
    finally { ports.container.setAttribute('aria-busy', 'false'); }
    if (!active || request !== generation) return;
    saved = viewSchema.parse(result);
    everLoaded = true;
    displaySaved(preserveDraft || inputs !== inputGeneration);
  }
  return { refresh, destroy() { active = false; generation++; positionRequest?.abort(); positionRequest = undefined;
    saved = { publicLevel: 'L0' }; cell.value = ''; ports.container.replaceChildren(); } };
}
