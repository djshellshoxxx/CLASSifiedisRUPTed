import { afterEach, expect, it, vi } from 'vitest';
import { createActionQueue } from '../../apps/pwa/src/action-queue.ts';
import { mountNotifications } from '../../apps/pwa/src/notifications.ts';
import { createTestKernel } from '../../packages/kernel/src/testing/index.ts';
import { localNotificationDefinitions } from '../../packages/notify/src/index.ts';
import { NodeStub } from '../support/node-stub.ts';

// Only event wiring and lifetime are under test here; browser journeys cover the real DOM.

afterEach(() => vi.unstubAllGlobals());

function mount() {
  const nodes: NodeStub[] = [];
  vi.stubGlobal('document', { createElement(tag: string) { const node = new NodeStub(tag); nodes.push(node); return node; } });
  const queue = createActionQueue();
  const tasks: Promise<void>[] = [];
  const command = vi.fn(async (_name: string, _input: unknown): Promise<unknown> => undefined);
  const query = vi.fn(async (_name: string, _input: unknown): Promise<unknown> => undefined);
  const synchronize = vi.fn(async () => undefined);
  const message = vi.fn();
  const confirm = vi.fn(async (_request: unknown) => true);
  const container = new NodeStub('section');
  const inbox = mountNotifications({ container: container as unknown as HTMLElement, command, query, synchronize, message, confirm,
    action(fn) { const task = queue(fn); tasks.push(task); return task; },
  });
  return { inbox, nodes, queue, tasks, command, query, synchronize, message, confirm, container };
}

for (const control of ['button', 'preferences', 'filter'] as const) {
  it(`drops a queued ${control} action when its vault inbox is destroyed`, async () => {
    const f = mount();
    let release!: () => void;
    const wait = new Promise<void>(resolve => { release = resolve; });
    const blocking = f.queue(() => wait);
    const node = f.nodes.find(n => control === 'button' ? n.tag === 'button' && n.textContent === 'Mark all as read'
      : control === 'preferences' ? n.tag === 'form' : n.id === 'notification-filter')!;
    const event = control === 'button' ? 'click' : control === 'preferences' ? 'submit' : 'change';
    node.fire(event);
    expect(f.tasks).toHaveLength(1);
    f.inbox.destroy();
    release(); await blocking; await Promise.all(f.tasks);
    expect(f.command).not.toHaveBeenCalled();
    expect(f.query).not.toHaveBeenCalled();
    expect(f.synchronize).not.toHaveBeenCalled();
    expect(f.message).not.toHaveBeenCalled();
    expect(f.container.children).toEqual([]);
    node.fire(event);
    expect(f.tasks).toHaveLength(1);
  });
}

it('runs explicit delivery recovery while the inbox remains active', async () => {
  const f = mount();
  f.nodes.find(n => n.tag === 'button' && n.textContent === 'Refresh notifications')!.fire('click');
  await Promise.all(f.tasks);
  expect(f.synchronize).toHaveBeenCalledTimes(1);
  f.inbox.destroy();
});

async function preferencesFixture() {
  const k = createTestKernel();
  const actor = k.user();
  if (actor.kind !== 'user') throw new Error('Expected a local preference owner');
  k.registry.add(...localNotificationDefinitions({ localPrincipal: () => actor.id,
    isBlocked: () => false, isThreadMuted: () => false }).all);
  const f = mount();
  const dispatch = async (name: string, input: unknown) => {
    const result = await k.cmd(name, input, { actor });
    if (!result.ok) throw new Error(result.error.code);
    return result.value.value;
  };
  const query = async (name: string, input: unknown) => {
    const result = await k.ask(name, input, { actor });
    if (!result.ok) throw new Error(result.error.code);
    return result.value.value;
  };
  f.command.mockImplementation(dispatch); f.query.mockImplementation(query);
  f.nodes.find(node => node.id === 'notification-filter')!.value = 'unread';
  await f.inbox.refresh();
  const cycles = f.nodes.find(node => node.id === 'notify-cycles')!;
  return { ...f, dispatch, read: query, cycles, principal: actor.id,
    edit(enabled: boolean) { cycles.checked = enabled; cycles.fire('change'); },
    submit() { f.nodes.find(node => node.tag === 'form')!.fire('submit'); },
    // A confirmed reset is queued one microtask after the dialog answers.
    async flush() { await Promise.resolve(); return Promise.all(f.tasks.splice(0)); },
    async close() { f.inbox.destroy(); await k.storage.close(); },
  };
}

