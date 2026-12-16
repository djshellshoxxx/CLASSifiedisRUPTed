import { afterEach, expect, it, vi } from 'vitest';
import { uuidv7 } from '../../packages/kernel/src/index.ts';
import { createTestKernel } from '../../packages/kernel/src/testing/index.ts';
import { bazaarDefinitions } from '../../packages/bazaar/src/index.ts';
import { listingEditInput, mountListingEditor, type EditableListing } from '../../apps/pwa/src/listing-editor.ts';
import { NodeStub } from '../support/node-stub.ts';

const row: EditableListing = { id: 'listing', revision: 7, data: { title: 'Original', description: 'Original text', ownerId: 'did:key:owner', kind: 'sell',
  status: 'unpublished', onHand: 1, condition: 'good', categoryId: uuidv7().parse('0195aaaa-0000-7000-8000-000000000001'), tags: ['Music'], locale: 'fr-CA', regionCell: 'c2b2', barterOptIn: false,
  privateNotes: 'Private detail', value: { currency: 'EUR', amount: '900719925474099301' } } };
function form() {
  const data = new FormData();
  for (const [key, value] of Object.entries({ title: 'Edited', description: 'Updated public text', condition: 'fair', region: 'c2b2q', amount: '900719925474099302', notes: 'Private edit', barter: 'on' })) data.set(key, value);
  return data;
}
it('preserves exact currency amounts, revision, tags and locale without copying derived ownership fields', () => {
  const input = listingEditInput(row, form());
  expect(input).toEqual({ listingId: 'listing', expectedRevision: 7, title: 'Edited', description: 'Updated public text', condition: 'fair', regionCell: 'c2b2q',
    value: { currency: 'EUR', amount: '900719925474099302' }, privateNotes: 'Private edit', barterOptIn: true, categoryId: row.data.categoryId, tags: ['Music'], locale: 'fr-CA' });
  expect(row.data.value?.amount).toBe('900719925474099301');
});
it('rejects missing, negative, rounded or formatted monetary input', () => {
  for (const amount of ['', '-1', '1.5', '1e3', '1,000', '00', 'Infinity']) {
    const data = form(); data.set('amount', amount);
    expect(() => listingEditInput(row, data)).toThrow();
  }
});

it('edits a wanted draft without forcing disclosure of absent optional fields', () => {
  const { condition: _condition, value: _value, regionCell: _region, ...data } = row.data;
  const draft = { ...row, data: { ...data, status: 'draft' as const, kind: 'wanted' as const } };
  const input = form(); input.set('amount', ''); input.set('region', ''); input.set('condition', '');
  const edit = listingEditInput(draft, input);
  expect(edit.title).toBe('Edited');
  expect(edit).not.toHaveProperty('regionCell');
  expect(edit).not.toHaveProperty('value');
  expect(edit).not.toHaveProperty('condition');
  for (const name of ['region', 'condition']) {
    const missing = form(); missing.set(name, '');
    expect(() => listingEditInput(row, missing)).toThrow();
  }
});

it('requires explicit removal and never sends a replacement amount with the removal signal', () => {
  const data = form(); data.set('remove-value', 'on');
  const input = listingEditInput(row, data);
  expect(input).toHaveProperty('removeValue', true);
  expect(input).not.toHaveProperty('value');
  expect(row.data.value).toEqual({ currency: 'EUR', amount: '900719925474099301' });
  data.delete('amount');
  expect(listingEditInput(row, data)).toHaveProperty('removeValue', true);
  data.delete('remove-value');
  expect(() => listingEditInput(row, data)).toThrow('Enter the declared value');
});

it('treats zero as an exact replacement value, not a request to remove it', () => {
  const data = form(); data.set('amount', '0');
  const input = listingEditInput(row, data);
  expect(input).toHaveProperty('value', { currency: 'EUR', amount: '0' });
  expect(input).not.toHaveProperty('removeValue');
});

