import { listingSchema, type Listing } from '../../../packages/bazaar/src/index.ts';
import { minorAmountPattern, z } from '../../../packages/kernel/src/index.ts';
import { t } from './ui-text.ts';
import { UiError } from './ui-error.ts';

/** DIV-07: the listing schema's own amount grammar, not a local copy. */
const AMOUNT = minorAmountPattern({ sign: 'nonNegative' });
export interface EditableListing { readonly id: string; readonly revision: number; readonly data: Listing }
const savedListingSchema = z.object({ id: z.string(), revision: z.int().positive(), data: listingSchema });

/** Preserve fields this editor does not expose, including exact currency and private metadata. */
export function listingEditInput(row: EditableListing, data: FormData) {
  const amount = String(data.get('amount') ?? '');
  const removeValue = data.get('remove-value') === 'on';
  if (!removeValue && row.data.value && !amount) throw new UiError('editor.value_missing');
  if (!removeValue && amount && !AMOUNT.test(amount)) throw new UiError('editor.value_format');
  const condition = String(data.get('condition') ?? '');
  if (!condition && (row.data.condition || row.data.kind !== 'wanted')) throw new UiError('editor.condition_missing');
  const region = String(data.get('region') ?? '');
  if (!region && row.data.regionCell) throw new UiError('editor.region_missing');
  return {
    listingId: row.id, expectedRevision: row.revision, title: String(data.get('title') ?? ''), description: String(data.get('description') ?? ''),
    categoryId: row.data.categoryId, tags: [...row.data.tags], locale: row.data.locale,
    ...(condition ? { condition } : {}), ...(region ? { regionCell: region } : {}),
    barterOptIn: data.get('barter') === 'on', privateNotes: String(data.get('notes') ?? ''),
    ...(removeValue ? { removeValue: true } : amount ? { value: { amount, currency: row.data.value?.currency ?? 'CAD' } } : {}),
  };
}