it('keeps an unsaved notification preference through an unrelated inbox refresh', async () => {
  const f = await preferencesFixture();
  try {
    expect(f.cycles.checked).toBe(true);
    f.edit(false); await f.inbox.refresh();
    expect(f.cycles.checked).toBe(false);
    f.submit(); await f.flush();
    expect(await f.query('notify.preference.get_matrix', {})).toMatchObject({
      cells: expect.arrayContaining([expect.objectContaining({ category: 'cycles', inApp: false, revision: 2 })]),
    });
  } finally { await f.close(); }
});

it('keeps a newer notification preference while its earlier save receipt is pending', async () => {
  const f = await preferencesFixture();
  let release!: () => void;
  const wait = new Promise<void>(resolve => { release = resolve; });
  let committed = false;
  f.command.mockImplementationOnce(async (name, input) => {
    const result = await f.dispatch(name, input); committed = true; await wait; return result;
  });
  try {
    f.edit(false); f.submit();
    await vi.waitFor(() => expect(committed).toBe(true));
    f.edit(true); release(); await f.flush();
    expect(f.cycles.checked).toBe(true);
    f.submit(); await f.flush();
    expect(f.command).toHaveBeenLastCalledWith('notify.preference.set', {
      cells: [{ category: 'cycles', inApp: true, expectedRevision: 2 }],
    });
    expect(await f.query('notify.preference.get_matrix', {})).toMatchObject({
      cells: expect.arrayContaining([expect.objectContaining({ category: 'cycles', inApp: true, revision: 3 })]),
    });
  } finally { release(); await f.close(); }
});

it('preserves a checkbox edit made after a background matrix read started', async () => {
  const f = await preferencesFixture();
  let release!: () => void;
  const wait = new Promise<void>(resolve => { release = resolve; });
  let reading = false;
  f.query.mockImplementation(async (name, input) => {
    const result = await f.read(name, input);
    if (name === 'notify.preference.get_matrix') { reading = true; await wait; }
    return result;
  });
  try {
    const pending = f.inbox.refresh();
    await vi.waitFor(() => expect(reading).toBe(true));
    f.edit(false); release(); await pending;
    expect(f.cycles.checked).toBe(false);
  } finally { release(); await f.close(); }
});

it('serializes captured notification preferences against their latest committed revision', async () => {
  const f = await preferencesFixture();
  try {
    f.edit(false); f.submit(); f.edit(true); f.submit(); await f.flush();
    expect(f.command).toHaveBeenNthCalledWith(1, 'notify.preference.set', { cells: [{ category: 'cycles', inApp: false, expectedRevision: 1 }] });
    expect(f.command).toHaveBeenNthCalledWith(2, 'notify.preference.set', { cells: [{ category: 'cycles', inApp: true, expectedRevision: 2 }] });
    expect(f.cycles.checked).toBe(true);
  } finally { await f.close(); }
});

it('preserves a cancelled reset draft and applies a confirmed reset without newer edits', async () => {
  const f = await preferencesFixture();
  f.confirm.mockResolvedValueOnce(false);
  const reset = f.nodes.find(node => node.textContent === 'Reset notification preferences to defaults')!;
  try {
    f.edit(false); reset.click(); await f.flush();
    expect(f.cycles.checked).toBe(false); expect(f.command).not.toHaveBeenCalled();
    reset.click(); await f.flush();
    expect(f.cycles.checked).toBe(true);
    expect(f.command).toHaveBeenCalledExactlyOnceWith('notify.preference.reset', { confirm: true });
  } finally { await f.close(); }
});

