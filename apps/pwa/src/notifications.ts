import { inApp, preferences } from '../../../packages/notify/src/index.ts';
import { z } from '../../../packages/kernel/src/index.ts';
import type { ActionOptions } from './action-queue.ts';
import { confirmDestructive, type ConfirmRequest } from './confirm-dialog.ts';
import { t, tp, hasShellKey, formatWhen } from './ui-text.ts';
import { actionRow, node } from './ui-dom.ts';
import { UiError } from './ui-error.ts';

interface InboxPorts {
  readonly container: HTMLElement;
  command(name: string, input: unknown): Promise<unknown>;
  query(name: string, input: unknown): Promise<unknown>;
  action(fn: () => Promise<void>, options?: ActionOptions): Promise<void>;
  /** Defaults to the accessible in-page dialog; tests supply their own answer. */
  confirm?(request: ConfirmRequest): Promise<boolean>;
  message(text: string): void;
  synchronize(): Promise<void>;
}
const rowSchema = z.looseObject({ id: z.string(), revision: z.int().positive() })
  .transform(({ id, revision, ...data }) => ({ ...inApp.notificationRepo.schema.parse(data), id, revision }));
const pageSchema = z.object({ items: z.array(rowSchema), nextCursor: z.string().optional() });
const matrixSchema = z.object({ cells: z.array(z.looseObject({ id: z.string(), revision: z.int().positive() })
  .transform(({ id, revision, ...data }) => ({ ...preferences.preferenceRepo.schema.parse(data), id, revision }))) });

