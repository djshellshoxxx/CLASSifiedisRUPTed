import { listingSchema, type Listing } from '../../../packages/bazaar/src/index.ts';
import { z } from '../../../packages/kernel/src/index.ts';

export interface EditableListing { readonly id: string; readonly revision: number; readonly data: Listing }
const savedListingSchema = z.object({ id: z.string(), revision: z.int().positive(), data: listingSchema });

/** Preserve fields this editor does not expose, including exact currency and private metadata. */
export function listingEditInput(row: EditableListing, data: FormData) {
  const amount = String(data.get('amount') ?? '');
  const removeValue = data.get('remove-value') === 'on';
  if (!removeValue && row.data.value && !amount) throw new Error('Enter the declared value as a whole number in the smallest currency unit (such as cents), or check Remove declared value to delete it.');
  if (!removeValue && amount && !/^(0|[1-9][0-9]*)$/.test(amount)) throw new Error('Enter the declared value using digits only: no commas, spaces, decimal point, minus sign or leading zeros. Use the smallest currency unit, for example 1250 for 12.50.');
  const condition = String(data.get('condition') ?? '');
  if (!condition && (row.data.condition || row.data.kind !== 'wanted')) throw new Error('Choose a condition for this listing.');
  const region = String(data.get('region') ?? '');
  if (!region && row.data.regionCell) throw new Error('Enter the coarse area for this listing: 4 or 5 lowercase letters and digits, except the letters a, i, l and o (a geohash, for example c2b2).');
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
}
export function mountListingEditor(ports: EditorPorts) {
  let active = true;
  let editing: { row: EditableListing; currency: string; hadValue: boolean; latestSubmission: number } | undefined;
  const node = <K extends keyof HTMLElementTagNameMap>(tag: K, text?: string): HTMLElementTagNameMap[K] => {
    const item = document.createElement(tag); if (text !== undefined) item.textContent = text; return item;
  };
  const title = node('h2', 'Edit local listing'); title.id = 'listing-editor-title';
  ports.container.setAttribute('aria-labelledby', title.id);
  const form = node('form');
  function field(label: string, name: string, multiline = false) {
    const wrapper = node('label', label);
    const input = multiline ? node('textarea') : node('input'); input.name = name;
    wrapper.append(input); form.append(wrapper); return input;
  }
  const name = field('Edit title', 'title'); name.required = true; name.minLength = 3; name.maxLength = 120;
  const description = field('Edit description', 'description', true); description.maxLength = 5000;
  const conditionLabel = node('label', 'Edit condition');
  const condition = node('select'); condition.name = 'condition'; condition.id = 'edit-listing-condition'; conditionLabel.htmlFor = condition.id;
  for (const [value, text] of [['', 'Not specified (wanted listings)'], ['new', 'New'], ['like_new', 'Like new'], ['good', 'Good'], ['fair', 'Fair'], ['poor', 'Poor'], ['for_parts', 'For parts']]) {
    const option = node('option', text); option.value = value!; condition.append(option);
  }
  const conditionField = node('div'); conditionField.append(conditionLabel, condition); form.append(conditionField);
  const region = field('Edit coarse area', 'region') as HTMLInputElement;
  region.pattern = '[0123456789bcdefghjkmnpqrstuvwxyz]{4,5}'; region.maxLength = 5;
  const amountLabel = node('label', 'Edit declared value (minor units)');
  const amount = node('input'); amount.name = 'amount'; amount.inputMode = 'numeric'; amount.pattern = '[0-9]+';
  amountLabel.append(amount); form.append(amountLabel);
  const currency = node('p'); form.append(currency);
  const removeLabel = node('label', 'Remove declared value'); removeLabel.className = 'check';
  const removeValue = node('input'); removeValue.name = 'remove-value'; removeValue.type = 'checkbox';
  removeLabel.prepend(removeValue); form.append(removeLabel);
  const valueHelp = node('p'); valueHelp.id = 'listing-value-help';
  removeValue.setAttribute('aria-describedby', valueHelp.id); form.append(valueHelp);
  function updateValueControls() {
    amount.disabled = removeValue.checked;
    amount.required = !!editing?.row.data.value && !removeValue.checked;
    removeLabel.hidden = !editing?.hadValue;
    valueHelp.textContent = `${editing?.hadValue ? 'Select Remove declared value to delete it when you save. Uncheck it to keep or edit the amount. ' : ''}${editing?.row.data.kind === 'sell' ? 'Sale listings require a declared value before publication.' : 'A declared value is optional for this listing.'}`;
  }
  removeValue.addEventListener('change', updateValueControls);
  const barterLabel = node('label', 'Allow edited listing in barter'); barterLabel.className = 'check';
  const barter = node('input'); barter.name = 'barter'; barter.type = 'checkbox'; barterLabel.prepend(barter); form.append(barterLabel);
  const notes = field('Private listing notes', 'notes', true); notes.maxLength = 2000;
  const localNotice = node('p', 'Private notes stay out of signed listing files. Saving changes does not publish them.');
  form.append(localNotice);
  const buttons = node('div'); buttons.className = 'actions';
  const save = node('button', 'Save listing changes'); save.type = 'submit';
  const cancel = node('button', 'Cancel editing'); cancel.type = 'button';
  buttons.append(save, cancel); form.append(buttons);
  const clear = () => {
    editing = undefined; form.reset(); amount.disabled = false; amount.required = false;
    removeValue.checked = false; removeLabel.hidden = true; valueHelp.textContent = '';
    localNotice.textContent = 'Private notes stay out of signed listing files. Saving changes does not publish them.';
    ports.container.hidden = true;
  };
  cancel.addEventListener('click', clear);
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
        || saved.data.kind !== row.data.kind || saved.data.status !== row.data.status) throw new Error('The saved listing does not match what you submitted, so the change was not confirmed. Reload your listings and check this listing before trying again.');
      edit.row = saved; edit.hadValue ||= !!saved.data.value; updateValueControls();
      await ports.saved();
      if (!active || editing !== edit) return;
      // Inputs stay editable during both the save and the list refresh. Only clear
      // the submitted draft; later submissions use the confirmed new revision.
      if (submission === edit.latestSubmission && JSON.stringify([...new FormData(form)]) === submittedInputs) {
        const wasPublished = saved.data.status === 'published';
        clear();
        ports.message(wasPublished
          ? 'Published listing changes saved locally. Select Publish changes when ready to sign and export the updated file.'
          : 'Listing changes saved locally. Publish the updated listing when ready.');
      } else ports.message('Submitted listing changes saved locally. Newer edits are still unsaved.');
    });
  });
  ports.container.replaceChildren(title, form); clear();
  return {
    open(row: EditableListing) {
      if (!active) return;
      if (row.data.status !== 'draft' && row.data.status !== 'unpublished' && row.data.status !== 'published') {
        throw new Error('This listing cannot be edited now. Only draft, unpublished and published listings can be edited.');
      }
      editing = { row: structuredClone(row), currency: row.data.value?.currency ?? 'CAD', hadValue: !!row.data.value, latestSubmission: 0 };
      title.textContent = row.data.status === 'published' ? 'Edit published listing (local changes)' : 'Edit local listing';
      localNotice.textContent = row.data.status === 'published'
        ? 'Private notes stay out of signed listing files. Saving updates this device only; peers still see the previously published file until you select Publish changes.'
        : 'Private notes stay out of signed listing files. Saving changes does not publish them.';
      name.value = row.data.title; description.value = row.data.description; condition.value = row.data.condition ?? '';
      condition.required = row.data.kind !== 'wanted' || !!row.data.condition;
      condition.options[0]!.disabled = condition.required;
      region.value = row.data.regionCell ?? ''; region.required = !!row.data.regionCell;
      amount.value = row.data.value?.amount ?? ''; removeValue.checked = false; updateValueControls();
      currency.textContent = `Currency: ${row.data.value?.currency ?? 'CAD'}. Enter the exact amount in minor units.`;
      barter.checked = row.data.barterOptIn; notes.value = row.data.privateNotes;
      ports.container.hidden = false; name.focus(); ports.container.scrollIntoView({ block: 'nearest' });
    },
    destroy() { active = false; clear(); ports.container.replaceChildren(); },
  };
}
