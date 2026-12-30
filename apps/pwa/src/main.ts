import type * as Domain from './domain.ts';
import { bindActionsToSession, createActionQueue, type ActionOptions } from './action-queue.ts';
import { applyShellStrings, formatDaysAgo, formatWhen, label, setShellLocale, t, tp } from './ui-text.ts';
import { describeError, refusedError, UiError } from './ui-error.ts';
import { confirmDestructive, dismissConfirmations } from './confirm-dialog.ts';
import { mountPassphraseToggles } from './passphrase-reveal.ts';
import { publishRecallWarning } from './publish-warning.ts';
import { whileLoading } from './loading.ts';
import { actionRow, clearFileInput, node } from './ui-dom.ts';
import type { MoneyValue } from '../../../packages/i18n/src/index.ts';
import type { Bus, OutboxDispatcher } from '../../../packages/kernel/src/index.ts';
import type { UnlockedVault } from '../../../packages/vault/src/index.ts';
import type { RetainedListing } from '../../../packages/discovery/src/index.ts';
import { applyA11yTokens, bindSkipLink, observeVisualViewport, setMotionPreference, useRouteFocus } from './a11y/keyboard/index.ts';

// OBS-5: these arrive with the first unlock or restore (see domain.ts). Nothing may use them before loadDomain().
let {
  productionBackupCodecs, describeBackupCoverage, describeAttachmentCoverage, readBackupInspection, protectVaultSession, runForSession,
  defaultPeerSearch, parsePeerSearch, createBarterRuntime, mountBarter, createMarketRuntime, mountMarket, mountNotifications,
  drainNotificationDelivery, readJsonFile, listingHistory, listingClosure, createListingMaintenance, mountListingEditor, mountLocationPreferences,
  mountBlindMatch, createLocalCandidateLoader, localNotificationDefinitions, actorFor, createAppBus, createOutboxDispatcher,
  createSystemClock, createUuidV7Generator, z, openVault, signEnvelope, verifyEnvelope, MAX_ENVELOPE_BYTES, bazaarDefinitions,
  listingSchema, archiveRecordRepo, discoveryDefinitions, locationDefinitions, maintenanceDefinitions, listingListDefinitions, createHourlyPublicUuidV7,
  formatExactMoney, readBackupAge, recordBackup
} = {} as typeof Domain;
async function loadDomain(): Promise<void> {
  let domain: typeof Domain;
  try { domain = await import('./domain.ts'); }
  catch { throw new UiError('error.app_part_unavailable'); }
  ({
    productionBackupCodecs, describeBackupCoverage, describeAttachmentCoverage, readBackupInspection, protectVaultSession, runForSession,
    defaultPeerSearch, parsePeerSearch, createBarterRuntime, mountBarter, createMarketRuntime, mountMarket, mountNotifications,
    drainNotificationDelivery, readJsonFile, listingHistory, listingClosure, createListingMaintenance, mountListingEditor,
    mountLocationPreferences, mountBlindMatch, createLocalCandidateLoader, localNotificationDefinitions,
    actorFor, createAppBus, createOutboxDispatcher, createSystemClock, createUuidV7Generator, z, openVault, signEnvelope, verifyEnvelope,
    MAX_ENVELOPE_BYTES, bazaarDefinitions, listingSchema, archiveRecordRepo, discoveryDefinitions, locationDefinitions,
    maintenanceDefinitions, listingListDefinitions, createHourlyPublicUuidV7, formatExactMoney, readBackupAge, recordBackup
  } = domain);
  ids ??= domain.createUuidV7Generator();
}

await setShellLocale(navigator.languages);
applyShellStrings(document);
const passphrases = mountPassphraseToggles(document);
applyA11yTokens(document.documentElement);
setMotionPreference('system', document);
document.getElementById('main')?.setAttribute('tabindex', '-1');
bindSkipLink(document);
observeVisualViewport(document);
const routeFocus = useRouteFocus({ doc: document, appTitle: 'ClassRup' });