class EditorNode extends NodeStub {
  name = ''; required = false;
  get options() { return this.children as EditorNode[]; }
  override prepend(...children: unknown[]) {
    super.prepend(...children);
    for (const child of children) if (child instanceof NodeStub) child.parent = this;
  }
  focus() {}
  scrollIntoView() {}
  *descendants(): Generator<EditorNode> {
    for (const child of this.children) if (child instanceof EditorNode) { yield child; yield* child.descendants(); }
  }
  reset() { for (const child of this.descendants()) { child.value = ''; child.checked = false; } }
}
const NativeFormData = FormData;
afterEach(() => vi.unstubAllGlobals());

function mount(initial: EditableListing = row) {
  const nodes: EditorNode[] = [];
  vi.stubGlobal('document', { createElement: (tag: string) => { const node = new EditorNode(tag); nodes.push(node); return node; } });
  vi.stubGlobal('FormData', class extends NativeFormData {
    constructor(element?: EditorNode) {
      super();
      if (element) for (const node of element.descendants()) {
        if (!node.name || node.disabled) continue;
        if (node.type === 'checkbox') { if (node.checked) this.set(node.name, 'on'); }
        else this.set(node.name, node.value);
      }
    }
  });
  const container = new EditorNode('section');
  const queued: Array<() => Promise<void>> = [];
  const command = vi.fn(async (_name: string, input: unknown) => {
    const edit = input as ReturnType<typeof listingEditInput>;
    const { listingId, expectedRevision, removeValue, ...fields } = { ...edit, removeValue: 'removeValue' in edit && edit.removeValue };
    const data = { ...initial.data, ...fields };
    if (removeValue) delete data.value;
    return { id: listingId, revision: expectedRevision + 1, data };
  });
  const saved = vi.fn(async () => undefined);
  const message = vi.fn();
  const ui = mountListingEditor({ container: container as unknown as HTMLElement, command, saved, message,
    action: async fn => { queued.push(fn); },
  });
  const field = (name: string) => nodes.find(node => node.name === name)!;
  const button = (label: string) => nodes.find(node => node.tag === 'button' && node.textContent === label)!;
  const submit = () => nodes.find(node => node.tag === 'form')!.fire('submit');
  const flush = async () => { for (const task of queued.splice(0)) await task(); };
  return { ui, nodes, container, command, saved, message, field, button, submit, flush };
}

it('lets the owner undo removal, cancel and reopen without losing the exact entered value', async () => {
  const f = mount(); f.ui.open(row);
  const remove = f.field('remove-value'); const amount = f.field('amount');
  expect(remove.checked).toBe(false); expect(amount.disabled).toBe(false); expect(amount.required).toBe(true);
  amount.value = '900719925474099302';
  remove.checked = true; remove.fire('change');
  expect(amount.disabled).toBe(true); expect(amount.required).toBe(false);
  expect(amount.value).toBe('900719925474099302');
  remove.checked = false; remove.fire('change');
  expect(amount.disabled).toBe(false); expect(amount.required).toBe(true);
  expect(amount.value).toBe('900719925474099302');
  remove.checked = true; remove.fire('change'); f.button('Cancel editing').click();
  expect(f.container.hidden).toBe(true); expect(f.command).not.toHaveBeenCalled();
  f.ui.open(row);
  expect(remove.checked).toBe(false); expect(amount.disabled).toBe(false);
  expect(amount.value).toBe('900719925474099301');
  expect(f.nodes.some(node => node.textContent.includes('Sale listings require a declared value before publication.'))).toBe(true);
  f.ui.destroy();
});

it('submits explicit removal once, and resets the control when opening a listing without a value', async () => {
  const f = mount(); f.ui.open(row);
  const remove = f.field('remove-value'); remove.checked = true; remove.fire('change');
  f.submit(); await f.flush();
  expect(f.command).toHaveBeenCalledExactlyOnceWith('bazaar.listing.edit', expect.objectContaining({ listingId: row.id, expectedRevision: 7, removeValue: true }));
  expect(f.command.mock.calls[0]![1]).not.toHaveProperty('value');
  expect(f.saved).toHaveBeenCalledOnce(); expect(f.container.hidden).toBe(true);
  const { value: _value, ...data } = row.data;
  f.ui.open({ ...row, data: { ...data, kind: 'wanted' } });
  expect(remove.checked).toBe(false); expect(remove.parent?.hidden).toBe(true);
  expect(f.field('amount').disabled).toBe(false); expect(f.field('amount').required).toBe(false);
  f.ui.destroy();
});