it('preserves newer changes during a confirmed reset and saves them at its committed revision', async () => {
  const f = await preferencesFixture();
  let release!: () => void;
  const wait = new Promise<void>(resolve => { release = resolve; });
  try {
    f.edit(false); f.submit(); await f.flush();
    let committed = false;
    f.command.mockImplementationOnce(async (name, input) => {
      const result = await f.dispatch(name, input); committed = true; await wait; return result;
    });
    f.nodes.find(node => node.textContent === 'Reset notification preferences to defaults')!.click();
    await vi.waitFor(() => expect(committed).toBe(true));
    f.edit(true); f.edit(false); release(); await f.flush();
    expect(f.cycles.checked).toBe(false);
    expect(f.message).toHaveBeenLastCalledWith('Local notification preferences reset. Newer preference changes are still unsaved.');
    f.submit(); await f.flush();
    expect(f.command).toHaveBeenLastCalledWith('notify.preference.set', { cells: [{ category: 'cycles', inApp: false, expectedRevision: 3 }] });
  } finally { release(); await f.close(); }
});

it('keeps the draft and old revision after a rejected preference command', async () => {
  const f = await preferencesFixture();
  try {
    f.command.mockRejectedValueOnce(new Error('CONFLICT_REVISION'));
    f.edit(false); f.submit(); await expect(f.flush()).rejects.toThrow('CONFLICT_REVISION');
    await f.inbox.refresh(); expect(f.cycles.checked).toBe(false);
    f.submit(); await f.flush();
    expect(f.command).toHaveBeenLastCalledWith('notify.preference.set', { cells: [{ category: 'cycles', inApp: false, expectedRevision: 1 }] });
  } finally { await f.close(); }
});

it('keeps the committed preference revision when the following inbox refresh fails', async () => {
  const f = await preferencesFixture();
  try {
    f.query.mockRejectedValueOnce(new Error('Inbox unavailable'));
    f.edit(false); f.submit(); await expect(f.flush()).rejects.toThrow('Inbox unavailable');
    expect(f.cycles.checked).toBe(false); expect(f.message).not.toHaveBeenCalled();
    f.edit(true); f.submit(); await f.flush();
    expect(f.command).toHaveBeenLastCalledWith('notify.preference.set', { cells: [{ category: 'cycles', inApp: true, expectedRevision: 2 }] });
    expect(f.cycles.checked).toBe(true);
  } finally { await f.close(); }
});

it('shows the committed reset value even when its following inbox refresh fails', async () => {
  const f = await preferencesFixture();
  try {
    f.edit(false); f.submit(); await f.flush();
    f.query.mockRejectedValueOnce(new Error('Inbox unavailable'));
    f.nodes.find(node => node.textContent === 'Reset notification preferences to defaults')!.click();
    await expect(f.flush()).rejects.toThrow('Inbox unavailable');
    expect(f.cycles.checked).toBe(true);
    f.edit(false); f.submit(); await f.flush();
    expect(f.command).toHaveBeenLastCalledWith('notify.preference.set', { cells: [{ category: 'cycles', inApp: false, expectedRevision: 3 }] });
  } finally { await f.close(); }
});

it.each([{ id: 'security' }, { userDid: 'did:key:other-owner' }, { revision: 0 }, { inApp: true }])(
  'rejects a mismatched preference receipt %j without discarding its draft', async invalid => {
    const f = await preferencesFixture();
    try {
      f.command.mockResolvedValueOnce({ cells: [{ id: 'cycles', revision: 2, userDid: f.principal,
        category: 'cycles', inApp: false, push: true, email: false, inAppLocked: false,
        defaultsVersion: 1, mirrorSeq: 0, updatedAtClaim: '2026-12-02T12:00:00.000Z', ...invalid }] });
      f.edit(false); f.submit(); await expect(f.flush()).rejects.toThrow();
      await f.inbox.refresh(); expect(f.cycles.checked).toBe(false);
      expect(f.message).not.toHaveBeenCalled();
      f.submit(); await f.flush();
      expect(f.command).toHaveBeenLastCalledWith('notify.preference.set', { cells: [{ category: 'cycles', inApp: false, expectedRevision: 1 }] });
    } finally { await f.close(); }
  },
);