const CATEGORY = '0195aaaa-0000-7000-8000-000000000001';
// The composition is qualified separately; retain FUTURE/off until the documented activation gates pass.
const ENABLE_LOCAL_BLINDMATCH_PREVIEW = false;
let ids: ReturnType<typeof Domain.createUuidV7Generator>;
let unlocked: UnlockedVault | undefined;
let bus: Bus | undefined;
const queueAction = createActionQueue();
let appliedPeerSearch: ReturnType<typeof Domain.defaultPeerSearch>;
let listingCursor: string | undefined;
const listingPages: (string | undefined)[] = [];
function resetListingPage() { listingCursor = undefined; listingPages.length = 0; }
let barter: ReturnType<typeof Domain.mountBarter> | undefined;
let market: ReturnType<typeof Domain.mountMarket> | undefined;
let notifications: ReturnType<typeof Domain.mountNotifications> | undefined;
let notificationOutbox: OutboxDispatcher | undefined;
let lastNotificationSweep = 0;
let lastAuditPrune = 0;
let pruneAuditLog: (() => Promise<void>) | undefined;
let listingEditor: ReturnType<typeof Domain.mountListingEditor> | undefined;
let locationPreferences: ReturnType<typeof Domain.mountLocationPreferences> | undefined;
let blindMatch: ReturnType<typeof Domain.mountBlindMatch> | undefined;
let sessionProtection: ReturnType<typeof Domain.protectVaultSession> | undefined;
let removeStorageInvalidation: (() => void) | undefined;
let closingSession: Promise<void> | undefined;
let storageCloseFailed = false;
let listingMaintenance: ReturnType<typeof Domain.createListingMaintenance> | undefined;
let maintenanceTimer: ReturnType<typeof setInterval> | undefined;
function element<T extends HTMLElement>(id: string): T {
  const value = document.getElementById(id);
  if (!value) throw new Error(`Missing interface element: ${id}`);
  return value as T;
}
function message(text: string): void { element('status').textContent = text; }
let retryAction: (() => void) | undefined;
function hideError(): void { element('error').hidden = true; element('retry').hidden = true; retryAction = undefined; }
function report(error: unknown, retry?: () => void): void {
  const output = element('error'); output.hidden = false;
  const described = describeError(error);
  output.textContent = described.text;
  retryAction = described.retryable ? retry : undefined;
  element('retry').hidden = !retryAction;
  output.focus();
}
let actionDownloadEpoch = 0;
function action(fn: () => Promise<void>, options?: ActionOptions): Promise<void> {
  return queueAction(async () => {
    actionDownloadEpoch++;
    const startedSession = unlocked;
    hideError();
    const activeEl = document.activeElement;
    const focused = typeof HTMLButtonElement !== 'undefined' && activeEl instanceof HTMLButtonElement ? activeEl : null;
    // BlindMatch owns its independent cancellation and mutation controls; an open dialog stays usable.
    const buttons = [...document.querySelectorAll<HTMLButtonElement>('button')]
      .filter(button => !button.closest('#blindmatch, .a11y-dialog')).map(button => ({ button, disabled: button.disabled }));
    buttons.forEach(({ button }) => { button.disabled = true; });
    try { await fn(); } catch (error) {
      if (error instanceof UiError && (error.messageKey === 'error.conflict' || error.messageKey === 'market.listing_changed') && unlocked === startedSession) {
        await refresh().catch(() => {});
      }
      // An automatic lock may revoke an in-flight action. Keep its private result
      // and any obsolete error out of the newly locked (or replaced) session.
      if (!startedSession || unlocked === startedSession) {
        report(error, options?.retry ? () => { if (unlocked === startedSession) void action(fn, options); } : undefined);
      }
    }
    finally {
      buttons.forEach(({ button, disabled }) => { button.disabled = disabled; });
      if (focused && buttons.some(entry => entry.button === focused) && focused.isConnected && !focused.disabled
        && !focused.closest('[hidden], [inert]') && (!document.activeElement || document.activeElement === document.body)) {
        focused.focus();
      }
    }
  });
}
const vaultAction = bindActionsToSession(action, () => unlocked);
function current() {
  if (!unlocked || !bus) throw new UiError('error.unlock_first');
  return { vault: unlocked, bus, context: { actor: { kind: 'user' as const, id: unlocked.principal, roles: ['member'] }, tenantId: unlocked.principal } };
}
async function command(name: string, input: unknown): Promise<unknown> {
  const { bus, context, vault } = current();
  return runForSession(vault, () => unlocked, async () => {
    const result = await bus.dispatch({ ...context, actor: actorFor(name, context.actor) }, name, input, { idempotencyKey: ids.next() });
    // A payment method rule refusal names its reason in params; report that reason rather than the wrapper code.
    const refusal = !result.ok && result.error.code === 'COMMERCE_CLAIM_METHOD_RULE' ? String(result.error.params?.['code'] ?? result.error.code) : undefined;
    if (!result.ok) throw result.error.code === 'BAZAAR_ARCHIVE_HOLD_ACTIVE'
      ? new UiError('error.archive_hold')
      : result.error.code === 'CONFLICT_STATE' && result.error.params?.['state'] === 'listing_changed'
        ? new UiError('market.listing_changed')
      // UX-2: the record moved on under this view; action() reloads it before reporting.
      : result.error.code === 'CONFLICT_REVISION' || result.error.code === 'CONFLICT_STATE' ? new UiError('error.conflict')
      : refusedError(result.error, 'error.command_rejected', refusal);
    return result.value.value;
  }, syncNotifications);
}
/** Barter refresh writes every proposal, so it is dispatched only when one, or a hold, needs it: commands are audited. */
async function barterCommand(name: string, input: unknown): Promise<unknown> {
  if (name === 'mutiny.coordination.refresh' && !(await query('pwa.maintenance.due', {}) as Domain.MaintenanceDue).coordinations) return { refreshed: 0 };
  return command(name, input);
}
async function syncNotifications(): Promise<void> {
  const session = unlocked;
  const outbox = notificationOutbox;
  const inbox = notifications;
  if (!session || !outbox) return;
  try {
    const { bus, context, vault } = current();
    const now = Date.now();
    if (lastNotificationSweep === 0 || now - lastNotificationSweep >= 3600000 || now < lastNotificationSweep) {
      const due = await bus.query(context, 'pwa.maintenance.due', {});
      if (unlocked !== session) return;
      if (!due.ok) throw new Error('Inbox maintenance failed');
      if ((due.value.value as Domain.MaintenanceDue).notifications) {
        const swept = await bus.dispatch(context, 'notify.notification.sweep', {});
        if (unlocked !== session) return;
        if (!swept.ok) throw new Error('Inbox maintenance failed');
      }
      lastNotificationSweep = now;
    }
    const pending = await drainNotificationDelivery(outbox, vault.storage, bus.registry);
    if (unlocked !== session) return;
    await inbox?.refresh();
    if (unlocked !== session) return;
    element('notification-delivery-status').textContent = pending
      ? t('shell.delivery_pending') : '';
  } catch {
    if (unlocked !== session) return;
    // The domain command has already committed. An inbox failure must not report it as rolled back.
    element('notification-delivery-status').textContent = t('shell.delivery_unavailable');
  }
}
async function query(name: string, input: unknown): Promise<unknown> {
  const { bus, context, vault } = current();
  return runForSession(vault, () => unlocked, async () => {
    const result = await bus.query(context, name, input);
    if (!result.ok) throw refusedError(result.error, 'error.query_failed');
    return result.value.value;
  });
}
function download(session: UnlockedVault, name: string, content: unknown): void {
  downloadBlob(session, name, new Blob([JSON.stringify(content, null, 2)], { type: 'application/json' }));
}
const fallbackDownloads: { readonly name: string; readonly url: string }[] = [];
let fallbackDownloadEpoch = -1;
const pendingDownloadRevocations = new Map<string, ReturnType<typeof setTimeout>>();
function scheduleDownloadRevoke(url: string): void {
  if (pendingDownloadRevocations.has(url)) return;
  pendingDownloadRevocations.set(url, setTimeout(() => {
    pendingDownloadRevocations.delete(url);
    URL.revokeObjectURL(url);
  }, 10000));
}
function clearDownloadFallback(): void {
  const bar = document.getElementById('download-fallback');
  if (bar) { bar.hidden = true; bar.replaceChildren(); }
  for (const entry of fallbackDownloads.splice(0)) URL.revokeObjectURL(entry.url);
  fallbackDownloadEpoch = -1;
  for (const [url, timer] of pendingDownloadRevocations) { clearTimeout(timer); URL.revokeObjectURL(url); }
  pendingDownloadRevocations.clear();
}
function showDownloadFallback(name: string, url: string): void {
  const bar = document.getElementById('download-fallback');
  if (!bar) { scheduleDownloadRevoke(url); return; }
  if (fallbackDownloadEpoch !== actionDownloadEpoch) {
    for (const previous of fallbackDownloads.splice(0)) {
      if (previous.url !== url) scheduleDownloadRevoke(previous.url);
    }
    fallbackDownloadEpoch = actionDownloadEpoch;
  }
  fallbackDownloads.push({ name, url });
  const hint = node('span', t('shell.download_fallback'));
  const links = fallbackDownloads.map((entry) => {
    const direct = node('a', t('shell.download_save', { name: entry.name }));
    direct.href = entry.url;
    direct.download = entry.name;
    direct.className = 'a11y-target download-link';
    return direct;
  });
  const dismiss = node('button', t('shell.dismiss'));
  dismiss.type = 'button';
  dismiss.className = 'secondary';
  dismiss.addEventListener('click', () => {
    const returnFocus = document.activeElement === dismiss;
    clearDownloadFallback();
    if (returnFocus) document.getElementById('vault-title')?.focus();
  });
  bar.replaceChildren(hint, ...links, dismiss);
  bar.hidden = false;
}
function downloadBlob(session: UnlockedVault, name: string, content: Blob): void {
  if (unlocked !== session) throw new UiError('error.session_ended_export');
  const url = URL.createObjectURL(content);
  const link = document.createElement('a');
  link.href = url;
  link.download = name;
  link.hidden = true;
  document.body.append(link);
  try { link.click(); } catch { /* direct fallback link below remains available */ } finally { link.remove(); }
  showDownloadFallback(name, url);
}
function button(text: string, fn: () => Promise<void>, options?: ActionOptions) {
  const session = unlocked;
  const output = node('button', text); output.type = 'button'; output.addEventListener('click', () => { if (unlocked === session) void vaultAction(fn, options); }); return output;
}
/** Confirm outside the action queue, then act only if the same vault is still open. */
function destructiveButton(text: string, request: Parameters<typeof confirmDestructive>[0], fn: () => Promise<void>) {
  const session = unlocked;
  const output = node('button', text); output.type = 'button';
  output.addEventListener('click', () => {
    if (unlocked !== session) return;
    void confirmDestructive({ ...request, trigger: output }).then(confirmed => { if (confirmed && unlocked === session) void vaultAction(fn); });
  });
  return output;
}
// The alpha editor declares CAD amounts in cents. Other signed currency codes may
// be custom, so anything outside the ISO registry keeps its exact minor units.
const listingCurrency = { code: 'CAD' } as const;
function card(title: string, description: string, detail: string, value?: MoneyValue) {
  const article = node('article'); article.className = 'card';
  const heading = node('h3', title); heading.tabIndex = -1;
  article.append(heading, node('p', description));
  if (value) {
    const amount = formatExactMoney(value);
    // UX-4: show the currency code and where the figure comes from. Declared values are exact, not quotes.
    article.append(node('p', t('money.declared_exact', { amount })));
  }
  article.append(node('p', detail));
  return article;
}
function focusListing(listingId: string): void {
  const list = document.getElementById('listings');
  const heading = list?.querySelector<HTMLElement>(`article[data-listing-id="${listingId}"] h3`);
  if (heading?.isConnected) { heading.focus(); return; }
  const fallback = list?.closest('section')?.querySelector<HTMLElement>('h2');
  if (fallback) { if (fallback.tabIndex < 0) fallback.tabIndex = -1; fallback.focus(); }
}
function refreshListings(): Promise<void> { return whileLoading(element('listings'), loadListings); }
async function loadListings(): Promise<void> {
  const session = current().vault;
  const loadedCursor = listingCursor;
  const page = z.object({ items: z.array(z.object({ id: z.string(), revision: z.number(), data: listingSchema })), nextCursor: z.string().optional() }).parse(await query('pwa.listing.list', listingCursor ? { cursor: listingCursor } : {}));
  const list = element('listings');
  const rendered: HTMLElement[] = [];
  if (!page.items.length) rendered.push(node('p', t('listings.empty')));
  const unsentSchema = z.object({ hasUnsentChanges: z.boolean(), unsentFields: z.array(z.string()), publishedCid: z.string().nullable() });
  for (const item of page.items) {
    const unsent = item.data.status === 'published'
      ? unsentSchema.parse(await query('bazaar.listing.unsent_changes', { listingId: item.id }))
      : { hasUnsentChanges: false, unsentFields: [] as string[], publishedCid: null };
    if (unlocked !== session) return;
    const article = card(item.data.title, item.data.description, t('listings.detail', { status: label('status', item.data.status), revision: item.revision, barter: t(item.data.barterOptIn ? 'listings.barter_on' : 'listings.barter_off') }), item.data.value);
    article.dataset.listingId = item.id;
    if (unsent.hasUnsentChanges) {
      const notice = node('p', t('listings.unsent', { fields: unsent.unsentFields.map(field => label('field', field)).join(', ') }));
      notice.setAttribute('role', 'status');
      article.append(notice);
    }
    const actions = actionRow();
    // PRV-6: say before publishing that copies other vaults fetch cannot be recalled.
    const publishAction = item.data.status === 'draft' || item.data.status === 'unpublished' ? 'publish' as const
      : item.data.status === 'published' && unsent.hasUnsentChanges ? 'republish' as const : undefined;
    const recall = publishAction ? publishRecallWarning(document, publishAction, item.id) : undefined;
    if (item.data.status === 'draft' || item.data.status === 'unpublished' || item.data.status === 'published') {
      const editBtn = button(t('listings.edit'), async () => { listingEditor?.open(item, editBtn); });
      actions.append(editBtn);
    }
    if (recall && publishAction === 'publish') actions.append(recall.describe(button(t('listings.publish'), async () => {
      const response = z.object({ envelope: z.unknown() }).parse(await command('bazaar.listing.publish', { listingId: item.id, expectedRevision: item.revision }));
      const verified = await verifyEnvelope(response.envelope);
      download(session, `listing-${item.id}.json`, verified); message(t('listings.published')); await refresh();
    })));
    if (recall && publishAction === 'republish') actions.append(recall.describe(button(t('listings.publish_changes'), async () => {
      const response = z.object({ envelope: z.unknown() }).parse(await command('bazaar.listing.publish', { listingId: item.id, expectedRevision: item.revision }));
      const verified = await verifyEnvelope(response.envelope);
      download(session, `listing-${item.id}.json`, verified); message(t('listings.changes_published')); await refresh();
    })));
    if (item.data.status === 'published') actions.append(button(t('listings.unpublish'), async () => {
      const response = z.object({ envelope: z.unknown() }).parse(await command('bazaar.listing.unpublish', { listingId: item.id, expectedRevision: item.revision }));
      download(session, `withdraw-listing-${item.id}.json`, response.envelope); message(t('listings.unpublished')); await refresh();
    }));
    if (item.data.status !== 'archived') actions.append(destructiveButton(t('listings.archive'), { id: `archive-${item.id}`,
      title: t('listings.archive_title'), body: t('listings.archive_body'), confirmLabel: t('listings.archive_confirm') }, async () => {
      const result = z.object({ restoreUntil: z.string(), envelope: z.unknown().optional() }).parse(await command('bazaar.listing.archive', { listingId: item.id, expectedRevision: item.revision }));
      if (result.envelope) download(session, `withdraw-listing-${item.id}.json`, result.envelope);
      message(t(result.envelope ? 'listings.archived_share' : 'listings.archived', { date: formatWhen(result.restoreUntil) }));
      await refresh();
      focusListing(item.id);
    }));
    if (item.data.status === 'archived') actions.append(button(t('listings.restore'), async () => {
      const records = z.object({ items: z.array(z.object({ id: z.string(), revision: z.int().positive(), data: archiveRecordRepo.schema })) }).parse(await query('bazaar.archive_record.list_mine', { listingId: item.id, status: 'archived' }));
      if (records.items.length !== 1) throw new UiError('error.no_restore_record');
      const record = records.items[0]!;
      await command('bazaar.listing.restore', { archiveRecordId: record.id, expectedRevision: record.revision });
      message(t('listings.restored')); await refresh();
    }));
    if (item.data.publicationCid) {
      const downloadLabel = item.data.status === 'published'
        ? t(unsent.hasUnsentChanges ? 'listings.download_previous' : 'listings.download_again')
        : t('listings.download_withdrawal');
      actions.append(button(downloadLabel, async () => {
        const result = z.object({ envelope: z.unknown() }).parse(await query('bazaar.listing.publication', { listingId: item.id }));
        download(session, `${item.data.status === 'published' ? 'listing' : 'withdraw-listing'}-${item.id}.json`, result.envelope);
        message(t('listings.downloaded'));
      }, { retry: true }));
    }
    if (['published', 'unpublished', 'expired'].includes(item.data.status)) article.append(listingClosure(item, {
      active: () => unlocked === session, action: vaultAction, command,
      download: (name, value) => download(session, name, value), message, refresh,
    }));
    if (recall) article.append(recall.note);
    article.append(actions, listingHistory(item.id, { query, action: vaultAction })); rendered.push(article);
  }
  if (listingPages.length || page.nextCursor) {
    const navigation = node('nav'); navigation.setAttribute('aria-label', t('listings.pages')); navigation.className = 'actions';
    if (listingPages.length) navigation.append(button(t('listings.previous'), async () => {
      if (listingCursor !== loadedCursor) return;
      const prior = listingCursor; const cursor = listingPages.pop(); listingCursor = cursor;
      try { await refreshListings(); } catch (error) { listingPages.push(cursor); listingCursor = prior; throw error; }
    }, { retry: true }));
    if (page.nextCursor) navigation.append(button(t('listings.next'), async () => {
      if (listingCursor !== loadedCursor) return;
      const prior = listingCursor; listingPages.push(prior); listingCursor = page.nextCursor;
      try { await refreshListings(); } catch (error) { listingPages.pop(); listingCursor = prior; throw error; }
    }, { retry: true }));
    rendered.push(navigation);
  }
  if (unlocked !== session) return;
  list.replaceChildren(...rendered);
}
/** RET-AUDIT: at most daily. A failure is retried on the next pass and never blocks the app. */
async function pruneAudit(): Promise<void> {
  const session = unlocked;
  const prune = pruneAuditLog;
  const now = Date.now();
  if (!session || !prune || (lastAuditPrune && now - lastAuditPrune < 86_400_000 && now >= lastAuditPrune)) return;
  try { await runForSession(session, () => unlocked, prune); lastAuditPrune = now; } catch { /* retried next pass */ }
}
async function refresh(): Promise<void> {
  await pruneAudit();
  await listingMaintenance?.run();
  await refreshListings();
  await refreshPeers();
  await barter?.refresh();
  await market?.refresh();
}
let readBlockedOwners: () => readonly string[] = () => [];
function refreshPeers(): Promise<void> { return whileLoading(element('peers'), loadPeers); }
async function loadPeers(): Promise<void> {
  blindMatch?.invalidateResults();
  const result = await query('discovery.listing.search', { ...appliedPeerSearch, blockedOwners: [...readBlockedOwners()] });
  const data = z.object({ items: z.array(z.unknown()), staleOrExcluded: z.number() }).parse(result);
  const list = element('peers'); list.replaceChildren();
  for (const value of data.items) {
    const retained = value as RetainedListing;
    const p = retained.projection;
    if (!p) continue;
    list.append(card(p.title, p.description, t('peers.meta', { region: String(p.regionCell), expires: formatWhen(p.expiresAt), observed: formatWhen(retained.observedAt) }), p.value));
  }
  if (!data.items.length) list.append(node('p', t('peers.empty')));
  element('peer-search-status').textContent = tp('peers.count', data.items.length);
  if (data.staleOrExcluded) list.append(node('p', tp('peers.excluded', data.staleOrExcluded)));
}
async function connect(session: UnlockedVault): Promise<void> {
  resetPeerSearch();
  unlocked = session;
  removeStorageInvalidation?.(); removeStorageInvalidation = undefined;
  const invalidation = session.storage.invalidation;
  const connectionEnded = () => {
    // Revoke the visible session immediately; storage drains through the same
    // close path used by manual and idle locking.
    void lockSession(session, t('shell.connection_ended')).catch(error => report(error));
  };
  if (invalidation) {
    invalidation.addEventListener('abort', connectionEnded, { once: true });
    removeStorageInvalidation = () => invalidation.removeEventListener('abort', connectionEnded);
    if (invalidation.aborted) {
      connectionEnded();
      throw new UiError('shell.connection_ended');
    }
  }
  sessionProtection?.dispose();
  element<HTMLSelectElement>('vault-idle-minutes').value = '15';
  sessionProtection = protectVaultSession({ document,
    lock: reason => lockSession(session, t(reason === 'hidden' ? 'shell.locked_hidden' : 'shell.locked_idle')),
    onError: () => {}, // lockSession reports close failures for both manual and automatic locks.
  });
  const definitions = bazaarDefinitions({ categoryAllowed: id => id === CATEGORY,
    signProjection: async (type, payload, seq, prev) => ({ ...await signEnvelope(session.identity, { type, payload, seq, prev, createdAt: new Date().toISOString() }) }),
    verifyProjection: input => verifyEnvelope(input),
  });
  const barterRuntime = createBarterRuntime(session);
  readBlockedOwners = barterRuntime.blockedOwners;
  const notifyDefinitions = localNotificationDefinitions({ localPrincipal: () => session.principal, isBlocked: barterRuntime.isBlocked, isThreadMuted: () => false });
  const marketRuntime = await runForSession(session, () => unlocked, () => createMarketRuntime(session, barterRuntime.isBlocked));
  const appBus = await runForSession(session, () => unlocked, () => createAppBus({ principal: session.principal, storage: session.storage,
    clock: createSystemClock(), ids, isActive: () => unlocked === session,
    definitions: [...definitions.all, ...discoveryDefinitions({ verifyEnvelope }).all,
      ...locationDefinitions({ localPrincipal: () => session.principal }).all, ...barterRuntime.definitions, ...notifyDefinitions.all,
      ...marketRuntime.definitions, ...maintenanceDefinitions(), ...listingListDefinitions()] }));
  bus = appBus.bus;
  pruneAuditLog = appBus.pruneAuditLog; lastAuditPrune = 0;
  const registry = appBus.registry;
  element('access').hidden = true; element('workspace').hidden = false; element('principal').textContent = session.principal;
  // The access form is now hidden; focus a heading rather than a temporarily disabled button.
  routeFocus.focus({ routeId: 'workspace', target: element('vault-title'), title: t('shell.your_vault') });
  barter?.destroy();
  const sessionMessage = (text: string) => { if (unlocked === session) message(text); };
  blindMatch?.destroy(); blindMatch = undefined;
  const isCurrent = () => unlocked === session;
  const barterView = mountBarter({ container: element('barter'), session, command: barterCommand, query, action: vaultAction, message: sessionMessage,
    download: (name, content) => download(session, name, content), refreshListings: refresh,
    setMatchingPolicy: barterRuntime.setMatchingPolicy,
    async saveBlockedOwners(blockedOwners) {
      await command('pwa.blocklist.set', { blockedOwners: [...blockedOwners] });
    },
    async afterBlockedOwnersSaved() {
      if (!isCurrent()) return;
      blindMatch?.invalidateResults();
      await refreshPeers();
      await barterView.refresh();
      await market?.refresh();
    },
    onBlockedOwnersChange() { if (isCurrent()) blindMatch?.invalidateResults(); },
  });
  barter = barterView;
  if (ENABLE_LOCAL_BLINDMATCH_PREVIEW) {
    const clock = createSystemClock();
    blindMatch = mountBlindMatch({ container: element('blindmatch'), session, clock, isCurrent,
      loadCandidates: createLocalCandidateLoader({ storage: session.storage, principal: session.principal, clock, isCurrent }),
      blockedOwners: barterRuntime.blockedOwners });
  }
  notificationOutbox = createOutboxDispatcher({ registry, storage: session.storage, clock: createSystemClock(), ids, origin: `vault:${session.principal}` });
  lastNotificationSweep = 0;
  notifications?.destroy();
  notifications = mountNotifications({ container: element('notifications'), command, query, action: vaultAction, message: sessionMessage, synchronize: syncNotifications });
  market?.destroy();
  market = mountMarket({ container: element('market'), me: session.principal, command, query, action: vaultAction, message: sessionMessage,
    download: (name, content) => download(session, name, content) });
  listingEditor?.destroy();
  listingEditor = mountListingEditor({ container: element('listing-editor'), command, action: vaultAction, message: sessionMessage, saved: refresh, onClose: focusListing });
  locationPreferences?.destroy();
  const locationView = mountLocationPreferences({ container: element('location-preferences'), command, query, action: vaultAction, message: sessionMessage,
    geolocation: navigator.geolocation,
    applyToListing(cell) {
      if (unlocked !== session) return;
      const input = element<HTMLFormElement>('listing-form').elements.namedItem('region') as HTMLInputElement;
      input.value = cell; input.focus();
      sessionMessage(t('shell.area_to_listing'));
    },
    applyToSearch(cell) {
      if (unlocked !== session) return;
      const input = element<HTMLInputElement>('search-area'); input.value = cell; input.focus();
      sessionMessage(t('shell.area_to_search'));
    },
  });
  locationPreferences = locationView;
  listingMaintenance?.dispose();
  listingMaintenance = createListingMaintenance({
    command: async (name, input) => (await query('pwa.maintenance.due', {}) as Domain.MaintenanceDue).listings
      ? command(name, input) : { processed: 0, expired: 0, archived: 0 },
    isActive: () => unlocked === session,
    onStatus(status) {
      if (unlocked !== session) return;
      const summary = t('shell.maintenance_summary', { expired: status.expired, archived: status.archived });
      element('listing-maintenance-status').textContent = status.phase === 'failed'
        ? t('shell.maintenance_failed', { processed: status.processed, summary })
        : status.pending ? t('shell.maintenance_pending', { processed: status.processed, summary })
          : t('shell.maintenance_done', { summary });
    },
  });
  if (maintenanceTimer !== undefined) clearInterval(maintenanceTimer);
  let maintenanceQueued = false;
  maintenanceTimer = setInterval(() => {
    if (maintenanceQueued || unlocked !== session) return;
    maintenanceQueued = true;
    void vaultAction(refresh, { retry: true }).finally(() => { maintenanceQueued = false; });
  }, 60_000);
  // Restore persisted blocks before any startup command drains outbox notifications.
  const savedBlocks = z.object({ blockedOwners: z.array(z.string()) }).parse(await query('pwa.blocklist.get', {}));
  barterView.setBlockedOwners(savedBlocks.blockedOwners);
  await command('market.pwa.prepare', {});
  await showBackupAge();
  await runForSession(session, () => unlocked, syncNotifications);
  await runForSession(session, () => unlocked, () => locationView.refresh());
  await runForSession(session, () => unlocked, refresh);
  sessionMessage(t('shell.vault_unlocked'));
}
function clearLocalViews() {
  readBlockedOwners = () => [];
  removeStorageInvalidation?.(); removeStorageInvalidation = undefined;
  sessionProtection?.dispose(); sessionProtection = undefined;
  listingMaintenance?.dispose(); listingMaintenance = undefined;
  if (maintenanceTimer !== undefined) clearInterval(maintenanceTimer);
  maintenanceTimer = undefined;
  element('listing-maintenance-status').textContent = '';
  resetListingPage();
  listingEditor?.destroy(); listingEditor = undefined;
  locationPreferences?.destroy(); locationPreferences = undefined;
  blindMatch?.destroy(); blindMatch = undefined;
  notifications?.destroy(); notifications = undefined; notificationOutbox = undefined; lastNotificationSweep = 0;
  pruneAuditLog = undefined; lastAuditPrune = 0;
  element('notification-delivery-status').textContent = '';
}
function clearRotatePassphraseForm(): void {
  element<HTMLFormElement>('rotate-passphrase-form').reset();
  for (const id of ['rotate-current-passphrase', 'rotate-next-passphrase', 'rotate-confirm-passphrase']) {
    element<HTMLInputElement>(id).value = '';
  }
}
function clearVaultViews(): void {
  // Invalidate queued actions and hide private DOM before waiting for persistence.
  unlocked = undefined; bus = undefined;
  dismissConfirmations();
  clearDownloadFallback();
  passphrases.hideAll();
  barter?.destroy(); barter = undefined;
  market?.destroy(); market = undefined;
  clearLocalViews();
  element('workspace').hidden = true; element('access').hidden = false;
  element('listings').replaceChildren(); element('peers').replaceChildren(); element('principal').textContent = '';
  hideError(); element('error').textContent = '';
  element<HTMLInputElement>('backup-password').value = ''; clearRotatePassphraseForm(); element<HTMLDetailsElement>('rotate-passphrase-panel').open = false; element('backup-coverage').textContent = ''; element('backup-age').textContent = ''; element<HTMLFormElement>('listing-form').reset(); resetPeerSearch(); element<HTMLInputElement>('peer-file').value = '';
}
async function finishStorageClose(close: () => Promise<void>): Promise<void> {
  const previous = closingSession;
  const pending = (async () => {
    await previous;
    try { await close(); }
    catch { storageCloseFailed = true; report(new UiError('error.close_failed_locked')); }
  })();
  closingSession = pending;
  await pending;
  if (closingSession === pending) closingSession = undefined;
}
async function waitForStorageClose(): Promise<void> {
  await closingSession;
  if (storageCloseFailed) throw new UiError('error.close_failed');
}
async function lockSession(session: UnlockedVault, status: string): Promise<void> {
  if (unlocked !== session) return;
  clearVaultViews();
  routeFocus.focus({ routeId: 'access', target: element('access-title'), title: t('shell.open_vault_title') });
  message(status);
  await finishStorageClose(() => session.lock());
}
element<HTMLSelectElement>('vault-idle-minutes').addEventListener('change', event => {
  const input = event.currentTarget as HTMLSelectElement;
  sessionProtection?.setIdleMinutes(Number(input.value));
});
const utf8 = new TextEncoder();
/** Matches packages/identity: validate exact 12-1024 UTF-8 bytes explicitly without silent truncation. */
function assertPassphraseBytes(passphrase: string): void {
  if (/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/u.test(passphrase)) {
    throw new UiError('error.passphrase_length');
  }
  const bytes = utf8.encode(passphrase).byteLength;
  if (bytes < 12 || bytes > 1024) throw new UiError('error.passphrase_length');
}
element<HTMLFormElement>('unlock-form').addEventListener('submit', event => {
  event.preventDefault(); const form = event.currentTarget as HTMLFormElement;
  const submitter = (event as SubmitEvent).submitter as HTMLButtonElement | null;
  const data = new FormData(form); const name = String(data.get('vault')); const passphrase = String(data.get('passphrase'));
  passphrases.hideAll();
  void action(async () => {
    if (unlocked) {
      (form.elements.namedItem('passphrase') as HTMLInputElement).value = '';
      throw new UiError('error.lock_before_open');
    }
    let vault: Awaited<ReturnType<typeof openVault>> | undefined;
    try {
      assertPassphraseBytes(passphrase);
      element('access-progress').textContent = t('shell.opening_vault');
      await waitForStorageClose();
      if (!globalThis.isSecureContext || !crypto.subtle) throw new UiError('error.insecure_context');
      await loadDomain();
      vault = await openVault({ name, codecs: productionBackupCodecs });
      await connect(submitter?.value === 'create' ? await vault.create(passphrase) : await vault.unlock(passphrase));
    }
    catch (error) {
      clearVaultViews();
      if (vault) { const failedVault = vault; await finishStorageClose(() => failedVault.close()); }
      if (storageCloseFailed) throw new UiError('error.open_close_failed');
      throw error;
    }
    finally { element('access-progress').textContent = ''; (form.elements.namedItem('passphrase') as HTMLInputElement).value = ''; }
  });
});
element('lock').addEventListener('click', () => { void vaultAction(async () => {
  const session = unlocked;
  if (session) await lockSession(session, t('shell.vault_locked'));
}); });
element<HTMLFormElement>('listing-form').addEventListener('submit', event => {
  event.preventDefault(); const form = event.currentTarget as HTMLFormElement; const data = new FormData(form);
  void vaultAction(async () => {
    // ID-8: the id is published, so its timestamp is floored to the hour.
    await command('bazaar.listing.create', { listingId: createHourlyPublicUuidV7(), title: String(data.get('title')), description: String(data.get('description')),
      kind: data.get('kind'), condition: data.get('condition'), categoryId: CATEGORY, regionCell: data.get('region'),
      value: { amount: String(data.get('amount')), currency: listingCurrency.code }, barterOptIn: data.get('barter') === 'on' });
    resetListingPage(); form.reset(); message(t('shell.draft_saved')); await refresh();
  });
});
element<HTMLInputElement>('peer-file').addEventListener('change', event => { const input = event.currentTarget as HTMLInputElement;
  const file = input.files?.[0];
  const session = unlocked;
  void vaultAction(async () => {
    try {
      if (!session || unlocked !== session) throw new UiError('error.reselect_file');
      const envelope = await readJsonFile(file, MAX_ENVELOPE_BYTES);
      if (unlocked !== session) throw new UiError('error.reselect_file');
      await command('discovery.listing.retain', { envelope });
      message(t('shell.peer_retained')); await refreshPeers(); await barter?.refresh(); await market?.refresh();
    } finally { clearFileInput(input, file); }
  });
});
function resetPeerSearch(): void {
  // A failed first load leaves nothing to reset; connect() always calls this again once loaded.
  if (defaultPeerSearch) appliedPeerSearch = defaultPeerSearch();
  element<HTMLFormElement>('peer-search-form').reset();
  element('peer-search-status').textContent = '';
}
element<HTMLFormElement>('peer-search-form').addEventListener('submit', event => {
  event.preventDefault();
  const form = event.currentTarget as HTMLFormElement;
  void vaultAction(async () => {
    const next = parsePeerSearch(new FormData(form));
    const previous = appliedPeerSearch;
    appliedPeerSearch = next;
    try { await refreshPeers(); } catch (error) { appliedPeerSearch = previous; throw error; }
  }, { retry: true });
});
element('reset-peer-search').addEventListener('click', () => { void vaultAction(async () => {
  resetPeerSearch(); await refreshPeers();
}, { retry: true }); });
element('inspect-backup').addEventListener('click', () => { void vaultAction(async () => {
  const session = current().vault;
  element('backup-coverage').textContent = '';
  const { records, attachments } = await runForSession(session, () => unlocked, () => readBackupInspection(session));
  // The required record report survives a failed optional attachment check.
  // Neither report proves complete attachment recovery or qualifies export.
  element('backup-coverage').textContent = `${describeBackupCoverage(records)} ${describeAttachmentCoverage(attachments)}`;
}, { retry: true }); });
/** IOX-6: the age of the last backup made on this device, with a warning after 30 days. */
async function showBackupAge(): Promise<void> {
  const session = unlocked;
  if (!session) return;
  const age = await runForSession(session, () => unlocked, () => readBackupAge(session.storage, session.principal));
  const line = element('backup-age');
  const text = age.at === undefined ? t('shell.backup_never')
    : t('shell.backup_age', { age: formatDaysAgo(age.days!), date: formatWhen(age.at) });
  line.textContent = age.overdue && age.at !== undefined ? `${text} ${t('shell.backup_overdue')}` : text;
  line.classList.toggle('warning', age.overdue);
}
element('backup').addEventListener('click', () => { void vaultAction(async () => {
  const password = element<HTMLInputElement>('backup-password');
  const session = current().vault;
  try {
    assertPassphraseBytes(password.value);
    download(session, 'classrup-encrypted-backup.json', await session.exportBackup(password.value));
    message(t('shell.backup_downloaded'));
  }
  finally { password.value = ''; passphrases.hideAll(); }
  await runForSession(session, () => unlocked, () => recordBackup(session.storage, session.principal));
  await showBackupAge();
}); });
element('export-data').addEventListener('click', () => { void vaultAction(async () => {
  const session = current().vault;
  let exporter: typeof import('./data-export.ts');
  try { exporter = await import('./data-export.ts'); } catch { throw new UiError('error.app_part_unavailable'); }
  const text = await runForSession(session, () => unlocked, () => exporter.buildUserExport(session));
  downloadBlob(session, `classrup-export-${new Date().toISOString().slice(0, 10)}.jsonl`, new Blob([text], { type: 'application/x-ndjson' }));
  message(t('shell.data_exported'));
}, { retry: true }); });
element<HTMLFormElement>('rotate-passphrase-form').addEventListener('submit', event => {
  event.preventDefault();
  const currentPassphrase = element<HTMLInputElement>('rotate-current-passphrase').value;
  const nextPassphrase = element<HTMLInputElement>('rotate-next-passphrase').value;
  const confirmPassphrase = element<HTMLInputElement>('rotate-confirm-passphrase').value;
  passphrases.hideAll();
  void vaultAction(async () => {
    const session = current().vault;
    try {
      if (nextPassphrase !== confirmPassphrase) throw new UiError('error.passphrase_mismatch');
      assertPassphraseBytes(currentPassphrase);
      assertPassphraseBytes(nextPassphrase);
      const rotate = session.rotatePassphrase;
      if (!rotate) throw new UiError('error.operation_failed');
      await runForSession(session, () => unlocked, () => rotate.call(session, currentPassphrase, nextPassphrase));
      element<HTMLDetailsElement>('rotate-passphrase-panel').open = false;
      message(t('shell.passphrase_changed'));
    } finally {
      clearRotatePassphraseForm();
      passphrases.hideAll();
    }
  });
});
element<HTMLFormElement>('restore-form').addEventListener('submit', event => {
  event.preventDefault(); const form = event.currentTarget as HTMLFormElement;
  const data = new FormData(form); const name = String(data.get('restore-name')); const passphrase = String(data.get('restore-password'));
  const input = element<HTMLInputElement>('restore-file'); const file = input.files?.[0];
  passphrases.hideAll();
  void action(async () => {
    if (unlocked) {
      clearFileInput(input, file);
      (form.elements.namedItem('restore-password') as HTMLInputElement).value = '';
      throw new UiError('error.lock_before_restore');
    }
    let vault: Awaited<ReturnType<typeof openVault>> | undefined;
    try {
      assertPassphraseBytes(passphrase);
      element('access-progress').textContent = t('shell.restoring');
      await waitForStorageClose();
      await loadDomain();
      vault = await openVault({ name, codecs: productionBackupCodecs });
      const backup = await readJsonFile(file, 24 * 1024 * 1024);
      await connect(await vault.restoreBackup(backup, passphrase));
      form.reset(); message(t('shell.backup_restored'));
    }
    catch (error) {
      clearVaultViews();
      if (vault) { const failedVault = vault; await finishStorageClose(() => failedVault.close()); }
      if (storageCloseFailed) throw new UiError('error.restore_close_failed');
      throw error;
    }
    finally { element('access-progress').textContent = ''; clearFileInput(input, file); (form.elements.namedItem('restore-password') as HTMLInputElement).value = ''; }
  });
});
function networkStatus() { element('network').textContent = t(navigator.onLine ? 'shell.network_local' : 'shell.network_offline'); }
window.addEventListener('online', networkStatus); window.addEventListener('offline', networkStatus); networkStatus();
if ('serviceWorker' in navigator && globalThis.isSecureContext) {
  void navigator.serviceWorker.register('./sw.js', { scope: './' }).catch(() => {
    message(t('shell.offline_install_failed'));
  });
}

element('retry').addEventListener('click', () => { retryAction?.(); });
// Install all vault form event handlers before revealing or enabling vault access.
element('shell-loading').remove();
element('access').removeAttribute('inert');
element('access').hidden = false;
