import { createUuidV7Generator, z, type StoredRecord } from '../../../packages/kernel/src/index.ts';
import type { ActionOptions } from './action-queue.ts';
import { readJsonFile } from './import-json.ts';
import { label as stored, t, formatWhen } from './ui-text.ts';
import { actionRow, clearFileInput, node } from './ui-dom.ts';
import { describeError, UiError } from './ui-error.ts';
import { signEnvelope, verifyEnvelope, MAX_ENVELOPE_BYTES } from '../../../packages/federation/src/index.ts';
import { publicKeyFromDid } from '../../../packages/identity/src/index.ts';
import { type UnlockedVault } from '../../../packages/vault/src/index.ts';
import { prepareProposal, parseWant, WANT_TYPE, PROPOSAL_TYPE, CONSENT_TYPE, RESERVATION_TYPE, RESERVATION_RELEASE_TYPE, WITHDRAWAL_TYPE, coordinationRepo } from '../../../packages/mutiny/src/index.ts';
import type { BarterInputs, MatchingPolicy } from './barter-runtime.ts';
import { createMatchingWorkerClient, MatchingWorkerError } from './matching-worker-client.ts';
import type { MatchingInput, MatchingOutcome } from './matching-worker-protocol.ts';
import { formatExactMoney } from './market-currency.ts';

export interface BarterMountOptions {
  readonly container: HTMLElement;
  readonly session: UnlockedVault;
  readonly command: (name: string, input: unknown) => Promise<unknown>;
  readonly query: (name: string, input: unknown) => Promise<unknown>;
  readonly action: (fn: () => Promise<void>, options?: ActionOptions) => Promise<void>;
  readonly message: (text: string) => void;
  readonly download: (name: string, content: unknown) => void;
  readonly refreshListings?: () => Promise<void>;
  readonly setMatchingPolicy: (policy: MatchingPolicy) => void;
  readonly saveBlockedOwners?: (blockedOwners: readonly string[]) => Promise<void>;
  readonly afterBlockedOwnersSaved?: () => Promise<void>;
  readonly onBlockedOwnersChange?: () => void;
}
const short = (value: string): string => value.length <= 24 ? value : `${value.slice(0, 12)}…${value.slice(-8)}`;
const ids = createUuidV7Generator();

const FROZEN_REASONS = {
  restore_requires_review: 'barter.frozen_restore', reservation_expired: 'barter.frozen_expired', local_reservation_lost: 'barter.frozen_lost',
  reservation_released: 'barter.frozen_released', conflicting_promise: 'barter.frozen_conflict', fork_detected: 'barter.frozen_fork',
} as const;
const frozenExplanation = (reason: string | null): string =>
  t(reason !== null && Object.hasOwn(FROZEN_REASONS, reason) ? FROZEN_REASONS[reason as keyof typeof FROZEN_REASONS] : 'barter.frozen');
// CTR-UX-001 UX-4: amounts carry the currency code; unregistered currencies keep exact minor units.
const money = (amount: string, currency: string): string => formatExactMoney({ amount, currency });

