import { createUuidV7Generator, z, type StoredRecord } from '../../../packages/kernel/src/index.ts';
import { signEnvelope, verifyEnvelope, MAX_ENVELOPE_BYTES } from '../../../packages/federation/src/index.ts';
import { publicKeyFromDid } from '../../../packages/identity/src/index.ts';
import { type UnlockedVault } from '../../../packages/vault/src/index.ts';
import { prepareProposal, parseWant, WANT_TYPE, PROPOSAL_TYPE, CONSENT_TYPE, RESERVATION_TYPE, RESERVATION_RELEASE_TYPE, WITHDRAWAL_TYPE, coordinationRepo, type CoordinationState } from '../../../packages/mutiny/src/index.ts';
import type { BarterInputs, MatchingPolicy } from './barter-runtime.ts';
import { createMatchingWorkerClient, MatchingWorkerError } from './matching-worker-client.ts';
import type { MatchingInput, MatchingOutcome } from './matching-worker-protocol.ts';

export interface BarterMountOptions {
  readonly container: HTMLElement;
  readonly session: UnlockedVault;
  readonly command: (name: string, input: unknown) => Promise<unknown>;
  readonly query: (name: string, input: unknown) => Promise<unknown>;
  readonly action: (fn: () => Promise<void>) => Promise<void>;
  readonly message: (text: string) => void;
  readonly download: (name: string, content: unknown) => void;
  readonly refreshListings: () => Promise<void>;
  readonly setMatchingPolicy: (policy: MatchingPolicy) => void;
  readonly onBlockedOwnersChange?: () => void;
}
function node<K extends keyof HTMLElementTagNameMap>(tag: K, text?: string): HTMLElementTagNameMap[K] {
  const element = document.createElement(tag);
  if (text !== undefined) element.textContent = text;
  return element;
}
const short = (value: string): string => value.length <= 24 ? value : `${value.slice(0, 12)}…${value.slice(-8)}`;
const ids = createUuidV7Generator();