it.each(['cancel', 'lock'] as const)('discards queued removal after %s instead of issuing a stale command', async action => {
  const f = mount(); f.ui.open(row);
  const remove = f.field('remove-value'); remove.checked = true; remove.fire('change'); f.submit();
  if (action === 'cancel') { f.button('Cancel editing').click(); f.ui.open(row); }
  else f.ui.destroy();
  await f.flush();
  expect(f.command).not.toHaveBeenCalled(); expect(f.saved).not.toHaveBeenCalled(); expect(f.message).not.toHaveBeenCalled();
  if (action === 'lock') expect(f.container.children).toEqual([]);
  else { expect(remove.checked).toBe(false); f.ui.destroy(); }
});

it.each(['edit', 'remove value'] as const)('keeps newer listing inputs during an in-flight %s and saves them against the committed revision', async action => {
  const f = mount(); f.ui.open(row);
  f.field('title').value = 'Submitted bicycle';
  if (action === 'remove value') { f.field('remove-value').checked = true; f.field('remove-value').fire('change'); }
  let finish!: (value: EditableListing) => void;
  f.command.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
  f.submit(); const pending = f.flush();
  await vi.waitFor(() => expect(f.command).toHaveBeenCalledOnce());
  f.field('title').value = 'Newer unsaved bicycle';
  f.field('notes').value = 'Newer private note';
  f.field('remove-value').checked = false; f.field('remove-value').fire('change');
  f.field('amount').value = '900719925474099303';
  const committed = { ...row.data, title: 'Submitted bicycle' };
  if (action === 'remove value') delete committed.value;
  finish({ id: row.id, revision: 8, data: committed }); await pending;

  expect(f.container.hidden).toBe(false);
  expect(f.field('title').value).toBe('Newer unsaved bicycle');
  expect(f.field('notes').value).toBe('Newer private note');
  expect(f.field('amount').value).toBe('900719925474099303');
  expect(f.message).toHaveBeenLastCalledWith('Submitted listing changes saved locally. Newer edits are still unsaved.');
  expect(f.command.mock.calls[0]![1]).toMatchObject({ title: 'Submitted bicycle', expectedRevision: 7 });
  f.submit(); await f.flush();
  expect(f.command).toHaveBeenLastCalledWith('bazaar.listing.edit', expect.objectContaining({
    title: 'Newer unsaved bicycle', privateNotes: 'Newer private note', expectedRevision: 8,
    value: { currency: 'EUR', amount: '900719925474099303' },
  }));
  expect(f.container.hidden).toBe(true); expect(f.saved).toHaveBeenCalledTimes(2);
  f.ui.destroy();
});

it('keeps listing edits made while the saved-list refresh is pending', async () => {
  const f = mount(); f.ui.open(row);
  f.field('title').value = 'Submitted bicycle';
  let refreshed!: () => void;
  f.saved.mockImplementationOnce(() => new Promise(resolve => { refreshed = () => resolve(undefined); }));
  f.submit(); const pending = f.flush();
  await vi.waitFor(() => expect(f.saved).toHaveBeenCalledOnce());
  f.field('title').value = 'Typed during refresh';
  refreshed(); await pending;
  expect(f.container.hidden).toBe(false);
  expect(f.field('title').value).toBe('Typed during refresh');
  f.submit(); await f.flush();
  expect(f.command).toHaveBeenLastCalledWith('bazaar.listing.edit', expect.objectContaining({ title: 'Typed during refresh', expectedRevision: 8 }));
  f.ui.destroy();
});