interface EditorPorts {
  readonly container: HTMLElement;
  action(fn: () => Promise<void>): Promise<void>;
  command(name: string, input: unknown): Promise<unknown>;
  saved(): Promise<void>;
  message(text: string): void;
  onClose?(listingId: string, trigger?: HTMLElement | null): void;
}
export function mountListingEditor(ports: EditorPorts) {
  let active = true;
  let editing: { row: EditableListing; currency: string; hadValue: boolean; latestSubmission: number; trigger?: HTMLElement | null } | undefined;
  const node = <K extends keyof HTMLElementTagNameMap>(tag: K, text?: string): HTMLElementTagNameMap[K] => {
    const item = document.createElement(tag); if (text !== undefined) item.textContent = text; return item;
  };
  const title = node('h2', t('editor.title')); title.id = 'listing-editor-title';
  ports.container.setAttribute('aria-labelledby', title.id);
  const form = node('form');
  function field(label: string, name: string, multiline = false) {
    const wrapper = node('label', label);
    const input = multiline ? node('textarea') : node('input'); input.name = name;
    wrapper.append(input); form.append(wrapper); return input;
  }
  const name = field(t('editor.title_field'), 'title'); name.required = true; name.minLength = 3; name.maxLength = 120;
  const description = field(t('editor.description_field'), 'description', true); description.maxLength = 5000;
  const conditionLabel = node('label', t('editor.condition_field'));
  const condition = node('select'); condition.name = 'condition'; condition.id = 'edit-listing-condition'; conditionLabel.htmlFor = condition.id;
  for (const [value, text] of [['', t('editor.condition_none')], ['new', t('shell.condition_new')], ['like_new', t('shell.condition_like_new')], ['good', t('shell.condition_good')], ['fair', t('shell.condition_fair')], ['poor', t('shell.condition_poor')], ['for_parts', t('shell.condition_for_parts')]]) {
    const option = node('option', text); option.value = value!; condition.append(option);
  }
  const conditionField = node('div'); conditionField.append(conditionLabel, condition); form.append(conditionField);
  const region = field(t('editor.region_field'), 'region') as HTMLInputElement;
  region.pattern = '[0123456789bcdefghjkmnpqrstuvwxyz]{4,5}'; region.maxLength = 5;
  const amountLabel = node('label', t('editor.value_field'));
  const amount = node('input'); amount.name = 'amount'; amount.inputMode = 'numeric'; amount.pattern = '[0-9]+';
  amountLabel.append(amount); form.append(amountLabel);
  const currency = node('p'); form.append(currency);
  const removeLabel = node('label', t('editor.remove_value')); removeLabel.className = 'check';
  const removeValue = node('input'); removeValue.name = 'remove-value'; removeValue.type = 'checkbox';
  removeLabel.prepend(removeValue); form.append(removeLabel);
  const valueHelp = node('p'); valueHelp.id = 'listing-value-help';
  removeValue.setAttribute('aria-describedby', valueHelp.id); form.append(valueHelp);
  function updateValueControls() {
    amount.disabled = removeValue.checked;
    amount.required = !!editing?.row.data.value && !removeValue.checked;
    removeLabel.hidden = !editing?.hadValue;
    valueHelp.textContent = `${editing?.hadValue ? `${t('editor.remove_value_help')} ` : ''}${t(editing?.row.data.kind === 'sell' ? 'editor.value_required' : 'editor.value_optional')}`;
  }
  removeValue.addEventListener('change', updateValueControls);
  const barterLabel = node('label', t('editor.barter')); barterLabel.className = 'check';
  const barter = node('input'); barter.name = 'barter'; barter.type = 'checkbox'; barterLabel.prepend(barter); form.append(barterLabel);
  const notes = field(t('editor.notes'), 'notes', true); notes.maxLength = 2000;
  const localNotice = node('p', t('editor.notes_local'));
  form.append(localNotice);
  const buttons = node('div'); buttons.className = 'actions';
  const save = node('button', t('editor.save')); save.type = 'submit';
  const cancel = node('button', t('editor.cancel')); cancel.type = 'button'; cancel.className = 'secondary';
  buttons.append(save, cancel); form.append(buttons);
  const clear = () => {
    editing = undefined; form.reset(); amount.disabled = false; amount.required = false;
    removeValue.checked = false; removeLabel.hidden = true; valueHelp.textContent = '';
    localNotice.textContent = t('editor.notes_local');
    ports.container.hidden = true;
  };
  const closeAndRestoreFocus = () => {
    const current = editing;
    clear();
    if (!current) return;
    const { trigger, row } = current;
    if (trigger && trigger.isConnected && !trigger.hidden && !trigger.closest('[hidden], [inert]') && !(trigger as HTMLButtonElement).disabled) {
      trigger.focus();
    } else {
      ports.onClose?.(row.id, trigger);
    }
  };
  cancel.addEventListener('click', closeAndRestoreFocus);
  form.addEventListener('submit', event => {
    event.preventDefault(); const edit = editing; const data = new FormData(form);
    const submittedInputs = JSON.stringify([...data]);
    if (!active || !edit) return;
    const submission = ++edit.latestSubmission;
    void ports.action(async () => {
      if (!active || editing !== edit) return;
      const row = edit.row;
      const input = listingEditInput(row, data);
      // Removing a value does not change the currency shown by this open editor.
      if ('value' in input) input.value.currency = edit.currency;
      const response = await ports.command('bazaar.listing.edit', input);
      if (!active || editing !== edit) return;
      const saved = savedListingSchema.parse(response);
      if (saved.id !== row.id || saved.revision !== row.revision + 1 || saved.data.ownerId !== row.data.ownerId
        || saved.data.kind !== row.data.kind || saved.data.status !== row.data.status) throw new UiError('editor.mismatch');
      edit.row = saved; edit.hadValue ||= !!saved.data.value; updateValueControls();
      await ports.saved();
      if (!active || editing !== edit) return;
      // Inputs stay editable during both the save and the list refresh. Only clear
      // the submitted draft; later submissions use the confirmed new revision.
      if (submission === edit.latestSubmission && JSON.stringify([...new FormData(form)]) === submittedInputs) {
        const wasPublished = saved.data.status === 'published';
        const trigger = edit.trigger;
        clear();
        ports.onClose?.(saved.id, trigger);
        ports.message(t(wasPublished ? 'editor.saved_published' : 'editor.saved'));
      } else ports.message(t('editor.saved_newer'));
    });
  });
  form.addEventListener('keydown', (event) => {
    if (event.key === 'Escape' && editing) closeAndRestoreFocus();
  });
  ports.container.replaceChildren(title, form); clear();
  return {
    open(row: EditableListing, trigger?: HTMLElement | null) {
      if (!active) return;
      if (row.data.status !== 'draft' && row.data.status !== 'unpublished' && row.data.status !== 'published') {
        throw new UiError('editor.not_editable');
      }
      const activeEl = document.activeElement;
      const fallbackTrigger = trigger !== undefined ? trigger
        : (typeof HTMLElement !== 'undefined' && activeEl instanceof HTMLElement ? activeEl : null);
      editing = { row: structuredClone(row), currency: row.data.value?.currency ?? 'CAD', hadValue: !!row.data.value, latestSubmission: 0, trigger: fallbackTrigger };
      title.textContent = t(row.data.status === 'published' ? 'editor.title_published' : 'editor.title');
      localNotice.textContent = t(row.data.status === 'published' ? 'editor.notes_published' : 'editor.notes_local');
      name.value = row.data.title; description.value = row.data.description; condition.value = row.data.condition ?? '';
      condition.required = row.data.kind !== 'wanted' || !!row.data.condition;
      condition.options[0]!.disabled = condition.required;
      region.value = row.data.regionCell ?? ''; region.required = !!row.data.regionCell;
      amount.value = row.data.value?.amount ?? ''; removeValue.checked = false; updateValueControls();
      currency.textContent = t('editor.currency', { currency: row.data.value?.currency ?? 'CAD' });
      barter.checked = row.data.barterOptIn; notes.value = row.data.privateNotes;
      ports.container.hidden = false; name.focus(); ports.container.scrollIntoView({ block: 'nearest' });
    },
    destroy() { active = false; clear(); ports.container.replaceChildren(); },
  };
}
