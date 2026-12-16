import { inApp, preferences } from '../../../packages/notify/src/index.ts';
import { z } from '../../../packages/kernel/src/index.ts';

interface InboxPorts {
  readonly container: HTMLElement;
  command(name: string, input: unknown): Promise<unknown>;
  query(name: string, input: unknown): Promise<unknown>;
  action(fn: () => Promise<void>): Promise<void>;
  message(text: string): void;
  synchronize(): Promise<void>;
}
const rowSchema = z.looseObject({ id: z.string(), revision: z.int().positive() })
  .transform(({ id, revision, ...data }) => ({ ...inApp.notificationRepo.schema.parse(data), id, revision }));
const pageSchema = z.object({ items: z.array(rowSchema), nextCursor: z.string().optional() });
const matrixSchema = z.object({ cells: z.array(z.looseObject({ id: z.string(), revision: z.int().positive() })
  .transform(({ id, revision, ...data }) => ({ ...preferences.preferenceRepo.schema.parse(data), id, revision }))) });

function node<K extends keyof HTMLElementTagNameMap>(tag: K, text?: string): HTMLElementTagNameMap[K] {
  const result = document.createElement(tag);
  if (text !== undefined) result.textContent = text;
  return result;
}

/** Local, text-only inbox. Nothing here requests browser permission or contacts a relay. */
export function mountNotifications(ports: InboxPorts) {
  let active = true;
  let generation = 0;
  let cursor: string | undefined;
  let nextCursor: string | undefined;
  let observedAt = new Date().toISOString();
  const history: (string | undefined)[] = [];
  const title = node('h2', 'Notifications');
  title.id = 'notifications-title';
  ports.container.setAttribute('aria-labelledby', title.id);
  const count = node('p'); count.id = 'notification-count'; count.setAttribute('role', 'status'); count.setAttribute('aria-live', 'polite');
  const filterLabel = node('label', 'Show notifications');
  const filter = node('select'); filter.id = 'notification-filter';
  filterLabel.htmlFor = filter.id;
  for (const [value, text] of [['unread', 'Unread'], ['all', 'All notifications']]) {
    const option = node('option', text); option.value = value!; filter.append(option);
  }
  const filterField = node('div'); filterField.append(filterLabel, filter);
  const list = node('div'); list.className = 'cards'; list.id = 'notification-list';
  const actions = node('div'); actions.className = 'actions';
  function run(fn: () => Promise<void>): void {
    if (!active) return;
    void ports.action(async () => {
      // The vault may lock while this action waits behind another operation.
      if (!active) return;
      await fn();
    });
  }
  function button(text: string, fn: () => Promise<void>) {
    const output = node('button', text); output.type = 'button';
    output.addEventListener('click', () => run(fn));
    return output;
  }
  const markAll = button('Mark all as read', async () => {
    await ports.command('notify.notification.mark_all_read', { beforeTimestamp: observedAt });
    resetPage(); await refresh(); ports.message('Notifications marked as read.');
  });
  const previous = button('Previous notifications', async () => {
    if (!history.length) return;
    const priorCursor = cursor;
    const nextPage = history.pop();
    cursor = nextPage;
    try { await refresh(); } catch (error) { history.push(nextPage); cursor = priorCursor; throw error; }
  });
  const next = button('Next notifications', async () => {
    if (!nextCursor) return;
    const priorCursor = cursor;
    history.push(priorCursor); cursor = nextCursor;
    try { await refresh(); } catch (error) { history.pop(); cursor = priorCursor; throw error; }
  });
  const reload = button('Refresh notifications', async () => { resetPage(); await ports.synchronize(); });
  actions.append(markAll, previous, next, reload);
  const settings = node('form'); settings.setAttribute('aria-label', 'Notification preferences');
  const settingsTitle = node('h3', 'Local preferences');
  const cycleLabel = node('label', 'Barter updates'); cycleLabel.className = 'check';
  const cycles = node('input'); cycles.type = 'checkbox'; cycles.id = 'notify-cycles'; cycleLabel.prepend(cycles);
  let preferenceDraft = 0;
  let preferenceDirty = false;
  cycles.addEventListener('change', () => { preferenceDraft++; preferenceDirty = true; });
  const securityLabel = node('label', 'Security notifications (always enabled)'); securityLabel.className = 'check';
  const security = node('input'); security.type = 'checkbox'; security.checked = true; security.disabled = true; securityLabel.prepend(security);
  const save = node('button', 'Save notification preferences'); save.type = 'submit';
  const reset = node('button', 'Reset notification preferences to defaults'); reset.type = 'button';
  reset.addEventListener('click', () => {
    if (!active || !confirm('Reset local notification preferences to defaults? No external delivery will be enabled.')) return;
    const draft = preferenceDraft;
    run(async () => {
      const result = await ports.command('notify.preference.reset', { confirm: true });
      if (!active) return;
      acceptPreferenceReceipt(result, draft, true);
      resetPage(); await refresh(); preferenceMessage('reset');
    });
  });
  settings.append(settingsTitle, cycleLabel, securityLabel, save, reset);
  let cycleRevision = 1;
  let cycleOwner: string | undefined;
  settings.addEventListener('submit', event => {
    event.preventDefault();
    const enabled = cycles.checked;
    const draft = preferenceDraft;
    run(async () => {
      const result = await ports.command('notify.preference.set', { cells: [{ category: 'cycles', inApp: enabled, expectedRevision: cycleRevision }] });
      if (!active) return;
      acceptPreferenceReceipt(result, draft, enabled);
      resetPage(); await refresh(); preferenceMessage('saved');
    });
  });
  filter.addEventListener('change', () => run(async () => { resetPage(); await refresh(); }));
  ports.container.replaceChildren(title, count,
    node('p', 'Updates come from signed barter evidence accepted by this vault. Review the current exchange before acting. No push or email is sent.'),
    filterField, list, actions, settings, node('p', 'Notifications expire after 30 days. Turning off barter updates removes unread barter notifications.'));
  function resetPage() { cursor = undefined; history.length = 0; }
  function readCycle(input: unknown) {
    const cycle = matrixSchema.parse(input).cells.find(cell => cell.category === 'cycles');
    if (!cycle) throw new Error('Notification preferences could not be read. Refresh notifications and try again.');
    return cycle;
  }
  function acceptPreferenceReceipt(input: unknown, draft: number, enabled: boolean) {
    // The command committed even if the following list refresh fails.
    const cycle = readCycle(input);
    if (cycle.id !== 'cycles' || (cycleOwner !== undefined && cycle.userDid !== cycleOwner)
      || cycle.revision < cycleRevision || cycle.inApp !== enabled) throw new Error('Saved notification preferences do not match the changes you submitted. Refresh notifications and check your preferences before trying again.');
    cycleRevision = cycle.revision; cycleOwner = cycle.userDid;
    if (draft === preferenceDraft) { preferenceDirty = false; cycles.checked = cycle.inApp; }
  }
  function preferenceMessage(action: 'saved' | 'reset') {
    if (active) ports.message(`Local notification preferences ${action}.${preferenceDirty ? ' Newer preference changes are still unsaved.' : ''}`);
  }
  async function refresh() {
    const request = ++generation;
    const [pageInput, unreadInput, matrixInput] = await Promise.all([
      ports.query('notify.notification.list_mine', { status: filter.value, limit: 20, ...(cursor ? { cursor } : {}) }),
      ports.query('notify.notification.unread_count', {}),
      ports.query('notify.preference.get_matrix', {}),
    ]);
    if (!active || request !== generation) return;
    const page = pageSchema.parse(pageInput);
    const unread = z.object({ total: z.int().nonnegative() }).parse(unreadInput);
    const cycle = readCycle(matrixInput);
    cycleRevision = cycle.revision; cycleOwner = cycle.userDid;
    // Every domain command may refresh the inbox. Keep unsubmitted input until
    // its own save/reset succeeds without a newer change to the checkbox.
    if (!preferenceDirty) cycles.checked = cycle.inApp;
    observedAt = new Date().toISOString();
    count.textContent = `${unread.total} unread notification${unread.total === 1 ? '' : 's'}.`;
    nextCursor = page.nextCursor;
    previous.hidden = history.length === 0; next.hidden = !nextCursor; markAll.hidden = unread.total === 0;
    list.replaceChildren();
    if (!page.items.length) list.append(node('p', 'No notifications in this view.'));
    for (const row of page.items) {
      const card = node('article'); card.className = 'card';
      const text = inApp.renderNotification(row, template => template === 'notify.tpl.cycles.coordination_updated'
        ? { title: 'Barter coordination updated', line: 'A peer’s signed proposal, reservation, consent or withdrawal was accepted locally. Review barter coordination for its current state.' }
        : undefined);
      card.append(node('h3', text.title), node('p', text.line), node('p', `${row.status === 'unread' ? 'Unread' : 'Read'} · ${row.count} update${row.count === 1 ? '' : 's'}`));
      const time = node('time', new Date(row.updatedAt).toLocaleString()); time.dateTime = row.updatedAt; card.append(time);
      if (row.ref?.type === 'cycle') {
        card.append(node('p', `Exchange: ${row.ref.id}`));
        const link = node('a', 'Review barter coordination'); link.href = '#barter'; card.append(link);
      }
      if (row.status === 'unread') card.append(button('Mark as read', async () => {
        await ports.command('notify.notification.mark_read', { notificationId: row.id, expectedRevision: row.revision });
        await refresh();
      }));
      list.append(card);
    }
  }
  return { refresh, destroy() { active = false; generation++; ports.container.replaceChildren(); } };
}