it('ignores a preference receipt that completes after the inbox is destroyed', async () => {
  const f = await preferencesFixture();
  let release!: () => void;
  const wait = new Promise<void>(resolve => { release = resolve; });
  let committed = false;
  f.command.mockImplementationOnce(async (name, input) => {
    const result = await f.dispatch(name, input); committed = true; await wait; return result;
  });
  try {
    f.edit(false); f.submit(); await vi.waitFor(() => expect(committed).toBe(true));
    f.inbox.destroy(); f.query.mockClear(); release(); await f.flush();
    expect(f.query).not.toHaveBeenCalled(); expect(f.message).not.toHaveBeenCalled();
    expect(f.container.children).toEqual([]);
  } finally { release(); await f.close(); }
});

it('rejects a regressing preference receipt without rolling back the next expected revision', async () => {
  const f = await preferencesFixture();
  try {
    f.edit(false); f.submit(); await f.flush();
    f.command.mockResolvedValueOnce({ cells: [{ id: 'cycles', revision: 1, userDid: f.principal,
      category: 'cycles', inApp: true, push: true, email: false, inAppLocked: false,
      defaultsVersion: 1, mirrorSeq: 0, updatedAtClaim: '2026-12-02T12:00:00.000Z' }] });
    f.edit(true); f.submit(); await expect(f.flush()).rejects.toThrow('Saved notification preferences do not match the changes you submitted. Refresh notifications and check your preferences before trying again.');
    await f.inbox.refresh(); expect(f.cycles.checked).toBe(true);
    f.submit(); await f.flush();
    expect(f.command).toHaveBeenLastCalledWith('notify.preference.set', { cells: [{ category: 'cycles', inApp: true, expectedRevision: 2 }] });
  } finally { await f.close(); }
});

it('says how to recover when the preference list has no cycle setting', async () => {
  const f = await preferencesFixture();
  try {
    f.query.mockImplementation(async (name, input) => name === 'notify.preference.get_matrix' ? { cells: [] } : f.read(name, input));
    await expect(f.inbox.refresh()).rejects.toThrow('Notification preferences could not be read. Refresh notifications and try again.');
  } finally { await f.close(); }
});

it('saves and resets the offers notification preference independently of barter updates', async () => {
  const f = await preferencesFixture();
  const offers = f.nodes.find(node => node.id === 'notify-offers')!;
  const reset = f.nodes.find(node => node.textContent === 'Reset notification preferences to defaults')!;
  try {
    expect(offers.checked).toBe(true);
    offers.checked = false; offers.fire('change');
    await f.inbox.refresh();
    expect(offers.checked).toBe(false);
    f.submit(); await f.flush();
    expect(f.command).toHaveBeenLastCalledWith('notify.preference.set', {
      cells: [{ category: 'offers', inApp: false, expectedRevision: 1 }],
    });
    expect(await f.query('notify.preference.get_matrix', {})).toMatchObject({
      cells: expect.arrayContaining([
        expect.objectContaining({ category: 'offers', inApp: false, revision: 2 }),
        expect.objectContaining({ category: 'cycles', inApp: true, revision: 1 }),
      ]),
    });
    reset.click(); await f.flush();
    expect(offers.checked).toBe(true);
    expect(f.cycles.checked).toBe(true);
  } finally { await f.close(); }
});

it('submits both cycles and offers atomically when both categories changed', async () => {
  const f = await preferencesFixture();
  const offers = f.nodes.find(node => node.id === 'notify-offers')!;
  try {
    f.edit(false);
    offers.checked = false; offers.fire('change');
    f.submit(); await f.flush();
    expect(f.command).toHaveBeenLastCalledWith('notify.preference.set', {
      cells: [
        { category: 'cycles', inApp: false, expectedRevision: 1 },
        { category: 'offers', inApp: false, expectedRevision: 1 },
      ],
    });
    expect(f.cycles.checked).toBe(false);
    expect(offers.checked).toBe(false);
  } finally { await f.close(); }
});