it('serializes separately submitted listing edits without dropping the later draft or reusing its old revision', async () => {
  const f = mount(); f.ui.open(row);
  f.field('title').value = 'First submitted bicycle'; f.submit();
  f.field('title').value = 'Second submitted bicycle'; f.submit();
  await f.flush();
  expect(f.command).toHaveBeenCalledTimes(2);
  expect(f.command).toHaveBeenNthCalledWith(1, 'bazaar.listing.edit', expect.objectContaining({ title: 'First submitted bicycle', expectedRevision: 7 }));
  expect(f.command).toHaveBeenNthCalledWith(2, 'bazaar.listing.edit', expect.objectContaining({ title: 'Second submitted bicycle', expectedRevision: 8 }));
  expect(f.container.hidden).toBe(true);
  f.ui.destroy();
});

it.each(['command', 'refresh'] as const)('keeps an accepted later save when visible inputs return to an earlier pending %s snapshot', async phase => {
  const f = mount(); f.ui.open(row);
  let complete!: () => void;
  if (phase === 'command') f.command.mockImplementationOnce(() => new Promise(resolve => {
    complete = () => resolve({ ...row, revision: 8, data: { ...row.data, title: 'First bicycle' } });
  }));
  else f.saved.mockImplementationOnce(() => new Promise(resolve => { complete = () => resolve(undefined); }));
  f.field('title').value = 'First bicycle'; f.submit(); const pending = f.flush();
  await vi.waitFor(() => expect(phase === 'command' ? f.command : f.saved).toHaveBeenCalledOnce());
  f.field('title').value = 'Second bicycle'; f.submit();
  f.field('title').value = 'First bicycle';
  complete(); await pending; await f.flush();
  expect(f.command).toHaveBeenCalledTimes(2);
  expect(f.command).toHaveBeenLastCalledWith('bazaar.listing.edit', expect.objectContaining({ title: 'Second bicycle', expectedRevision: 8 }));
  expect(f.field('title').value).toBe('First bicycle'); expect(f.container.hidden).toBe(false);
  f.submit(); await f.flush();
  expect(f.command).toHaveBeenLastCalledWith('bazaar.listing.edit', expect.objectContaining({ title: 'First bicycle', expectedRevision: 9 }));
  expect(f.container.hidden).toBe(true);
  f.ui.destroy();
});

it('requires explicit removal if a newer draft clears the amount while its first declared value is being saved', async () => {
  const { value: _value, ...data } = row.data;
  const optional = { ...row, data: { ...data, kind: 'wanted' as const } };
  const f = mount(optional); f.ui.open(optional);
  let complete!: () => void;
  f.command.mockImplementationOnce(() => new Promise(resolve => {
    complete = () => resolve({ ...optional, revision: 8, data: { ...optional.data, value: { amount: '50', currency: 'CAD' } } });
  }));
  f.field('amount').value = '50'; f.submit(); const pending = f.flush();
  await vi.waitFor(() => expect(f.command).toHaveBeenCalledOnce());
  f.field('amount').value = ''; complete(); await pending;
  expect(f.container.hidden).toBe(false); expect(f.field('amount').required).toBe(true);
  expect(f.field('remove-value').parent?.hidden).toBe(false);
  f.submit(); await expect(f.flush()).rejects.toThrow('Enter the declared value');
  expect(f.command).toHaveBeenCalledOnce();
  f.field('remove-value').checked = true; f.field('remove-value').fire('change');
  f.submit(); await f.flush();
  expect(f.command).toHaveBeenLastCalledWith('bazaar.listing.edit', expect.objectContaining({ expectedRevision: 8, removeValue: true }));
  expect(f.command.mock.calls[1]![1]).not.toHaveProperty('value');
  f.ui.destroy();
});

it.each(['command', 'refresh'] as const)('ignores a late %s result after the editor is destroyed', async phase => {
  const f = mount(); f.ui.open(row);
  let complete!: () => void;
  if (phase === 'command') f.command.mockImplementationOnce(() => new Promise(resolve => { complete = () => resolve({ ...row, revision: 8 }); }));
  else f.saved.mockImplementationOnce(() => new Promise(resolve => { complete = () => resolve(undefined); }));
  f.submit(); const pending = f.flush();
  await vi.waitFor(() => expect(phase === 'command' ? f.command : f.saved).toHaveBeenCalledOnce());
  f.ui.destroy(); complete(); await pending;
  expect(f.container.children).toEqual([]); expect(f.message).not.toHaveBeenCalled();
  expect(f.saved).toHaveBeenCalledTimes(phase === 'command' ? 0 : 1);
});