function frozenExplanation(reason: string | null): string {
  const nextStep = ' Review the signed evidence with participants and explicitly negotiate a new proposal before continuing.';
  switch (reason) {
    case 'restore_requires_review':
      return 'This coordination was restored from a backup and needs manual review. It is not recommitted automatically.' + nextStep;
    case 'reservation_expired':
      return 'A signed inventory reservation expired, so this coordination is frozen.' + nextStep;
    case 'local_reservation_lost':
      return 'The required local inventory reservation is no longer available, so this coordination is frozen.' + nextStep;
    case 'reservation_released':
      return 'A participant signed a reservation release for this coordination, so it is frozen.' + nextStep;
    case 'conflicting_promise':
      return 'Conflicting signed commitments froze this coordination. No winner is chosen automatically.' + nextStep;
    case 'fork_detected':
      return 'Conflicting signed proposal revisions froze this coordination. No revision is chosen automatically.' + nextStep;
    default:
      return 'This coordination is frozen.' + nextStep;
  }
}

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
  root.setAttribute('aria-label', 'Local barter coordination');
  root.append(node('h2', 'Local barter coordination'), node('p', 'Exchange signed listing, want and coordination files with each participant. Nothing is delivered automatically. Local reservations do not guarantee global inventory exclusivity.'));
  const trustLabel = node('label');
  const trust = node('input'); trust.type = 'checkbox';
  trustLabel.append(trust, document.createTextNode(' Include unfamiliar signing identities in cycle discovery (a signature does not establish a person’s identity).'));
  root.append(trustLabel);
  const blockedLabel = node('label', 'Blocked signing identities (one did:key per line, current session)');
  const blocked = node('textarea'); blocked.rows = 2; blockedLabel.append(blocked); root.append(blockedLabel);
  const readBlockedOwners = (): readonly string[] => {
    live();
    const blockedOwners = blocked.value.split(/\s+/u).filter(Boolean);
    if (blockedOwners.length > 2000) throw new Error('Too many blocked identities');
    for (const principal of blockedOwners) publicKeyFromDid(principal);
    return blockedOwners;
  };
  const policy = (ordinary = !recoveryOnly): MatchingPolicy => {
    lastBlockedOwners = readBlockedOwners();
    const current = { enabled: ordinary && trust.checked, blockedOwners: lastBlockedOwners };
    options.setMatchingPolicy(current);
    return current;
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
  blocked.addEventListener('change', () => { invalidateBlockedOwners(); policyChanged(); });
  const wantForm = node('form');
  const offered = node('select'); offered.required = true;
  const requested = node('select'); requested.required = true;
  const offerLabel = node('label', 'I offer my published item'); offerLabel.append(offered);
  const requestLabel = node('label', 'I want this retained peer item'); requestLabel.append(requested);
  const wantSubmit = node('button', 'Sign and download this want'); wantSubmit.type = 'submit';
  wantForm.append(offerLabel, requestLabel, wantSubmit);
  root.append(wantForm, node('p', 'Wants become eligible after the specification’s 15-minute aging period. Each want expires after seven days. Import every referenced listing before discovering cycles.'));
  const fileLabel = node('label', 'Import a signed want, proposal, consent, reservation, reservation release or withdrawal JSON file');
  const file = node('input'); file.type = 'file'; file.accept = '.json,application/json'; fileLabel.append(file); root.append(fileLabel);
  const summary = node('p'); summary.setAttribute('role', 'status'); root.append(summary);
  const suggestions = node('div');
  const coordinations = node('div');
  const holds = node('div');
  const run = (fn: () => Promise<void>) => { void options.action(async () => {
    if (destroyed) throw new Error('This vault is locked');
    try { await fn(); }
    catch (error) {
      if (error instanceof MatchingWorkerError && error.code === 'CANCELLED' && !destroyed) {
        options.message('Matching was cancelled. No proposal or inventory commitment was created.');
        return;
      }
      throw error;
    }
  }); };
  const button = (label: string, fn: () => Promise<void>): HTMLButtonElement => {
    const b = node('button', label); b.type = 'button'; b.addEventListener('click', () => run(fn)); return b;
  };
  const discoverButton = button('Discover compatible cycles', discover);
  const ordinaryButton = button('Return to ordinary matching', refreshOrdinary);
  ordinaryButton.hidden = true;
  wantForm.hidden = true; discoverButton.hidden = true;
  root.append(button('Refresh barter records', refresh), button('Open recovery-only controls', refreshRecovery), ordinaryButton, discoverButton, suggestions, coordinations, holds);
  container.replaceChildren(root);

  function live(): void { if (destroyed) throw new Error('This vault is locked'); }
  function requireOrdinary(): void {
    live();
    if (recoveryOnly || !ordinaryReady) throw new Error('Refresh ordinary barter records successfully before matching or creating commitments.');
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
    if (page.nextCursor) throw new Error('Coordination list is incomplete; no recovery decision can be made.');
    return page.items.map(row => {
      const data = coordinationRepo.schema.parse(row.data);
      if (data.ownerId !== session.principal) throw new Error('Coordination owner does not match this vault.');
      return { ...row, data };
    });
  }
  async function ingest(envelope: unknown): Promise<void> {
    live();
    const verified = await verifyEnvelope(envelope);
    live();
    if (recoveryOnly) {
      if (verified.type !== WITHDRAWAL_TYPE && verified.type !== RESERVATION_RELEASE_TYPE) throw new Error('Recovery-only mode accepts signed withdrawals and reservation releases only.');
    } else {
      requireOrdinary(); policy();
    }
    if (verified.type === WANT_TYPE) { parseWant(verified.payload); await options.command('mutiny.want.retain', { envelope: verified }); return; }
    if (![PROPOSAL_TYPE, CONSENT_TYPE, RESERVATION_TYPE, RESERVATION_RELEASE_TYPE, WITHDRAWAL_TYPE].includes(verified.type)) throw new Error('Import listings using the peer listing control. Unsupported barter file type.');
    const payload = verified.payload as { subjectId?: unknown };
    if (typeof payload?.subjectId !== 'string') throw new Error('Coordination subject is missing');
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
      if (!local || !peer || !peer.data.projection || Date.parse(peer.data.projection.expiresAt) <= Date.now()) throw new Error('Choose currently published own and peer items.');
      const envelope = await signed(WANT_TYPE, { offeringListingCid, requestedListingCid, expiresAt: new Date(Date.now() + 7 * 86400000).toISOString() });
      await ingest(envelope); options.download(`want-${envelope.cid}.json`, envelope);
      options.message('Want signed and saved locally. Share its file and the referenced listings; matching starts after the 15-minute aging period.'); await refresh();
    });
  });
  file.addEventListener('change', () => {
    const selected = file.files?.[0];
    run(async () => {
      try {
        if (!selected) throw new Error('Choose a signed JSON file');
        if (selected.size > MAX_ENVELOPE_BYTES) throw new Error('File exceeds the 1 MiB statement limit');
        await ingest(JSON.parse(await selected.text()) as unknown); options.message('Signed statement verified and saved locally.'); await refresh();
      } finally { if (file.files?.[0] === selected) file.value = ''; }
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
    const cancel = node('button', 'Cancel matching'); cancel.type = 'button';
    cancel.addEventListener('click', () => { cancel.disabled = true; cancelMatching(); });
    root.append(cancel);
    summary.textContent = 'Reading signed records for matching…';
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
      summary.textContent = 'Matching signed records in the background…';
      const outcome = await matching.run(input);
      checkActive();
      return { outcome, now };
    } catch (error) {
      if (!destroyed) summary.textContent = 'Matching stopped. Discover again to retry.';
      checkActive();
      throw error;
    } finally { cancel.remove(); }
  }

  async function discover(): Promise<void> {
    if (!trust.checked) throw new Error('Explicitly choose whether to include unfamiliar signing identities before discovery.');
    const { outcome } = await match();
    const { result } = outcome;
    live(); suggestions.replaceChildren(node('h3', 'Suggestions — no commitment'));
    suggestions.append(node('p', `${result.suggestions.length} suggestions; ${outcome.rejected} wants excluded; search cutoff: ${result.stats.truncated}. Time-limited results can vary between devices.`));
    for (const suggestion of result.suggestions) {
      const article = node('article'); article.className = 'card';
      article.append(node('h4', `${suggestion.legs.length}-party cycle`));
      const description = node('ol');
      for (const leg of suggestion.legs) description.append(node('li', `${short(leg.giverId)} gives item ${leg.inventoryItemId} to ${short(leg.receiverId)} (${leg.valueMinor} minor units ${leg.currency}).`));
      article.append(description, button('Propose this exact cycle', async () => {
        const { outcome: latest, now: createdAt } = await match();
        live();
        if (!latest.result.suggestions.some(s => s.cycleKey === suggestion.cycleKey)) throw new Error('This suggestion is no longer admissible. Discover again.');
        const proposal = await prepareProposal({ subjectId: ids.next(), coordinatorId: session.principal, revisionNo: 1, previousHash: null, legs: suggestion.legs, createdAt, consentDeadline: createdAt + 3600000, executionWindowMs: 86400000 }, createdAt);
        const envelope = await signed(PROPOSAL_TYPE, proposal.snapshot); await ingest(envelope);
        options.download(`proposal-${proposal.snapshot.subjectId}.json`, envelope);
        options.message('Immutable proposal signed and saved. No consent or reservation was created. Participants have one hour to consent, followed by a one-day execution window.'); await refresh();
      })); suggestions.append(article);
    }
    summary.textContent = `${result.suggestions.length} matching suggestions found; no consent, reservation or inventory commitment was created. ${outcome.rejected} wants excluded. Suggestions are local and may change.`;
  }

  async function refresh(): Promise<void> {
    if (recoveryOnly) await refreshRecovery(); else await refreshOrdinary();
  }
  async function refreshRecovery(): Promise<void> {
    live(); recoveryOnly = true; clearManagement(); suspendMatching();
    summary.textContent = 'Reading local recovery records…';
    try {
      await options.command('mutiny.coordination.refresh', { recoveryOnly: true }); live();
      const rows = await coordinationRows();
      const localHolds = await recoveryHolds(); live();
      renderManagement(rows, localHolds);
      summary.textContent = 'Recovery only: review evidence, withdraw or release local holds. No matching or new commitment actions are available.';
    } catch (error) {
      if (!destroyed) { clearManagement(); summary.textContent = 'Recovery records could not be read completely. Refresh to retry.'; }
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
    summary.textContent = 'Refreshing ordinary barter records…';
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
        summary.textContent = 'Ordinary barter records could not be read completely. Open recovery-only controls to manage local holds.';
      }
      throw error;
    }
  }
  function renderOrdinaryInputs(inputs: BarterInputs): void {
    const placeholder = (select: HTMLSelectElement, label: string) => { const choice = node('option', label); choice.value = ''; select.append(choice); };
    placeholder(offered, 'Select your offered item'); placeholder(requested, 'Select the peer item you want');
    let unsent = 0;
    for (const row of inputs.listings) if (row.data.ownerId === session.principal && row.data.status === 'published' && row.data.barterOptIn && row.data.publicationCid && row.data.onHand === 1) {
      // The option value is a signed CID, so a row whose local terms differ from it is omitted rather than mislabelled.
      if (inputs.unsentListingIds.includes(row.id)) { unsent++; continue; }
      const choice = node('option', row.data.title); choice.value = row.data.publicationCid; offered.append(choice);
    }
    for (const row of inputs.retained) {
      const p = row.data.projection;
      if (!p || row.data.conflicted || row.data.ownerId === session.principal || !p.barterOptIn || p.availability !== 'available' || Date.parse(p.expiresAt) <= Date.now()) continue;
      const choice = node('option', `${p.title} — ${short(p.ownerId)}`); choice.value = row.data.cid; requested.append(choice);
    }
    summary.textContent = `${inputs.wants.length} signed wants retained. Listings and wants remain local until you share their files.${unsent ? ` ${unsent} published item(s) with local edits not yet re-published cannot be offered.` : ''}`;
  }
  function renderManagement(rows: Awaited<ReturnType<typeof coordinationRows>>, localHolds: BarterInputs['holds']): void {
    coordinations.replaceChildren(node('h3', 'Proposals and coordination'));
    for (const row of rows) renderCoordination(row);
    if (!rows.length) coordinations.append(node('p', recoveryOnly ? 'No local proposals to recover.' : 'No proposals. Discover a cycle or import a proposal that names your principal.'));
    holds.replaceChildren(node('h3', 'Local inventory reservations'));
    for (const hold of localHolds.filter(r => r.data.ownerId === session.principal && r.data.state === 'active' && Date.parse(r.data.expiresAt) > Date.now())) {
      const article = node('article');
      article.append(node('p', `Item ${hold.data.listingId} reserved for ${hold.data.subjectId} until ${hold.data.expiresAt}. This is a local hold.`));
      const related = rows.find(row => row.id === hold.data.subjectId && ['proposed', 'committed'].includes(row.data.state.status));
      article.append(button(related ? 'Withdraw and release my hold' : 'Release orphaned local hold', async () => {
        const freshHold = (await recoveryHolds()).find(r => r.id === hold.id);
        const latestRows = await coordinationRows(); live();
        const freshRelated = latestRows.find(row => row.id === hold.data.subjectId && ['proposed', 'committed'].includes(row.data.state.status));
        if (!freshHold || freshHold.revision !== hold.revision || freshHold.data.subjectId !== hold.data.subjectId
          || Boolean(freshRelated) !== Boolean(related) || freshRelated?.data.state.proposal.revisionHash !== related?.data.state.proposal.revisionHash)
          throw new Error('Reservation or proposal changed. Refresh before releasing it.');
        if (freshRelated) {
          const proposal = freshRelated.data.state.proposal;
          const envelope = await signed(WITHDRAWAL_TYPE, { subjectId: freshRelated.id, revisionHash: proposal.revisionHash, revisionNo: proposal.snapshot.revisionNo, reason: 'dropout' });
          await ingest(envelope); live(); options.download(`withdrawal-${freshRelated.id}.json`, envelope);
          options.message('Withdrawal saved and local hold released. Share the signed withdrawal with every participant.');
        } else {
          const released = z.object({ envelope: z.unknown().optional() }).parse(await options.command('bazaar.inventory.release', { holdId: hold.id, expectedRevision: hold.revision }));
          if (released.envelope) options.download(`reservation-release-${hold.id}.json`, released.envelope);
          options.message('Orphaned local hold released and signed release file downloaded. Share it explicitly with affected peers.');
        }
        await refresh();
      }));
      holds.append(article);
    }
  }
  function renderCoordination(row: StoredRecord<ReturnType<typeof coordinationRepo.schema.parse>>): void {
    const state = row.data.state; const proposal = state.proposal; const snapshot = proposal.snapshot;
    const article = node('article'); article.className = 'card';
    article.append(node('h4', `Proposal ${short(row.id)} · ${state.status}`), node('p', `Revision ${snapshot.revisionNo}, digest ${proposal.revisionHash}. Consent deadline ${new Date(snapshot.consentDeadline).toISOString()}. ${state.reason ?? ''}`));
    const legs = node('ol');
    for (const leg of snapshot.legs) legs.append(node('li', `${short(leg.giverId)} gives ${leg.inventoryItemId} to ${short(leg.receiverId)}. Consent: ${state.consentCids[leg.giverId] ? 'signed' : 'missing'}; reservation: ${state.reservationCids[leg.giverId] ? 'signed claim' : 'missing'}.`));
    article.append(legs);
    article.append(button('Download all signed evidence files', async () => {
      const latest = (await coordinationRows()).find(r => r.id === row.id);
      if (!latest) throw new Error('Proposal no longer exists');
      for (const evidence of latest.data.state.evidence) options.download(`${evidence.envelope.type.split('/')[0]}-${evidence.envelope.cid}.json`, evidence.envelope);
      options.message('Evidence files requested for download. Browser settings may require allowing multiple downloads. Share every file with participants.');
    }));
    if (!recoveryOnly && state.status === 'proposed' && snapshot.consentDeadline > Date.now()) {
      article.append(button('Reserve my item and download signed claim', async () => {
        requireOrdinary();
        const latest = await load(); requireOrdinary();
        const leg = snapshot.legs.find(l => l.giverId === session.principal);
        const listing = leg && latest.listings.find(r => r.id === leg.inventoryItemId);
        if (!leg || !listing || listing.data.publicationCid !== leg.listingCid || latest.unsentListingIds.includes(listing.id)) throw new Error('Your proposed item changed. Renegotiate this proposal.');
        const result = await options.command('bazaar.inventory.reserve', { listingId: listing.id, expectedRevision: listing.revision, holdId: ids.next(), subjectId: row.id, revisionHash: proposal.revisionHash, expiresAt: new Date(snapshot.consentDeadline + snapshot.executionWindowMs).toISOString() }) as { envelope: unknown };
        options.download(`reservation-${row.id}.json`, result.envelope);
        try { await ingest(result.envelope); }
        catch (error) { await refresh(); throw new Error(`The local hold was saved and its file downloaded, but coordination import failed. Release it below or retry importing the file. ${error instanceof Error ? error.message : ''}`); }
        options.message('Your item is reserved locally. Share the signed reservation. Consent is still a separate action.'); await refresh();
      }));
      article.append(button('I consent to this exact proposal', async () => {
        requireOrdinary();
        if (!trust.checked) throw new Error('Explicitly accept the included signing identities before consenting.');
        policy();
        const latest = (await coordinationRows()).find(r => r.id === row.id);
        if (!latest || latest.data.state.proposal.revisionHash !== proposal.revisionHash) throw new Error('Proposal changed; review its new terms first.');
        requireOrdinary();
        const result = await options.command('mutiny.alpha.consent', { subjectId: row.id, revisionHash: proposal.revisionHash, expectedRevision: latest.revision }) as { envelope: unknown };
        options.download(`consent-${row.id}.json`, result.envelope);
        options.message('Your explicit consent was saved and downloaded. Share it with all participants; remote delivery is unknown.'); await refresh();
      }));
    }
    if (state.status === 'proposed' || state.status === 'committed') article.append(button('Withdraw from this proposal', async () => {
      const envelope = await signed(WITHDRAWAL_TYPE, { subjectId: row.id, revisionHash: proposal.revisionHash, revisionNo: snapshot.revisionNo, reason: 'dropout' });
      await ingest(envelope); options.download(`withdrawal-${row.id}.json`, envelope);
      options.message('Withdrawal saved locally. Share it with every participant. This cannot undo a physical exchange.'); await refresh();
    }));
    if (state.status === 'frozen') article.append(node('p', frozenExplanation(state.reason)));
    coordinations.append(article);
  }
  return { refresh, readBlockedOwners, destroy() { destroyed = true; ordinaryReady = false; matching.dispose(); options.setMatchingPolicy({ enabled: false, blockedOwners: [] }); container.replaceChildren(); } };
}
