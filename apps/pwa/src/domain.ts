// Everything the app needs only after a vault is opened: storage, domain modules and their views.
// main.ts imports this on first unlock or restore, so none of it is initial JavaScript (CTR-OBS-001 OBS-5).
export { productionBackupCodecs } from './backup-codecs.ts';
export { describeBackupCoverage, describeAttachmentCoverage, readBackupInspection } from './backup-coverage.ts';
export { protectVaultSession, runForSession } from './vault-session.ts';
export { defaultPeerSearch, parsePeerSearch } from './peer-search.ts';
export { createBarterRuntime } from './barter-runtime.ts';
export { mountBarter } from './barter.ts';
export { createMarketRuntime } from './market-runtime.ts';
export { mountMarket } from './market.ts';
export { mountNotifications } from './notifications.ts';
export { drainNotificationDelivery } from './notification-delivery.ts';
export { parseImportJson } from './import-json.ts';
export { listingHistory } from './listing-history.ts';
export { listingClosure } from './listing-closure.ts';
export { createListingMaintenance } from './listing-maintenance.ts';
export { mountListingEditor } from './listing-editor.ts';
export { mountLocationPreferences } from './location-preferences.ts';
export { mountBlindMatch } from './blindmatch.ts';
export { createLocalCandidateLoader } from './blindmatch-candidates.ts';
export { localNotificationDefinitions } from '../../../packages/notify/src/index.ts';
export { formatMoney } from '../../../packages/i18n/src/index.ts';
export { actorFor, createAppBus } from './app-bus.ts';
export { createOutboxDispatcher, createSystemClock, createUuidV7Generator, z } from '../../../packages/kernel/src/index.ts';
export { openVault } from '../../../packages/vault/src/index.ts';
export { signEnvelope, verifyEnvelope, MAX_ENVELOPE_BYTES } from '../../../packages/federation/src/index.ts';
export { bazaarDefinitions, listingSchema, archiveRecordRepo } from '../../../packages/bazaar/src/index.ts';
export { discoveryDefinitions, locationDefinitions } from '../../../packages/discovery/src/index.ts';