/** Local, text-only inbox. Nothing here requests browser permission or contacts a relay. */
export function mountNotifications(ports: InboxPorts) {
  let active = true;
  let generation = 0;
  let cursor: string | undefined;
  let nextCursor: string | undefined;
  let observedAt = new Date().toISOString();
  const history: (string | undefined)[] = [];
  const title = node('h2', t('inbox.title'));
  title.id = 'notifications-title';
  ports.container.setAttribute('aria-labelledby', title.id);
  const count = node('p'); count.id = 'notification-count'; count.setAttribute('role', 'status'); count.setAttribute('aria-live', 'polite');
  const filterLabel = node('label', t('inbox.show'));
  const filter = node('select'); filter.id = 'notification-filter';
  filterLabel.htmlFor = filter.id;
  for (const [value, text] of [['unread', t('inbox.unread')], ['all', t('inbox.all')]]) {
    const option = node('option', text); option.value = value!; filter.append(option);
  }
  const filterField = node('div'); filterField.append(filterLabel, filter);
  const list = node('div'); list.className = 'cards'; list.id = 'notification-list';
  const loading = node('p', t('shell.loading_records')); list.append(loading);
  function run(fn: () => Promise<void>, options?: ActionOptions): void {
    if (!active) return;
    void ports.action(async () => {
      // The vault may lock while this action waits behind another operation.
      if (!active) return;
      await fn();
    }, options);
  }
  function button(text: string, fn: () => Promise<void>, options?: ActionOptions) {
    const output = node('button', text); output.type = 'button';
    output.addEventListener('click', () => run(fn, options));
    return output;
  }
  const markAll = button(t('inbox.mark_all'), async () => {
    await ports.command('notify.notification.mark_all_read', { beforeTimestamp: observedAt });
    resetPage(); await refresh(); ports.message(t('inbox.marked_all'));
  });
  const previous = button(t('inbox.previous'), async () => {
    if (!history.length) return;
    const priorCursor = cursor;
    const nextPage = history.pop();
    cursor = nextPage;
    try { await refresh(); } catch (error) { history.push(nextPage); cursor = priorCursor; throw error; }
  }, { retry: true });
  const next = button(t('inbox.next'), async () => {
    if (!nextCursor) return;
    const priorCursor = cursor;
    history.push(priorCursor); cursor = nextCursor;
    try { await refresh(); } catch (error) { history.pop(); cursor = priorCursor; throw error; }
  }, { retry: true });
  const reload = button(t('inbox.refresh'), async () => { resetPage(); await ports.synchronize(); }, { retry: true });
  const actions = actionRow(markAll, previous, next, reload);
  const settings = node('form'); settings.setAttribute('aria-label', t('inbox.preferences_form'));
  const settingsTitle = node('h3', t('inbox.preferences'));
  type EditableCategory = 'cycles' | 'offers';
  interface CategoryControl {
    readonly category: EditableCategory;
    readonly checkbox: HTMLInputElement;
    revision: number;
    owner: string | undefined;
    draft: number;
    dirty: boolean;
  }
  function makeCategoryControl(category: EditableCategory, id: string, text: string): { label: HTMLLabelElement; control: CategoryControl } {
    const label = node('label', text); label.className = 'check';
    const checkbox = node('input'); checkbox.type = 'checkbox'; checkbox.id = id; label.prepend(checkbox);
    const control: CategoryControl = { category, checkbox, revision: 1, owner: undefined, draft: 0, dirty: false };
    checkbox.addEventListener('change', () => { control.draft++; control.dirty = true; });
    return { label, control };
  }
  const cycleItem = makeCategoryControl('cycles', 'notify-cycles', t('inbox.barter_updates'));
  const offerItem = makeCategoryControl('offers', 'notify-offers', t('inbox.offer_updates'));
  const editable: readonly CategoryControl[] = [cycleItem.control, offerItem.control];
  const anyDirty = () => editable.some(control => control.dirty);
  const securityLabel = node('label', t('inbox.security')); securityLabel.className = 'check';
  const security = node('input'); security.type = 'checkbox'; security.checked = true; security.disabled = true; securityLabel.prepend(security);
  const save = node('button', t('inbox.save')); save.type = 'submit';
  const reset = node('button', t('inbox.reset')); reset.type = 'button'; reset.className = 'secondary';
  reset.addEventListener('click', () => {
    if (!active) return;
    const snapshots = editable.map(control => ({ control, draft: control.draft, enabled: true }));
    void (ports.confirm ?? confirmDestructive)({ id: 'reset-notification-preferences', title: t('inbox.reset_title'),
      body: t('inbox.reset_body'), confirmLabel: t('inbox.reset_confirm'), trigger: reset }).then(confirmed => {
      if (!confirmed) return;
      run(async () => {
        const result = await ports.command('notify.preference.reset', { confirm: true });
        if (!active) return;
        acceptPreferenceReceipt(result, snapshots);
        resetPage(); await refresh(); preferenceMessage('reset');
      });
    });
  });
  settings.append(settingsTitle, cycleItem.label, offerItem.label, securityLabel, actionRow(save, reset));
  settings.addEventListener('submit', event => {
    event.preventDefault();
    const dirty = editable.filter(control => control.dirty);
    const chosen = dirty.length ? dirty : editable;
    const snapshots = chosen.map(control => ({ control, draft: control.draft, enabled: control.checkbox.checked }));
    run(async () => {
      const result = await ports.command('notify.preference.set', {
        cells: snapshots.map(({ control, enabled }) => ({ category: control.category, inApp: enabled, expectedRevision: control.revision })),
      });
      if (!active) return;
      acceptPreferenceReceipt(result, snapshots);
      resetPage(); await refresh(); preferenceMessage('saved');
    });
  });
  filter.addEventListener('change', () => run(async () => { resetPage(); await refresh(); }, { retry: true }));
  ports.container.replaceChildren(title, count,
    node('p', t('inbox.note')),
    filterField, list, actions, settings, node('p', t('inbox.expiry_note')));
  function resetPage() { cursor = undefined; history.length = 0; }
  function readCategory(cells: readonly z.output<typeof matrixSchema>['cells'][number][], category: EditableCategory) {
    const cell = cells.find(item => item.category === category);
    if (!cell) throw new UiError('inbox.read_failed');
    return cell;
  }
  function acceptPreferenceReceipt(
    input: unknown,
    expected: readonly { readonly control: CategoryControl; readonly draft: number; readonly enabled: boolean }[],
  ) {
    // The command committed even if the following list refresh fails.
    const cells = matrixSchema.parse(input).cells;
    const validated = expected.map(({ control, draft, enabled }) => {
      const cell = readCategory(cells, control.category);
      if (cell.id !== control.category || (control.owner !== undefined && cell.userDid !== control.owner)
        || cell.revision < control.revision || cell.inApp !== enabled) throw new UiError('inbox.mismatch');
      return { control, draft, cell };
    });
    for (const { control, draft, cell } of validated) {
      control.revision = cell.revision; control.owner = cell.userDid;
      if (draft === control.draft) { control.dirty = false; control.checkbox.checked = cell.inApp; }
    }
  }
  function preferenceMessage(action: 'saved' | 'reset') {
    if (active) ports.message(t(action === 'saved' ? (anyDirty() ? 'inbox.saved_newer' : 'inbox.saved') : (anyDirty() ? 'inbox.reset_newer' : 'inbox.reset_done')));
  }
  async function refresh() {
    try { await load(); } finally { loading.remove(); }
  }
  async function load() {
    const request = ++generation;
    const [pageInput, unreadInput, matrixInput] = await Promise.all([
      ports.query('notify.notification.list_mine', { status: filter.value, limit: 20, ...(cursor ? { cursor } : {}) }),
      ports.query('notify.notification.unread_count', {}),
      ports.query('notify.preference.get_matrix', {}),
    ]);
    if (!active || request !== generation) return;
    const page = pageSchema.parse(pageInput);
    const unread = z.object({ total: z.int().nonnegative() }).parse(unreadInput);
    const cells = matrixSchema.parse(matrixInput).cells;
    const found = editable.map(control => ({ control, cell: readCategory(cells, control.category) }));
    for (const { control, cell } of found) {
      control.revision = cell.revision; control.owner = cell.userDid;
      // Every domain command may refresh the inbox. Keep unsubmitted input until
      // its own save/reset succeeds without a newer change to the checkbox.
      if (!control.dirty) control.checkbox.checked = cell.inApp;
    }
    observedAt = new Date().toISOString();
    count.textContent = tp('inbox.count', unread.total);
    nextCursor = page.nextCursor;
    previous.hidden = history.length === 0; next.hidden = !nextCursor; markAll.hidden = unread.total === 0;
    list.replaceChildren();
    if (!page.items.length) list.append(node('p', t('inbox.empty')));
    for (const row of page.items) {
      const card = node('article'); card.className = 'card';
      const text = inApp.renderNotification(row, template => {
        if (template === 'notify.tpl.cycles.coordination_updated') return { title: t('inbox.cycle_title'), line: t('inbox.cycle_line') };
        const title = `${template.replace('notify.tpl.offers.', 'inbox.offer_')}_title`;
        const line = `${template.replace('notify.tpl.offers.', 'inbox.offer_')}_line`;
        return hasShellKey(title) && hasShellKey(line) ? { title: t(title), line: t(line) } : undefined;
      });
      card.append(node('h3', text.title), node('p', text.line), node('p', tp('inbox.updates', row.count, { state: t(row.status === 'unread' ? 'inbox.unread' : 'inbox.read') })));
      const time = node('time', formatWhen(row.updatedAt)); time.dateTime = row.updatedAt; card.append(time);
      if (row.ref?.type === 'cycle') {
        card.append(node('p', t('inbox.exchange', { id: row.ref.id })));
        const link = node('a', t('inbox.review')); link.href = '#barter'; card.append(link);
      }
      if (row.ref?.type === 'offer' || row.ref?.type === 'deal') { const link = node('a', t('market.title')); link.href = '#market'; card.append(link); }
      if (row.status === 'unread') card.append(button(t('inbox.mark_read'), async () => {
        await ports.command('notify.notification.mark_read', { notificationId: row.id, expectedRevision: row.revision });
        await refresh();
      }));
      list.append(card);
    }
  }
  return { refresh, destroy() { active = false; generation++; ports.container.replaceChildren(); } };
}