/** Explicit, signed file exchange only. Suggestions never authorize inventory or consent. */
export function mountBarter(options: BarterMountOptions) {
  const { container, session } = options;
  let destroyed = false;
  const matching = createMatchingWorkerClient();
  let matchGeneration = 0;
  const cancelMatching = (): void => { matchGeneration++; matching.cancel(); };
  let recoveryOnly = false;
  let ordinaryReady = false;
  let lastBlockedOwners: readonly string[] = [];
  const root = node('section');
  root.setAttribute('aria-label', t('barter.title'));
  root.append(node('h2', t('barter.title')), node('p', t('barter.intro')));
  const trustLabel = node('label'); trustLabel.className = 'check';
  const trust = node('input'); trust.type = 'checkbox';
  trustLabel.append(trust, document.createTextNode(` ${t('barter.trust')}`));
  root.append(trustLabel);
  const blockedLabel = node('label', t('barter.blocked'));
  const blocked = node('textarea'); blocked.rows = 2; blockedLabel.append(blocked);
  const saveBlocked = node('button', t('barter.save_blocked')); saveBlocked.type = 'button'; saveBlocked.className = 'secondary';
  root.append(blockedLabel, actionRow(saveBlocked));
  const readBlockedOwners = (): readonly string[] => {
    live();
    const blockedOwners = [...new Set(blocked.value.split(/\s+/u).filter(Boolean))];
    if (blockedOwners.length > 2000) throw new UiError('barter.too_many_blocked');
    for (const principal of blockedOwners) {
      try { publicKeyFromDid(principal); } catch { throw new UiError('barter.invalid_blocked'); }
    }
    return blockedOwners;
  };
  const policy = (ordinary = !recoveryOnly): MatchingPolicy => {
    lastBlockedOwners = readBlockedOwners();
    const current = { enabled: ordinary && trust.checked, blockedOwners: lastBlockedOwners };
    options.setMatchingPolicy(current);
    return current;
  };
  const persistBlockedOwners = (): void => {
    if (destroyed) return;
    cancelMatching(); suggestions.replaceChildren();
    run(async () => {
      const previous = lastBlockedOwners;
      const current = policy();
      try {
        if (options.saveBlockedOwners) await options.saveBlockedOwners(current.blockedOwners);
      } catch (error) {
        lastBlockedOwners = previous;
        options.setMatchingPolicy({ enabled: !recoveryOnly && trust.checked, blockedOwners: previous });
        throw error;
      }
      if (destroyed) return;
      blocked.value = current.blockedOwners.join('\n');
      // Persistence already committed: keep the committed block policy even if a post-commit refresh fails.
      await options.afterBlockedOwnersSaved?.();
      if (!destroyed && options.saveBlockedOwners) options.message(t('barter.blocked_saved'));
    });
  };
  const policyChanged = (): void => {
    if (destroyed) return;
    cancelMatching(); suggestions.replaceChildren();
    run(async () => { policy(); });
  };
  trust.addEventListener('change', policyChanged);
  const invalidateBlockedOwners = (): void => {
    if (!destroyed) {
      cancelMatching(); suggestions.replaceChildren();
      options.onBlockedOwnersChange?.();
    }
  };
  blocked.addEventListener('input', invalidateBlockedOwners);
  blocked.addEventListener('change', () => { invalidateBlockedOwners(); persistBlockedOwners(); });
  saveBlocked.addEventListener('click', () => { invalidateBlockedOwners(); persistBlockedOwners(); });
  const wantForm = node('form');
  const offered = node('select'); offered.required = true;
  const requested = node('select'); requested.required = true;
  const offerLabel = node('label', t('barter.offer')); offerLabel.append(offered);
  const requestLabel = node('label', t('barter.request')); requestLabel.append(requested);
  const wantSubmit = node('button', t('barter.sign_want')); wantSubmit.type = 'submit';
  wantForm.append(offerLabel, requestLabel, wantSubmit);
  root.append(wantForm, node('p', t('barter.want_note')));
  const fileLabel = node('label', t('barter.import'));
  const file = node('input'); file.type = 'file'; file.accept = '.json,application/json'; fileLabel.append(file); root.append(fileLabel);
  const summary = node('p'); summary.setAttribute('role', 'status'); root.append(summary);
  const suggestions = node('div');
  const coordinations = node('div');
  const holds = node('div');
  const run = (fn: () => Promise<void>, actionOptions?: ActionOptions) => { void options.action(async () => {
    if (destroyed) throw new UiError('barter.locked');
    try { await fn(); }
    catch (error) {
      if (error instanceof MatchingWorkerError && error.code === 'CANCELLED' && !destroyed) {
        options.message(t('barter.cancelled'));
        return;
      }
      throw error;
    }
  }, actionOptions); };
  const button = (label: string, fn: () => Promise<void>, actionOptions?: ActionOptions): HTMLButtonElement => {
    const b = node('button', label); b.type = 'button'; b.addEventListener('click', () => run(fn, actionOptions)); return b;
  };
  const discoverButton = button(t('barter.discover'), discover, { retry: true });
  const ordinaryButton = button(t('barter.ordinary'), refreshOrdinary, { retry: true });
  ordinaryButton.hidden = true;
  wantForm.hidden = true; discoverButton.hidden = true;
  const toolbar = actionRow(button(t('barter.refresh'), refresh, { retry: true }), button(t('barter.recovery'), refreshRecovery, { retry: true }), ordinaryButton, discoverButton);
  root.append(toolbar, suggestions, coordinations, holds);
  container.replaceChildren(root);

  function live(): void { if (destroyed) throw new UiError('barter.locked'); }
  function requireOrdinary(): void {
    live();
    if (recoveryOnly || !ordinaryReady) throw new UiError('barter.refresh_first');
  }
  function suspendMatching(): void {
    options.setMatchingPolicy({ enabled: false, blockedOwners: lastBlockedOwners });
  }
  function clearManagement(): void {
    live(); ordinaryReady = false; cancelMatching();
    suggestions.replaceChildren(); coordinations.replaceChildren(); holds.replaceChildren();
    offered.replaceChildren(); requested.replaceChildren();
    wantForm.hidden = true; discoverButton.hidden = true;
    ordinaryButton.hidden = !recoveryOnly;
  }
  async function load(): Promise<BarterInputs> {
    live(); const result = await options.query('mutiny.alpha.inputs', {}); live(); return result as BarterInputs;
  }
  async function signed(type: string, payload: unknown) {
    live();
    const envelope = await signEnvelope(session.identity, { type, payload, createdAt: new Date().toISOString(), seq: 1, prev: null });
    live(); return envelope;
  }
  async function coordinationRows(): Promise<StoredRecord<ReturnType<typeof coordinationRepo.schema.parse>>[]> {
    live();
    const page = await options.query('mutiny.coordination.list', {}) as { items: StoredRecord<unknown>[]; nextCursor?: string };
    live();
    if (page.nextCursor) throw new UiError('barter.list_incomplete');
    return page.items.map(row => {
      const data = coordinationRepo.schema.parse(row.data);
      if (data.ownerId !== session.principal) throw new UiError('barter.owner_mismatch');
      return { ...row, data };
    });
  }
  async function ingest(envelope: unknown): Promise<void> {
    live();
    const verified = await verifyEnvelope(envelope);
    live();
    if (recoveryOnly) {
      if (verified.type !== WITHDRAWAL_TYPE && verified.type !== RESERVATION_RELEASE_TYPE) throw new UiError('barter.recovery_accepts');
    } else {
      requireOrdinary(); policy();
    }
    if (verified.type === WANT_TYPE) { parseWant(verified.payload); await options.command('mutiny.want.retain', { envelope: verified }); return; }
    if (![PROPOSAL_TYPE, CONSENT_TYPE, RESERVATION_TYPE, RESERVATION_RELEASE_TYPE, WITHDRAWAL_TYPE].includes(verified.type)) throw new UiError('barter.unsupported_file');
    const payload = verified.payload as { subjectId?: unknown };
    if (typeof payload?.subjectId !== 'string') throw new UiError('barter.subject_missing');
    const previous = (await coordinationRows()).find(row => row.id === payload.subjectId);
    live();
    await options.command('mutiny.coordination.ingest', { envelope: verified, expectedRevision: previous?.revision ?? 0 });
  }
  wantForm.addEventListener('submit', event => {
    event.preventDefault();
    // A queued action signs the submitted pair, even if the selects change while
    // another action or the fresh record read is pending.
    const offeringListingCid = offered.value;
    const requestedListingCid = requested.value;
    run(async () => {
      requireOrdinary();
      const current = await load();
      requireOrdinary();
      const local = current.listings.find(row => row.data.publicationCid === offeringListingCid && row.data.ownerId === session.principal && row.data.status === 'published' && row.data.barterOptIn && !current.unsentListingIds.includes(row.id));
      const peer = current.retained.find(row => row.data.cid === requestedListingCid && row.data.projection && !row.data.conflicted && row.data.ownerId !== session.principal);
      if (!local || !peer || !peer.data.projection || Date.parse(peer.data.projection.expiresAt) <= Date.now()) throw new UiError('barter.choose_items');
      const envelope = await signed(WANT_TYPE, { offeringListingCid, requestedListingCid, expiresAt: new Date(Date.now() + 7 * 86400000).toISOString() });
      await ingest(envelope); options.download(`want-${envelope.cid}.json`, envelope);
      options.message(t('barter.want_saved')); await refresh();
    });
  });
  file.addEventListener('change', () => {
    const selected = file.files?.[0];
    run(async () => {
      try {
        await ingest(await readJsonFile(selected, MAX_ENVELOPE_BYTES, { missing: 'barter.choose_file', tooLarge: 'barter.file_limit' }));
        options.message(t('barter.statement_saved')); await refresh();
      } finally { clearFileInput(file, selected); }
    });
  });

  async function match(): Promise<{ outcome: MatchingOutcome; now: number }> {
    requireOrdinary();
    const generation = ++matchGeneration;
    const checkActive = (): void => {
      if (destroyed || recoveryOnly || !ordinaryReady || generation !== matchGeneration) throw new MatchingWorkerError('CANCELLED');
    };
    // Install cancellation before reading records. The read itself is not interruptible;
    // never dispatch its result if the session or policy was invalidated meanwhile.
    const cancel = node('button', t('barter.cancel_matching')); cancel.type = 'button';
    cancel.addEventListener('click', () => { cancel.disabled = true; cancelMatching(); });
    root.append(cancel);
    summary.textContent = t('barter.reading');
    try {
      await new Promise<void>(resolve => setTimeout(resolve, 0));
      checkActive();
      const fresh = await load();
      await new Promise<void>(resolve => setTimeout(resolve, 0));
      checkActive();
      const current = policy();
      if (!current.enabled) throw new MatchingWorkerError('CANCELLED');
      const now = Date.now();
      const input: MatchingInput = { listingStatements: fresh.listingStatements, wantStatements: fresh.wantStatements,
        options: { now, localPrincipal: session.principal, optedIn: true, includeUnknownIdentities: true, blockedOwners: current.blockedOwners } };
      summary.textContent = t('barter.matching');
      const outcome = await matching.run(input);
      checkActive();
      return { outcome, now };
    } catch (error) {
      if (!destroyed) summary.textContent = t('barter.stopped');
      checkActive();
      throw error;
    } finally { cancel.remove(); }
  }

  async function discover(): Promise<void> {
    if (!trust.checked) throw new UiError('barter.choose_trust');
    const { outcome } = await match();
    const { result } = outcome;
    live(); suggestions.replaceChildren(node('h3', t('barter.suggestions_title')));
    suggestions.append(node('p', t('barter.suggestions_stats', { suggestions: result.suggestions.length, rejected: outcome.rejected, cutoff: String(result.stats.truncated) })));
    for (const suggestion of result.suggestions) {
      const article = node('article'); article.className = 'card';
      article.append(node('h4', t('barter.cycle', { parties: suggestion.legs.length })));
      const description = node('ol');
      for (const leg of suggestion.legs) description.append(node('li', t('barter.leg', { giver: short(leg.giverId), item: leg.inventoryItemId, receiver: short(leg.receiverId), value: money(String(leg.valueMinor), leg.currency) })));
      article.append(description, button(t('barter.propose'), async () => {
        const { outcome: latest, now: createdAt } = await match();
        live();
        if (!latest.result.suggestions.some(s => s.cycleKey === suggestion.cycleKey)) throw new UiError('barter.suggestion_stale');
        const proposal = await prepareProposal({ subjectId: ids.next(), coordinatorId: session.principal, revisionNo: 1, previousHash: null, legs: suggestion.legs, createdAt, consentDeadline: createdAt + 3600000, executionWindowMs: 86400000 }, createdAt);
        const envelope = await signed(PROPOSAL_TYPE, proposal.snapshot); await ingest(envelope);
        options.download(`proposal-${proposal.snapshot.subjectId}.json`, envelope);
        options.message(t('barter.proposed')); await refresh();
      })); suggestions.append(article);
    }
    summary.textContent = t('barter.found', { suggestions: result.suggestions.length, rejected: outcome.rejected });
  }

  async function refresh(): Promise<void> {
    if (recoveryOnly) await refreshRecovery(); else await refreshOrdinary();
  }
  async function refreshRecovery(): Promise<void> {
    live(); recoveryOnly = true; clearManagement(); suspendMatching();
    summary.textContent = t('barter.reading_recovery');
    try {
      await options.command('mutiny.coordination.refresh', { recoveryOnly: true }); live();
      const rows = await coordinationRows();
      const localHolds = await recoveryHolds(); live();
      renderManagement(rows, localHolds);
      summary.textContent = t('barter.recovery_only');
    } catch (error) {
      if (!destroyed) { clearManagement(); summary.textContent = t('barter.recovery_failed'); }
      throw error;
    }
  }
  async function recoveryHolds(): Promise<BarterInputs['holds']> {
    live();
    const rows = await options.query('mutiny.alpha.recovery_holds', {}) as BarterInputs['holds'];
    live(); return rows;
  }
  async function refreshOrdinary(): Promise<void> {
    const wasRecovery = recoveryOnly;
    clearManagement();
    summary.textContent = t('barter.refreshing');
    try {
      // Only an explicit ordinary-mode request can restore matching from recovery mode.
      if (wasRecovery) policy(true);
      await options.command('mutiny.coordination.refresh', {}); live();
      const inputs = await load();
      const rows = await coordinationRows(); live();
      recoveryOnly = false;
      renderOrdinaryInputs(inputs);
      renderManagement(rows, inputs.holds);
      ordinaryReady = true; wantForm.hidden = false; discoverButton.hidden = false; ordinaryButton.hidden = true;
    } catch (error) {
      if (!destroyed) {
        recoveryOnly = wasRecovery; clearManagement();
        if (wasRecovery) suspendMatching();
        summary.textContent = t('barter.ordinary_failed');
      }
      throw error;
    }
  }
  function renderOrdinaryInputs(inputs: BarterInputs): void {
    const placeholder = (select: HTMLSelectElement, label: string) => { const choice = node('option', label); choice.value = ''; select.append(choice); };
    placeholder(offered, t('barter.choose_offer')); placeholder(requested, t('barter.choose_request'));
    let unsent = 0;
    for (const row of inputs.listings) if (row.data.ownerId === session.principal && row.data.status === 'published' && row.data.barterOptIn && row.data.publicationCid && row.data.onHand === 1) {
      // The option value is a signed CID, so a row whose local terms differ from it is omitted rather than mislabelled.
      if (inputs.unsentListingIds.includes(row.id)) { unsent++; continue; }
      const choice = node('option', row.data.title); choice.value = row.data.publicationCid; offered.append(choice);
    }
    const blockedSet = new Set(lastBlockedOwners);
    for (const row of inputs.retained) {
      const p = row.data.projection;
      if (!p || row.data.conflicted || row.data.ownerId === session.principal || blockedSet.has(row.data.ownerId) || !p.barterOptIn || p.availability !== 'available' || Date.parse(p.expiresAt) <= Date.now()) continue;
      const choice = node('option', `${p.title} — ${short(p.ownerId)}`); choice.value = row.data.cid; requested.append(choice);
    }
    summary.textContent = t(unsent ? 'barter.wants_retained_unsent' : 'barter.wants_retained', { wants: inputs.wants.length, ...(unsent ? { unsent } : {}) });
  }
  function renderManagement(rows: Awaited<ReturnType<typeof coordinationRows>>, localHolds: BarterInputs['holds']): void {
    coordinations.replaceChildren(node('h3', t('barter.proposals_title')));
    for (const row of rows) renderCoordination(row);
    if (!rows.length) coordinations.append(node('p', t(recoveryOnly ? 'barter.no_recovery' : 'barter.no_proposals')));
    holds.replaceChildren(node('h3', t('barter.holds_title')));
    for (const hold of localHolds.filter(r => r.data.ownerId === session.principal && r.data.state === 'active' && Date.parse(r.data.expiresAt) > Date.now())) {
      const article = node('article');
      article.append(node('p', t('barter.hold', { item: hold.data.listingId, subject: hold.data.subjectId, until: formatWhen(hold.data.expiresAt) })));
      const related = rows.find(row => row.id === hold.data.subjectId && ['proposed', 'committed'].includes(row.data.state.status));
      article.append(button(t(related ? 'barter.withdraw_hold' : 'barter.release_hold'), async () => {
        const freshHold = (await recoveryHolds()).find(r => r.id === hold.id);
        const latestRows = await coordinationRows(); live();
        const freshRelated = latestRows.find(row => row.id === hold.data.subjectId && ['proposed', 'committed'].includes(row.data.state.status));
        if (!freshHold || freshHold.revision !== hold.revision || freshHold.data.subjectId !== hold.data.subjectId
          || Boolean(freshRelated) !== Boolean(related) || freshRelated?.data.state.proposal.revisionHash !== related?.data.state.proposal.revisionHash)
          throw new UiError('barter.hold_changed');
        if (freshRelated) {
          const proposal = freshRelated.data.state.proposal;
          const envelope = await signed(WITHDRAWAL_TYPE, { subjectId: freshRelated.id, revisionHash: proposal.revisionHash, revisionNo: proposal.snapshot.revisionNo, reason: 'dropout' });
          await ingest(envelope); live(); options.download(`withdrawal-${freshRelated.id}.json`, envelope);
          options.message(t('barter.hold_withdrawn'));
        } else {
          const released = z.object({ envelope: z.unknown().optional() }).parse(await options.command('bazaar.inventory.release', { holdId: hold.id, expectedRevision: hold.revision }));
          if (released.envelope) options.download(`reservation-release-${hold.id}.json`, released.envelope);
          options.message(t('barter.hold_released'));
        }
        await refresh();
      }));
      holds.append(article);
    }
  }
  function renderCoordination(row: StoredRecord<ReturnType<typeof coordinationRepo.schema.parse>>): void {
    const state = row.data.state; const proposal = state.proposal; const snapshot = proposal.snapshot;
    const article = node('article'); article.className = 'card';
    article.append(node('h4', t('barter.proposal', { id: short(row.id), status: stored('barter.status', state.status) })),
      node('p', t('barter.proposal_meta', { revision: snapshot.revisionNo, digest: proposal.revisionHash, deadline: formatWhen(snapshot.consentDeadline), reason: state.reason ?? '' })));
    const legs = node('ol');
    for (const leg of snapshot.legs) legs.append(node('li', t('barter.proposal_leg', { giver: short(leg.giverId), item: leg.inventoryItemId, receiver: short(leg.receiverId),
      consent: t(state.consentCids[leg.giverId] ? 'barter.signed' : 'barter.missing'), reservation: t(state.reservationCids[leg.giverId] ? 'barter.signed_claim' : 'barter.missing') })));
    article.append(legs);
    if (!recoveryOnly && state.status === 'proposed') article.append(node('p', t('barter.pending')));
    const actions = actionRow();
    actions.append(button(t('barter.download_evidence'), async () => {
      const latest = (await coordinationRows()).find(r => r.id === row.id);
      if (!latest) throw new UiError('barter.proposal_gone');
      for (const evidence of latest.data.state.evidence) options.download(`${evidence.envelope.type.split('/')[0]}-${evidence.envelope.cid}.json`, evidence.envelope);
      options.message(t('barter.evidence_requested'));
    }));
    if (!recoveryOnly && state.status === 'proposed' && snapshot.consentDeadline > Date.now()) {
      actions.append(button(t('barter.reserve'), async () => {
        requireOrdinary();
        const latest = await load(); requireOrdinary();
        const leg = snapshot.legs.find(l => l.giverId === session.principal);
        const listing = leg && latest.listings.find(r => r.id === leg.inventoryItemId);
        if (!leg || !listing || listing.data.publicationCid !== leg.listingCid || latest.unsentListingIds.includes(listing.id)) throw new UiError('barter.item_changed');
        const result = await options.command('bazaar.inventory.reserve', { listingId: listing.id, expectedRevision: listing.revision, holdId: ids.next(), subjectId: row.id, revisionHash: proposal.revisionHash, expiresAt: new Date(snapshot.consentDeadline + snapshot.executionWindowMs).toISOString() }) as { envelope: unknown };
        options.download(`reservation-${row.id}.json`, result.envelope);
        try { await ingest(result.envelope); }
        catch (error) { await refresh(); throw new UiError('barter.hold_import_failed', { params: { detail: describeError(error).text } }); }
        options.message(t('barter.reserved')); await refresh();
      }));
      actions.append(button(t('barter.consent'), async () => {
        requireOrdinary();
        if (!trust.checked) throw new UiError('barter.accept_identities');
        policy();
        const latest = (await coordinationRows()).find(r => r.id === row.id);
        if (!latest || latest.data.state.proposal.revisionHash !== proposal.revisionHash) throw new UiError('barter.proposal_changed');
        requireOrdinary();
        const result = await options.command('mutiny.alpha.consent', { subjectId: row.id, revisionHash: proposal.revisionHash, expectedRevision: latest.revision }) as { envelope: unknown };
        options.download(`consent-${row.id}.json`, result.envelope);
        options.message(t('barter.consented')); await refresh();
      }));
    }
    if (state.status === 'proposed' || state.status === 'committed') actions.append(button(t('barter.withdraw'), async () => {
      const envelope = await signed(WITHDRAWAL_TYPE, { subjectId: row.id, revisionHash: proposal.revisionHash, revisionNo: snapshot.revisionNo, reason: 'dropout' });
      await ingest(envelope); options.download(`withdrawal-${row.id}.json`, envelope);
      options.message(t('barter.withdrawn')); await refresh();
    }));
    article.append(actions);
    if (state.status === 'frozen') article.append(node('p', frozenExplanation(state.reason)));
    coordinations.append(article);
  }
  return {
    refresh,
    readBlockedOwners,
    setBlockedOwners(owners: readonly string[]) {
      if (destroyed) return;
      lastBlockedOwners = [...new Set(owners)];
      blocked.value = lastBlockedOwners.join('\n');
      options.setMatchingPolicy({ enabled: !recoveryOnly && trust.checked, blockedOwners: lastBlockedOwners });
    },
    destroy() { destroyed = true; ordinaryReady = false; matching.dispose(); options.setMatchingPolicy({ enabled: false, blockedOwners: [] }); container.replaceChildren(); },
  };
}