it('preserves the draft and revision after a rejected or mismatched save receipt', async () => {
  const f = mount(); f.ui.open(row); f.field('title').value = 'Keep this draft';
  f.command.mockRejectedValueOnce(new Error('CONFLICT_REVISION'));
  f.submit(); await expect(f.flush()).rejects.toThrow('CONFLICT_REVISION');
  f.command.mockResolvedValueOnce({ ...row, id: 'another-listing', revision: 8 });
  f.submit(); await expect(f.flush()).rejects.toThrow('The saved listing does not match what you submitted, so the change was not confirmed. Reload your listings and check this listing before trying again.');
  expect(f.field('title').value).toBe('Keep this draft'); expect(f.container.hidden).toBe(false);
  expect(f.saved).not.toHaveBeenCalled(); expect(f.message).not.toHaveBeenCalled();
  f.submit(); await f.flush();
  expect(f.command).toHaveBeenLastCalledWith('bazaar.listing.edit', expect.objectContaining({ title: 'Keep this draft', expectedRevision: 7 }));
  f.ui.destroy();
});

it('retains the confirmed new revision when refreshing the listing fails after a successful save', async () => {
  const f = mount(); f.ui.open(row); f.field('title').value = 'Committed bicycle';
  f.saved.mockRejectedValueOnce(new Error('List refresh unavailable'));
  f.submit(); await expect(f.flush()).rejects.toThrow('List refresh unavailable');
  expect(f.field('title').value).toBe('Committed bicycle'); expect(f.container.hidden).toBe(false);
  expect(f.message).not.toHaveBeenCalled();
  f.field('title').value = 'Next local edit'; f.submit(); await f.flush();
  expect(f.command).toHaveBeenLastCalledWith('bazaar.listing.edit', expect.objectContaining({ title: 'Next local edit', expectedRevision: 8 }));
  expect(f.container.hidden).toBe(true);
  f.ui.destroy();
});

it('continues through real listing command receipts while preserving a newer exact-value draft', async () => {
  const k = createTestKernel();
  const actor = k.user();
  const signing = vi.fn(async (): Promise<never> => { throw new Error('Draft editing must not sign or publish'); });
  k.registry.add(...bazaarDefinitions({ categoryAllowed: () => true, signProjection: signing, verifyProjection: signing }).all);
  const { ownerId: _owner, status: _status, onHand: _onHand, ...fields } = row.data;
  const created = await k.cmd('bazaar.listing.create', { listingId: k.ids.next(), ...fields }, { actor });
  if (!created.ok) throw new Error(created.error.code);
  const draft = created.value.value as EditableListing;
  const f = mount(draft); f.ui.open(draft);
  let complete!: () => void;
  let committed = false;
  const gate = new Promise<void>(resolve => { complete = resolve; });
  f.command.mockImplementation(async (name, input) => {
    const result = await k.cmd(name, input, { actor });
    if (!result.ok) throw new Error(result.error.code);
    if (!committed) { committed = true; await gate; }
    return result.value.value as EditableListing;
  });
  try {
    f.field('title').value = 'First saved bicycle'; f.submit(); const pending = f.flush();
    await vi.waitFor(() => expect(committed).toBe(true));
    f.field('title').value = 'Second saved bicycle'; f.field('amount').value = '900719925474099303';
    complete(); await pending;
    expect(f.container.hidden).toBe(false);
    f.submit(); await f.flush();
    const stored = await k.ask('bazaar.listing.get', { listingId: draft.id }, { actor });
    expect(stored.ok && stored.value.value).toMatchObject({ revision: 3, data: {
      status: 'draft', title: 'Second saved bicycle', privateNotes: row.data.privateNotes,
      value: { currency: 'EUR', amount: '900719925474099303' },
    } });
    expect(k.events.filter(event => event.type === 'bazaar.listing.changed')).toHaveLength(3);
    expect(signing).not.toHaveBeenCalled(); expect(f.container.hidden).toBe(true);
  } finally { complete(); f.ui.destroy(); await k.storage.close(); }
});
