import { describe, it, expect } from 'vitest';
import * as fc from 'fast-check';
import fs from 'node:fs';
import path from 'node:path';
import { createFakeClock, createLogger, createMetricsRegistry, isAppError, ok, unwrap } from '@classrup/kernel';
import {
  FEDERATION_PORTABLE_ERRORS,
  MAX_PORTABLE_ENVELOPE_BYTES,
  MAX_PARTICIPANTS_PAYLOAD_BYTES,
  MAX_INBOUND_STRING_CODE_POINTS,
  ALLOWLISTS,
  STATEMENT_REGISTRY,
  type StatementPublisherPort,
  type RoleResolutionResolvers,
  type DelegatedRoleRecord,
  allowlistFor,
  buildDraft,
  previewDraft,
  validateInbound,
  toMirrorView,
  entryFor,
  registryEntry,
  allTypes,
  exportRegistry,
  roleFor,
  createRoleResolverPort,
  subjectKeyOf,
  maxAgeOf,
  conflictsWith,
  snapToPublicCell,
  assertPublicCell,
  assertCoarseTime,
} from './index.ts';

const DID_A = 'did:key:z6MkpTHR8VNsBxYAAWHut2Geadd9jSwuBV8xRoAnwWsdvktH';
const DID_B = 'did:key:z6MkhaXgBZDvotDkL5257faiztiGiC2QtKLGpbnnEGta2doK';
const DID_C = 'did:key:z6MkrJVnaZkeFzdQyMZu1cgjg7k1pZZ6pvBQ7XJPt4swbTQ2';
const RELAY_ID_1 = 'relay:abrq5gguqtrwbwrgupnsqfxm7b';
const RELAY_ID_2 = 'relay:4uxxpspglt72i7qxcnsd3gjeo2';
const RELAY_KEY_1 = 'did:key:z6Mkw5Q3G5r4dK2m9dP6n1o5r2n8u4r9o7y3t2b1v5k8m9q2';
const RELAY_KEY_2 = 'did:key:z6Mkx7R9W3y1nP4m8t6v2b5k9z3c7x1p4n8m2v6k9z3r5t8y';
const TENANT_ID = '0192f3a4-1111-7000-8000-0000000000a1';
const CATEGORY_ID = '0192f3a4-1111-7000-8000-0000000000c1';
const LISTING_ID = '0192f3a4-2222-7000-8000-0000000000b1';
const OFFERING_ID = '0192f3a4-3333-7000-8000-0000000000d1';
const BASE_HOUR = '2026-11-04T10:00:00.000Z';
const FINE_TIME = '2026-11-04T10:23:45.678Z';
const TEST_PORTABLE_DOCS = new Map([
  [DID_A, { did: DID_A, activeKeys: [DID_A] }],
  [DID_B, { did: DID_B, activeKeys: [DID_B] }],
  [DID_C, { did: DID_C, activeKeys: [DID_C] }],
]);

function makeListingSource(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    listingId: LISTING_ID,
    kind: 'sell',
    title: 'Commuter Bicycle 54cm',
    description: 'Clean steel frame commuter bike ready for daily riding.',
    categoryId: CATEGORY_ID,
    condition: 'good',
    media: [
      { ref: 'blob:sha256-photo1', alt: 'Side view of blue bicycle' },
      { ref: 'blob:sha256-photo2', decorative: true },
    ],
    tags: ['bicycle', 'commuter'],
    locale: 'en-US',
    regionCell: 'u33db',
    tenantId: TENANT_ID,
    listingRevision: 2,
    publishedAt: FINE_TIME,
    expiresAt: '2026-12-04T10:45:12.000Z',
    inStock: true,
    barterAcceptable: true,
    mailboxHints: [{ relayId: RELAY_ID_1, mailboxId: 'mb-seller-01' }],
    federationOptIn: true,
    variants: [
      { variantId: 'var-1', label: '54cm Blue', attributes: { color: 'blue' }, price: { amount: 25000, currency: 'EUR' }, inStock: true },
    ],
    sell: {
      askingPrice: { amount: 25000, currency: 'EUR' },
      acceptedCurrencies: ['EUR', 'USDC'],
      paymentMethods: ['cash', 'crypto'],
      cryptoAssets: [{ code: 'USDC', chainId: 'eip155:8453' }],
      negotiable: true,
      pickup: true,
      delivery: false,
      deliveryNote: 'Local pickup near station',
    },
    // Private/internal fields that MUST be stripped:
    minOffer: { amount: 18000, currency: 'EUR' },
    pickupNote: 'Ring bell #4',
    quantities: { total: 1, reserved: 0 },
    holds: [],
    status: 'published',
    closeReason: null,
    currentPublicationId: 'pub-1',
    drafts: ['d-1'],
    offers: ['o-1'],
    ...overrides,
  };
}

function makeProfileSource(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    did: DID_A,
    displayPseudonym: 'RiverTrader',
    bio: 'Local tool sharer and cyclist.',
    languages: ['en', 'de'],
    regionCell: 'u33dc',
    mailboxHints: [{ relayId: RELAY_ID_1, mailboxId: 'mb-river-01' }],
    publishedAt: FINE_TIME,
    federationOptIn: true,
    privateNotes: 'Internal vault note',
    contactMemo: 'Never publish',
    ...overrides,
  };
}

function makeServiceOfferingSource(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    offeringId: OFFERING_ID,
    providerId: DID_A,
    listingId: LISTING_ID,
    skillCodes: ['bike_repair', 'wheel_truing'],
    rateType: 'hourly',
    rate: { amount: 4500, currency: 'EUR' },
    minBillableMinutes: 30,
    serviceAreaCell: 'u33db',
    providerTimeZone: 'Europe/Berlin',
    remoteCapable: false,
    credentials: [
      {
        label: 'Certified Bike Mechanic',
        issuer: 'Velotech Guild',
        year: 2024,
        attestation: 'att-123',
        evidenceAttachmentId: 'att-secret-pdf-99',
      },
    ],
    seq: 3,
    prev: 'sha256-prev-offering',
    publishedAt: FINE_TIME,
    federationOptIn: true,
    internalMarginRate: 0.15,
    ...overrides,
  };
}

function makeRentalOfferingSource(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    offeringId: OFFERING_ID,
    ownerId: DID_A,
    listingId: LISTING_ID,
    rates: { daily: { amount: 1500, currency: 'EUR' } },
    quantity: 2,
    durations: ['day', 'week'],
    buffers: { beforeMinutes: 30, afterMinutes: 30 },
    leadTimeMinutes: 120,
    horizonDays: 60,
    timeZone: 'Europe/Berlin',
    blackoutDates: ['2026-12-25'],
    lateFee: { daily: { amount: 2000, currency: 'EUR' } },
    cancellationPolicy: 'moderate',
    declaredValue: { amount: 30000, currency: 'EUR' },
    checklistTemplate: [
      { id: 'c1', label: 'Frame undamaged', secretCheckKey: 'vault-only' },
      { id: 'c2', label: 'Brakes responsive' },
    ],
    pickupAreaCell: 'u33db',
    revision: 4,
    federationOptIn: true,
    storageBinCode: 'A-19',
    ...overrides,
  };
}

function makeBusyBlocksSource(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    offeringId: OFFERING_ID,
    fromUtc: '2026-11-04T10:12:00.000Z',
    toUtc: '2026-11-10T18:45:00.000Z',
    intervals: [
      {
        start: '2026-11-05T09:15:30.000Z',
        end: '2026-11-05T11:20:00.000Z',
        unitsBusy: 1,
        renterDid: DID_B,
        bookingId: 'bk-secret-1',
      },
      {
        start: '2026-11-06T14:00:00.000Z',
        end: '2026-11-06T16:00:00.000Z',
        unitsBusy: 2,
      },
    ],
    federationOptIn: true,
    internalNotes: 'Private calendar dump',
    ...overrides,
  };
}

describe('F11.S01.M01 Portable Records & Statement Registry (PS-083)', () => {
  it('TEST-PS-083-09.T01 builds drafts for all 5 portable types with allowlisted P0 members only and no envelope seq/prev', () => {
    const cases: Array<{ type: string; author: string; record: Record<string, unknown> }> = [
      { type: 'classrup.bazaar.listing/v1', author: DID_A, record: makeListingSource() },
      { type: 'classrup.identity.profile/v1', author: DID_A, record: makeProfileSource() },
      { type: 'classrup.services.offering/v1', author: DID_A, record: makeServiceOfferingSource() },
      { type: 'classrup.rentals.offering/v1', author: DID_A, record: makeRentalOfferingSource() },
      { type: 'classrup.rentals.busy_blocks/v1', author: DID_A, record: makeBusyBlocksSource() },
    ];

    for (const c of cases) {
      const res = buildDraft({
        type: c.type,
        author: c.author,
        createdAt: FINE_TIME,
        record: c.record,
      });
      expect(res.ok, c.type).toBe(true);
      if (!res.ok) continue;

      const { draft, fieldClasses } = res.value;
      expect('seq' in draft).toBe(false);
      expect('prev' in draft).toBe(false);
      expect(draft.v).toBe(1);
      expect(draft.createdAt).toBe(BASE_HOUR);

      const allow = allowlistFor(c.type);
      expect(allow).toBeDefined();
      const allowedKeys = new Set(allow?.allowedFields ?? []);
      for (const key of Object.keys(draft.payload)) {
        expect(allowedKeys.has(key), `${c.type} unexpected key ${key}`).toBe(true);
        expect(fieldClasses[key]).toBe('P0');
      }
    }
  });

  it('TEST-PS-083-09.T02 property fuzzes random extra fields and geohash lengths 1..12 via fast-check', () => {
    const extraKeyArb = fc.stringMatching(/^[a-z]{3,12}Extra$/);
    const extraValArb = fc.oneof(
      fc.stringMatching(/^[a-z0-9 ]{1,20}$/),
      fc.integer({ min: 0, max: 10000 }),
      fc.boolean(),
    );
    const geohashChars = '0123456789bcdefghjkmnpqrstuvwxyz'.split('');
    const geohashArb = fc
      .array(fc.constantFrom(...geohashChars), { minLength: 1, maxLength: 12 })
      .map((chars) => chars.join(''));

    fc.assert(
      fc.property(
        fc.dictionary(extraKeyArb, extraValArb, { minKeys: 1, maxKeys: 6 }),
        geohashArb,
        (extras, rawGeohash) => {
          let cellChecks = 0;
          const trackedAssertCell = (cell: string) => {
            cellChecks += 1;
            return assertPublicCell(cell);
          };

          const source = makeListingSource({
            ...extras,
            regionCell: rawGeohash,
          });
          const res = buildDraft(
            {
              type: 'classrup.bazaar.listing/v1',
              author: DID_A,
              createdAt: FINE_TIME,
              record: source,
            },
            { assertPublicCell: trackedAssertCell },
          );

          if (rawGeohash.length >= 4) {
            expect(res.ok).toBe(true);
            expect(cellChecks).toBe(1);
            if (res.ok) {
              const allowed = new Set(ALLOWLISTS['classrup.bazaar.listing/v1'].allowedFields);
              for (const k of Object.keys(res.value.draft.payload)) {
                expect(allowed.has(k)).toBe(true);
                expect(k in extras).toBe(false);
              }
              const cell = String(res.value.draft.payload['regionCell'] ?? '');
              expect(cell.length).toBeLessThanOrEqual(5);
              expect(cell.length).toBeGreaterThanOrEqual(4);
              expect(rawGeohash.startsWith(cell)).toBe(true);
            }
          } else {
            expect(res.ok).toBe(false);
            expect(cellChecks).toBe(1);
          }
        },
      ),
      { numRuns: 200 },
    );
  });

  it('TEST-PS-083-09.T03 snaps geohash-7 to 5-char L2 cell with locationLevel L2 and refuses lat/lon, homeAddress, and email', () => {
    const snapped = buildDraft({
      type: 'classrup.bazaar.listing/v1',
      author: DID_A,
      createdAt: BASE_HOUR,
      record: makeListingSource({ regionCell: 'u33db8f' }),
    });
    expect(snapped.ok).toBe(true);
    if (snapped.ok) {
      expect(snapped.value.draft.payload['regionCell']).toBe('u33db');
      expect(snapped.value.locationLevel).toBe('L2');
      expect(snapped.value.draft.ext.locationLevel).toBe('L2');
    }

    const forbiddenCases = [
      makeListingSource({ lat: 52.52, lon: 13.405 }),
      makeListingSource({ location: { latitude: 52.52, longitude: 13.405 } }),
      makeListingSource({ homeAddress: '123 Secret Strasse, Berlin' }),
      makeListingSource({ email: 'seller@secret-example.org' }),
      makeProfileSource({ homeAddress: 'Apartment 4B' }),
      makeProfileSource({ email: 'me@example.org' }),
    ];

    for (const bad of forbiddenCases) {
      const type = 'did' in bad ? 'classrup.identity.profile/v1' : 'classrup.bazaar.listing/v1';
      const r = buildDraft({ type, author: DID_A, createdAt: BASE_HOUR, record: bad });
      expect(r.ok).toBe(false);
      if (!r.ok) {
        expect(isAppError(r.error)).toBe(true);
        expect(r.error.code).toBe('FEDERATION_EXPORT_FORBIDDEN_FIELD');
      }
    }
  });

  it('TEST-PS-083-09.T04 refuses export with FEDERATION_NOT_OPTED_IN when federationOptIn is false or omitted', () => {
    const rFalse = buildDraft({
      type: 'classrup.bazaar.listing/v1',
      author: DID_A,
      createdAt: BASE_HOUR,
      record: makeListingSource({ federationOptIn: false }),
    });
    expect(rFalse.ok).toBe(false);
    if (!rFalse.ok) expect(rFalse.error.code).toBe('FEDERATION_NOT_OPTED_IN');

    const noOptIn = makeListingSource();
    delete noOptIn['federationOptIn'];
    const rMissing = buildDraft({
      type: 'classrup.bazaar.listing/v1',
      author: DID_A,
      createdAt: BASE_HOUR,
      record: noOptIn,
    });
    expect(rMissing.ok).toBe(false);
    if (!rMissing.ok) expect(rMissing.error.code).toBe('FEDERATION_NOT_OPTED_IN');

    const rPrivateProfile = buildDraft({
      type: 'classrup.identity.profile/v1',
      author: DID_A,
      createdAt: BASE_HOUR,
      record: makeProfileSource({ federationOptIn: false }),
    });
    expect(rPrivateProfile.ok).toBe(false);
    if (!rPrivateProfile.ok) expect(rPrivateProfile.error.code).toBe('FEDERATION_NOT_OPTED_IN');
  });

  it('TEST-PS-083-09.T05 rejects images carrying EXIF/GPS or unstripped metadata with FEDERATION_EXPORT_FORBIDDEN_FIELD', () => {
    const jpegWithExif = new Uint8Array([0xff, 0xd8, 0xff, 0xe1, 0x00, 0x10, 0x45, 0x78, 0x69, 0x66]);
    const rBytes = buildDraft({
      type: 'classrup.bazaar.listing/v1',
      author: DID_A,
      createdAt: BASE_HOUR,
      record: makeListingSource({
        media: [{ ref: 'blob:sha256-photo1', alt: 'Bike', bytes: jpegWithExif }],
      }),
    });
    expect(rBytes.ok).toBe(false);
    if (!rBytes.ok) expect(rBytes.error.code).toBe('FEDERATION_EXPORT_FORBIDDEN_FIELD');

    const rFlag = buildDraft({
      type: 'classrup.bazaar.listing/v1',
      author: DID_A,
      createdAt: BASE_HOUR,
      record: makeListingSource({
        media: [{ ref: 'blob:sha256-photo1', alt: 'Bike', gps: true }],
      }),
    });
    expect(rFlag.ok).toBe(false);
    if (!rFlag.ok) expect(rFlag.error.code).toBe('FEDERATION_EXPORT_FORBIDDEN_FIELD');
  });

  it('TEST-PS-083-09.T06 previews redacted draft payload, field classes, locationLevel, and byte size before signing', () => {
    const res = previewDraft({
      type: 'classrup.bazaar.listing/v1',
      author: DID_A,
      createdAt: FINE_TIME,
      record: makeListingSource({ regionCell: 'u33db99' }),
    });
    expect(res.ok).toBe(true);
    if (res.ok) {
      expect(res.value.locationLevel).toBe('L2');
      expect(res.value.payload['regionCell']).toBe('u33db');
      expect(res.value.createdAt).toBe(BASE_HOUR);
      expect(res.value.bytes).toBeLessThanOrEqual(MAX_PORTABLE_ENVELOPE_BYTES);
      expect(res.value.droppedFields).toContain('minOffer');
      expect(res.value.droppedFields).toContain('pickupNote');
    }
  });

  it('TEST-PS-083-09.T07 rejects inbound unknown types (V01), unknown payload fields, unsupported schema versions (V08), >64 KiB payloads (V07), and verifies static import isolation', () => {
    const built = buildDraft({
      type: 'classrup.bazaar.listing/v1',
      author: DID_A,
      createdAt: BASE_HOUR,
      record: makeListingSource(),
    });
    expect(built.ok).toBe(true);
    if (!built.ok) return;

    const baseEnv = { ...built.value.draft, seq: 1, prev: null, cid: 'sha256-test', sig: 'sig-test' };

    const rExtra = validateInbound({
      ...baseEnv,
      payload: { ...baseEnv.payload, secretInternalNote: 'leak' },
    });
    expect(rExtra.ok).toBe(false);
    if (!rExtra.ok) expect(rExtra.error.code).toBe('FEDERATION_PAYLOAD_INVALID');

    const rBadVer = validateInbound({ ...baseEnv, v: 2 as 1 });
    expect(rBadVer.ok).toBe(false);
    if (!rBadVer.ok) expect(rBadVer.error.code).toBe('UNSUPPORTED_SCHEMA_VERSION');

    const rBadTypeVer = validateInbound({ ...baseEnv, type: 'classrup.bazaar.listing/v99' });
    expect(rBadTypeVer.ok).toBe(false);
    if (!rBadTypeVer.ok) expect(rBadTypeVer.error.code).toBe('UNSUPPORTED_SCHEMA_VERSION');

    const rUnknownType = validateInbound({ ...baseEnv, type: 'classrup.unknown.widget/v1' });
    expect(rUnknownType.ok).toBe(false);
    if (!rUnknownType.ok) expect(rUnknownType.error.code).toBe('FEDERATION_SIGNER_ROLE_INVALID');

    const huge = validateInbound({
      ...baseEnv,
      payload: { ...baseEnv.payload, description: 'a'.repeat(70_000) },
    });
    expect(huge.ok).toBe(false);
    if (!huge.ok) expect(huge.error.code).toBe('PAYLOAD_TOO_LARGE');

    // Static boundary scan: production files must not import node:*, @classrup/discovery, or non-index cross-submodule files
    const portableDir = path.resolve(import.meta.dirname);
    const dedupDir = path.resolve(import.meta.dirname, '../../relay_sync/dedup');
    for (const dir of [portableDir, dedupDir]) {
      for (const file of fs.readdirSync(dir)) {
        if (!file.endsWith('.ts') || file.endsWith('.test.ts')) continue;
        const src = fs.readFileSync(path.join(dir, file), 'utf8');
        expect(src).not.toMatch(/from\s+['"]node:/);
        expect(src).not.toMatch(/from\s+['"]@classrup\/discovery['"]/);
        const crossImports = [...src.matchAll(/from\s+['"](\.\.\/[^'"]+)['"]/g)].map((m) => m[1]!);
        for (const imp of crossImports) {
          expect(imp.endsWith('/index.ts') || imp.endsWith('/envelope.ts')).toBe(true);
        }
      }
    }
  });

  it('TEST-PS-083-09.T08 rejects missing alt/decorative on listing media, invalid required portable payload fields, and verifies structured event/metrics compliance', () => {
    const metrics = createMetricsRegistry();
    const logs: Array<Record<string, unknown>> = [];
    const logger = createLogger({
      level: 'info',
      clock: createFakeClock(BASE_HOUR),
      sink: (line) => logs.push(JSON.parse(line) as Record<string, unknown>),
    });

    const badMedia = buildDraft(
      {
        type: 'classrup.bazaar.listing/v1',
        author: DID_A,
        createdAt: BASE_HOUR,
        record: makeListingSource({
          media: [{ ref: 'blob:sha256-photo1', decorative: false }],
        }),
      },
      { metrics, logger },
    );
    expect(badMedia.ok).toBe(false);
    if (!badMedia.ok) expect(badMedia.error.code).toBe('FEDERATION_PAYLOAD_INVALID');
    expect(metrics.value('classrup_federation_draft_total', { outcome: 'invalid' })).toBe(1);
    expect(logs.some((l) => l['msg'] === 'federation.draft.refused')).toBe(true);

    const built = buildDraft({
      type: 'classrup.bazaar.listing/v1',
      author: DID_A,
      createdAt: BASE_HOUR,
      record: makeListingSource(),
    });
    expect(built.ok).toBe(true);
    if (!built.ok) return;

    const inboundMissingTitle = validateInbound({
      ...built.value.draft,
      seq: 1,
      prev: null,
      payload: { ...built.value.draft.payload, title: undefined },
    });
    expect(inboundMissingTitle.ok).toBe(false);
    if (!inboundMissingTitle.ok) expect(inboundMissingTitle.error.code).toBe('FEDERATION_PAYLOAD_INVALID');
  });

  it('TEST-PS-083-09.T09 enforces inbound geo precision<=5 (FEDERATION_PAYLOAD_INVALID), rejects lat/lon, checks coarse UTC hour time, and DISCOVERY_PRECISION_FORBIDDEN on export', () => {
    const builtListing = buildDraft({
      type: 'classrup.bazaar.listing/v1',
      author: DID_A,
      createdAt: BASE_HOUR,
      record: makeListingSource(),
    });
    expect(builtListing.ok).toBe(true);
    if (!builtListing.ok) return;

    const exportBadCell = buildDraft({
      type: 'classrup.bazaar.listing/v1',
      author: DID_A,
      createdAt: BASE_HOUR,
      record: makeListingSource({ regionCell: 'u3' }),
    });
    expect(exportBadCell.ok).toBe(false);
    if (!exportBadCell.ok) expect(exportBadCell.error.code).toBe('DISCOVERY_PRECISION_FORBIDDEN');

    const tooPreciseListing = validateInbound({
      ...builtListing.value.draft,
      seq: 1,
      prev: null,
      payload: { ...builtListing.value.draft.payload, regionCell: 'u33db8f' },
    });
    expect(tooPreciseListing.ok).toBe(false);
    if (!tooPreciseListing.ok) expect(tooPreciseListing.error.code).toBe('FEDERATION_PAYLOAD_INVALID');

    const badGeoProfile = validateInbound({
      v: 1,
      type: 'classrup.identity.profile/v1',
      author: DID_A,
      createdAt: BASE_HOUR,
      seq: 1,
      prev: null,
      payload: {
        did: DID_A,
        displayPseudonym: 'RiverTrader',
        region: { geohash: 'u33db8' },
      },
      ext: { stream: 'pub', audience: 'public' },
    });
    expect(badGeoProfile.ok).toBe(false);
    if (!badGeoProfile.ok) expect(badGeoProfile.error.code).toBe('FEDERATION_PAYLOAD_INVALID');

    const latLonExt = validateInbound({
      ...builtListing.value.draft,
      seq: 1,
      prev: null,
      ext: { stream: 'pub', audience: 'public', lat: 52.5, lon: 13.4 },
    });
    expect(latLonExt.ok).toBe(false);
    if (!latLonExt.ok) expect(latLonExt.error.code).toBe('FEDERATION_PAYLOAD_INVALID');

    const fineCreatedAt = validateInbound({
      ...builtListing.value.draft,
      seq: 1,
      prev: null,
      createdAt: FINE_TIME,
    });
    expect(fineCreatedAt.ok).toBe(false);
    if (!fineCreatedAt.ok) expect(fineCreatedAt.error.code).toBe('FEDERATION_PAYLOAD_INVALID');
  });

  it('TEST-PS-083-09.T10 produces immutable inbound mirror projections stripping non-mirror metadata and rejects unbranded/unstored mirrors', () => {
    const built = buildDraft({
      type: 'classrup.services.offering/v1',
      author: DID_A,
      createdAt: BASE_HOUR,
      record: makeServiceOfferingSource(),
    });
    expect(built.ok).toBe(true);
    if (!built.ok) return;

    const env = { ...built.value.draft, seq: 7, prev: 'sha256-prev-env', cid: 'sha256-svc-cid', sig: 'sig-1' };
    const validated = validateInbound(env);
    expect(validated.ok).toBe(true);
    if (!validated.ok) return;

    const mirror = unwrap(toMirrorView(validated.value));
    expect(mirror.kind).toBe('service_offering');
    expect(mirror.type).toBe('classrup.services.offering/v1');
    expect(mirror.remote).toBe(true);
    expect(mirror.readOnly).toBe(true);
    expect(mirror.author).toBe(DID_A);
    expect(mirror.cid).toBe('sha256-svc-cid');
    expect(mirror.seq).toBe(7);
    expect(mirror.recordKey).toBe(`classrup.services.offering/v1:${OFFERING_ID}`);
    expect(mirror.fields).toEqual(validated.value.payload);
    expect(Object.isFrozen(mirror)).toBe(true);

    const forged = toMirrorView({ ...validated.value } as unknown as Parameters<typeof toMirrorView>[0]);
    expect(forged.ok).toBe(false);
  });

  it('TEST-PS-083-09.T11 covers every canonical statement type across all domains and resolves aliases cleanly', () => {
    const types = allTypes();
    expect(types.length).toBeGreaterThanOrEqual(80);
    expect(entryFor('classrup.bazaar.listing/v1')?.owner).toBe('F01.S01.M03');
    expect(entryFor('classrup.comms.offer_card/v1')?.owner).toBe('F08.S02.M01');
    expect(entryFor('classrup.services.quote_request/v1')?.owner).toBe('F03.S02.M01');
    expect(entryFor('classrup.identity.portable_doc/v1')?.owner).toBe('F07.S02.M01');
    expect(entryFor('classrup.identity.recovery_kit_notice/v1')?.owner).toBe('F07.S01.M03');
    expect(entryFor('classrup.federation.ack/v1')?.acknowledger).toBe('none');
    expect(entryFor('classrup.unknown.made_up/v1')).toBeUndefined();

    const aliasAccept = entryFor('classrup.bazaar.negotiation_accept/v1');
    expect(aliasAccept?.aliasOf).toBe('classrup.comms.consent/v1');
    const resolvedAccept = entryFor('classrup.bazaar.negotiation_accept/v1', { followAlias: true });
    expect(resolvedAccept?.type).toBe('classrup.comms.consent/v1');

    const aliasRelease = entryFor('classrup.mutiny.reservation_release/v1', { followAlias: true });
    expect(aliasRelease?.type).toBe('classrup.bazaar.reservation_release/v1');
  });

  it('TEST-PS-083-09.T12 strictly separates principal and relay key classes in roleFor (V10)', () => {
    const resolvers: RoleResolutionResolvers = {
      pinnedRelayKeys: new Map([[RELAY_ID_1, [RELAY_KEY_1]]]),
      keyClassResolver: (key) => (key === RELAY_KEY_1 ? 'relay' : 'principal'),
    };

    // Relay-only statement signed by a principal key -> rejected
    const principalOnRelayStmt = roleFor(
      'classrup.federation.relay_removal/v1',
      {
        envelope: {
          author: DID_A,
          payload: { relayId: RELAY_ID_1, targetCid: 'sha256-t1', reason: 'policy' },
          ext: { signerKey: DID_A },
        },
      },
      resolvers,
    );
    expect(principalOnRelayStmt.ok).toBe(false);
    if (!principalOnRelayStmt.ok) expect(principalOnRelayStmt.error.code).toBe('FEDERATION_SIGNER_ROLE_INVALID');

    // Principal statement signed by a relay key -> rejected
    const relayOnPrincipalStmt = roleFor(
      'classrup.bazaar.listing/v1',
      {
        envelope: {
          author: RELAY_KEY_1,
          payload: { listingId: LISTING_ID },
          ext: { signerKey: RELAY_KEY_1 },
        },
      },
      resolvers,
    );
    expect(relayOnPrincipalStmt.ok).toBe(false);
    if (!relayOnPrincipalStmt.ok) expect(relayOnPrincipalStmt.error.code).toBe('FEDERATION_SIGNER_ROLE_INVALID');
  });

  it('TEST-PS-083-09.T13 verifies delegated authority_list 14-day anchor via proposalReceipt, supersedes old lists, checks coSignerId, and verifies 10k buildDraft throughput/metrics (V13)', () => {
    const publisher = DID_A;
    const decider = DID_B;
    const removedDecider = DID_C;
    const resolvers: RoleResolutionResolvers = {
      portableDocs: TEST_PORTABLE_DOCS,
      authorityLists: new Map([
        [
          publisher,
          [
            {
              publisherId: publisher,
              version: 1,
              anchoredAt: '2026-10-01T00:00:00.000Z',
              entries: [
                { key: decider, role: 'decider', firstListedReceiptAt: '2026-10-01T00:00:00.000Z' },
                { key: removedDecider, role: 'decider', firstListedReceiptAt: '2026-10-01T00:00:00.000Z' },
              ],
            },
            {
              publisherId: publisher,
              version: 2,
              anchoredAt: '2026-10-10T00:00:00.000Z',
              entries: [{ key: decider, role: 'decider', firstListedReceiptAt: '2026-10-01T00:00:00.000Z' }],
            },
          ],
        ],
      ]),
    };

    const validDecision = roleFor(
      'classrup.governance.policy_decision/v1',
      {
        envelope: {
          author: decider,
          payload: {
            publisherId: publisher,
            proposalId: 'p1',
            proposalReceipt: '2026-10-18T00:00:00.000Z',
            decidedAt: '2026-10-20T00:00:00.000Z',
          },
          ext: { signerKey: decider },
        },
        receiptAt: '2026-10-20T00:00:00.000Z',
      },
      resolvers,
    );
    expect(validDecision.ok).toBe(true);

    // Removed decider in superseded latest list anchored <= proposalReceipt MUST be rejected
    const removedRes = roleFor(
      'classrup.governance.policy_decision/v1',
      {
        envelope: {
          author: removedDecider,
          payload: {
            publisherId: publisher,
            proposalId: 'p1',
            proposalReceipt: '2026-10-18T00:00:00.000Z',
            decidedAt: '2026-10-20T00:00:00.000Z',
          },
          ext: { signerKey: removedDecider },
        },
        receiptAt: '2026-10-20T00:00:00.000Z',
      },
      resolvers,
    );
    expect(removedRes.ok).toBe(false);

    // Missing proposalReceipt does NOT fallback to decidedAt
    const missingReceipt = roleFor(
      'classrup.governance.policy_decision/v1',
      {
        envelope: {
          author: decider,
          payload: { publisherId: publisher, proposalId: 'p1', decidedAt: '2026-10-20T00:00:00.000Z' },
          ext: { signerKey: decider },
        },
      },
      resolvers,
    );
    expect(missingReceipt.ok).toBe(false);

    const tooRecent = roleFor(
      'classrup.governance.policy_decision/v1',
      {
        envelope: {
          author: decider,
          payload: {
            publisherId: publisher,
            proposalId: 'p1',
            proposalReceipt: '2026-10-10T00:00:00.000Z',
            decidedAt: '2026-10-12T00:00:00.000Z',
          },
          ext: { signerKey: decider },
        },
        receiptAt: '2026-10-12T00:00:00.000Z',
      },
      resolvers,
    );
    expect(tooRecent.ok).toBe(false);
    if (!tooRecent.ok) expect(tooRecent.error.code).toBe('FEDERATION_SIGNER_ROLE_INVALID');

    const selfDecision = roleFor(
      'classrup.governance.policy_decision/v1',
      {
        envelope: {
          author: publisher,
          payload: {
            publisherId: publisher,
            proposalId: 'p1',
            proposalReceipt: '2026-10-18T00:00:00.000Z',
            decidedAt: '2026-10-20T00:00:00.000Z',
          },
          ext: { signerKey: publisher },
        },
        receiptAt: '2026-10-20T00:00:00.000Z',
      },
      resolvers,
    );
    expect(selfDecision.ok).toBe(false);
    if (!selfDecision.ok) expect(selfDecision.error.code).toBe('FEDERATION_SIGNER_ROLE_INVALID');

    // policy_cosign/v1 verifies coSignerId matches author/signer
    const mismatchedCosign = roleFor(
      'classrup.governance.policy_cosign/v1',
      {
        envelope: {
          author: decider,
          payload: {
            publisherId: publisher,
            coSignerId: DID_C,
            proposalReceipt: '2026-10-18T00:00:00.000Z',
            decidedAt: '2026-10-20T00:00:00.000Z',
          },
          ext: { signerKey: decider },
        },
      },
      resolvers,
    );
    expect(mismatchedCosign.ok).toBe(false);

    // 10k 4 KiB buildDraft load & metrics test
    const metrics = createMetricsRegistry();
    const bigDesc = 'A'.repeat(4096);
    const loadSource = makeListingSource({ description: bigDesc });
    const startMs = performance.now();
    for (let i = 0; i < 10_000; i += 1) {
      const d = buildDraft({ type: 'classrup.bazaar.listing/v1', author: DID_A, createdAt: BASE_HOUR, record: loadSource }, { metrics });
      if (!d.ok) throw new Error('unexpected buildDraft error');
    }
    const elapsedMs = performance.now() - startMs;
    expect(elapsedMs).toBeLessThan(10_000);
    expect(metrics.value('classrup_federation_draft_total', { outcome: 'ok' })).toBe(10_000);
  });

  it('TEST-PS-083-09.T14 validates relay operator keys for transparency drafts/reports (including nested draft.payload.relayId and context.targetRelayId), move.kind, and blocks self-review (V13)', () => {
    const resolvers: RoleResolutionResolvers = {
      portableDocs: TEST_PORTABLE_DOCS,
      operatorKeys: new Map([[RELAY_ID_1, [DID_A, DID_B]]]),
      compilerResolver: () => DID_A,
    };

    const okReport = roleFor(
      'classrup.governance.transparency_report/v1',
      {
        envelope: {
          author: DID_B,
          payload: { draft: { payload: { relayId: RELAY_ID_1 } }, draftCid: 'sha256-draft-1', contentCid: 'sha256-cnt-1' },
          ext: { signerKey: DID_B },
        },
        draftAuthor: DID_A,
      },
      resolvers,
    );
    expect(okReport.ok).toBe(true);

    const okViaTargetRelay = roleFor(
      'classrup.governance.transparency_report/v1',
      {
        envelope: {
          author: DID_B,
          payload: { draftCid: 'sha256-draft-1', contentCid: 'sha256-cnt-1' },
          ext: { signerKey: DID_B },
        },
        targetRelayId: RELAY_ID_1,
        draftAuthor: DID_A,
      },
      resolvers,
    );
    expect(okViaTargetRelay.ok).toBe(true);

    const selfReview = roleFor(
      'classrup.governance.transparency_report/v1',
      {
        envelope: {
          author: DID_A,
          payload: { relayId: RELAY_ID_1, draftCid: 'sha256-draft-1', contentCid: 'sha256-cnt-1' },
          ext: { signerKey: DID_A },
        },
        draftAuthor: DID_A,
      },
      resolvers,
    );
    expect(selfReview.ok).toBe(false);
    if (!selfReview.ok) expect(selfReview.error.code).toBe('FEDERATION_SIGNER_ROLE_INVALID');

    const nonOperator = roleFor(
      'classrup.governance.transparency_draft/v1',
      {
        envelope: {
          author: DID_C,
          payload: { relayId: RELAY_ID_1, contentCid: 'sha256-cnt-1' },
          ext: { signerKey: DID_C },
        },
      },
      resolvers,
    );
    expect(nonOperator.ok).toBe(false);
    if (!nonOperator.ok) expect(nonOperator.error.code).toBe('FEDERATION_SIGNER_ROLE_INVALID');

    const relayMove = roleFor(
      'classrup.federation.move/v1',
      {
        envelope: {
          author: RELAY_KEY_1,
          payload: { kind: 'relay', fromRelay: RELAY_ID_1, toRelay: RELAY_ID_2, relayId: RELAY_ID_1 },
          ext: { signerKey: RELAY_KEY_1 },
        },
      },
      { pinnedRelayKeys: new Map([[RELAY_ID_1, [RELAY_KEY_1]]]) },
    );
    expect(relayMove.ok).toBe(true);
  });

  it('TEST-PS-083-09.T15 validates named relay pinned keys and relayKeyHistory 7-day rotation overlap', () => {
    const resolvers: RoleResolutionResolvers = {
      pinnedRelayKeys: new Map([[RELAY_ID_1, [RELAY_KEY_2]]]),
      relayKeyHistory: new Map([
        [
          RELAY_ID_1,
          [
            {
              key: RELAY_KEY_1,
              status: 'retired',
              validFrom: '2026-10-01T00:00:00.000Z',
              retiredAt: '2026-11-01T00:00:00.000Z',
              overlapUntil: '2026-11-08T00:00:00.000Z',
            },
            {
              key: RELAY_KEY_2,
              status: 'active',
              validFrom: '2026-11-01T00:00:00.000Z',
            },
          ],
        ],
      ]),
    };

    const goodReceipt = roleFor(
      'classrup.platform.relay_receipt/v1',
      {
        envelope: {
          author: RELAY_KEY_2,
          payload: { relayId: RELAY_ID_1, destination: `${RELAY_ID_1}/index` },
          ext: { signerKey: RELAY_KEY_2 },
        },
      },
      resolvers,
    );
    expect(goodReceipt.ok).toBe(true);

    // Retired previous key accepted within 7-day rotation overlap window for relay_identity
    const withinOverlap = roleFor(
      'classrup.federation.relay_identity/v1',
      {
        envelope: {
          author: RELAY_KEY_1,
          payload: { relayId: RELAY_ID_1, baseUrl: 'https://relay.example', relayKey: RELAY_KEY_2 },
          ext: { signerKey: RELAY_KEY_1 },
        },
        receiptAt: '2026-11-05T00:00:00.000Z',
      },
      resolvers,
    );
    expect(withinOverlap.ok).toBe(true);

    // Expired past 7-day overlap window rejected
    const pastOverlap = roleFor(
      'classrup.federation.relay_identity/v1',
      {
        envelope: {
          author: RELAY_KEY_1,
          payload: { relayId: RELAY_ID_1, baseUrl: 'https://relay.example', relayKey: RELAY_KEY_2 },
          ext: { signerKey: RELAY_KEY_1 },
        },
        receiptAt: '2026-11-10T00:00:00.000Z',
      },
      resolvers,
    );
    expect(pastOverlap.ok).toBe(false);

    const wrongKey = roleFor(
      'classrup.platform.relay_receipt/v1',
      {
        envelope: {
          author: 'did:key:z6MkUnknownRelayKey123456',
          payload: { relayId: RELAY_ID_1, destination: `${RELAY_ID_1}/index` },
          ext: { signerKey: 'did:key:z6MkUnknownRelayKey123456' },
        },
      },
      resolvers,
    );
    expect(wrongKey.ok).toBe(false);
    if (!wrongKey.ok) expect(wrongKey.error.code).toBe('FEDERATION_SIGNER_ROLE_INVALID');
  });

  it('TEST-PS-083-09.T16 satisfies StatementPublisherPort contract and validates all registry rows', async () => {
    const published: Array<unknown> = [];
    const port: StatementPublisherPort = {
      publish: async (input) => {
        published.push(input);
        return ok({
          cid: 'sha256-published',
          seq: 1,
          prev: null,
          stream: input.stream ?? 'pub',
          syncState: 'prepared',
          envelope: {
            v: 1,
            type: input.type,
            cid: 'sha256-published',
            author: DID_A,
            createdAt: BASE_HOUR,
            seq: 1,
            prev: null,
            payload: input.payload,
            sig: 'sig-1',
          },
        });
      },
      issueTombstone: async (input) => {
        published.push(input);
        return ok({
          cid: 'sha256-tombstone',
          seq: 2,
          prev: 'sha256-published',
          stream: 'pub',
          syncState: 'prepared',
          envelope: {
            v: 1,
            type: 'classrup.federation.tombstone/v1',
            cid: 'sha256-tombstone',
            author: DID_A,
            createdAt: BASE_HOUR,
            seq: 2,
            prev: 'sha256-published',
            payload: { targetCid: input.targetCid ?? input.targetRecordKey, reason: input.reason },
            sig: 'sig-2',
          },
        });
      },
    };

    const draftRes = buildDraft({
      type: 'classrup.bazaar.listing/v1',
      author: DID_A,
      createdAt: BASE_HOUR,
      record: makeListingSource(),
    });
    expect(draftRes.ok).toBe(true);
    if (!draftRes.ok) return;

    const pubRes = await port.publish({
      type: draftRes.value.draft.type,
      audience: 'public',
      payload: draftRes.value.draft.payload,
      stream: draftRes.value.draft.ext.stream,
      sourceRecordId: LISTING_ID,
    });
    expect(pubRes.ok).toBe(true);

    const tombRes = await port.issueTombstone({ targetRecordKey: `classrup.bazaar.listing/v1:${LISTING_ID}`, reason: 'owner_withdrawn' });
    expect(tombRes.ok).toBe(true);
    expect(published.length).toBe(2);

    // Every single registry entry conforms to schema fields & audience rules
    for (const row of Object.values(STATEMENT_REGISTRY)) {
      expect(row.type.startsWith('classrup.')).toBe(true);
      expect(row.owner.length).toBeGreaterThan(0);
      expect(['P0', 'P1', 'P2']).toContain(row.privacyClass);
      expect(['none', 'counterparty', 'destination_relay', 'as_target']).toContain(row.acknowledger);
    }
    expect(entryFor('classrup.auctions.auction/v1')?.audience).toBe('public');
    expect(entryFor('classrup.auctions.bid/v1')?.audience).toBe('relay');
    expect(entryFor('classrup.mutiny.item_valuation_projection/v1')?.audience).toBe('public');
  });

  it('TEST-PS-083-09.T17 checks comms.consent/v1 via SubjectCanonicalizerPort.partyRole and reservation cycle giver rules', () => {
    const resolvers: RoleResolutionResolvers = {
      portableDocs: TEST_PORTABLE_DOCS,
      subjectCanonicalizers: new Map([
        [
          'bazaar_negotiation',
          {
            canonicalBytes: () => new Uint8Array([1, 2, 3]),
            currentRevision: () => ({ revisionNo: 1, revisionHash: 'sha256-r1' }),
            partyRole: (_ref, did) => (did === DID_B ? 'buyer' : 'none'),
          },
        ],
      ]),
    };

    const validConsent = roleFor(
      'classrup.comms.consent/v1',
      {
        envelope: {
          author: DID_B,
          payload: {
            subjectType: 'bazaar_negotiation',
            subjectRef: 'neg-1',
            statementKey: 'consent.bazaar.negotiation.accept.v1',
          },
          ext: { signerKey: DID_B },
        },
      },
      resolvers,
    );
    expect(validConsent.ok).toBe(true);

    const invalidParty = roleFor(
      'classrup.comms.consent/v1',
      {
        envelope: {
          author: DID_C,
          payload: {
            subjectType: 'bazaar_negotiation',
            subjectRef: 'neg-1',
            statementKey: 'consent.bazaar.negotiation.accept.v1',
          },
          ext: { signerKey: DID_C },
        },
      },
      resolvers,
    );
    expect(invalidParty.ok).toBe(false);
    if (!invalidParty.ok) expect(invalidParty.error.code).toBe('FEDERATION_SIGNER_ROLE_INVALID');

    const cycleNonGiver = roleFor(
      'classrup.bazaar.reservation/v1',
      {
        envelope: {
          author: DID_A,
          payload: { listingId: LISTING_ID, holder: { type: 'cycle', id: 'cyc-1' } },
          ext: { signerKey: DID_A },
        },
        cycleGivers: [DID_B],
      },
      { portableDocs: TEST_PORTABLE_DOCS },
    );
    expect(cycleNonGiver.ok).toBe(false);
  });

  it('TEST-PS-083-09.T18 runs release privacy sweep across all 5 record types with P1-P4, homeAddress, coords, and contacts', () => {
    const leakPayloads = [
      { key: 'homeAddress', val: '42 Secret Ave' },
      { key: 'email', val: 'private@classrup.test' },
      { key: 'phoneNumber', val: '+491701234567' },
      { key: 'lat', val: 52.52 },
      { key: 'lon', val: 13.405 },
    ];
    const builders: Array<{ type: string; record: Record<string, unknown> }> = [
      { type: 'classrup.bazaar.listing/v1', record: makeListingSource() },
      { type: 'classrup.identity.profile/v1', record: makeProfileSource() },
      { type: 'classrup.services.offering/v1', record: makeServiceOfferingSource() },
      { type: 'classrup.rentals.offering/v1', record: makeRentalOfferingSource() },
      { type: 'classrup.rentals.busy_blocks/v1', record: makeBusyBlocksSource() },
    ];

    for (const b of builders) {
      const cleanRes = buildDraft({ type: b.type, author: DID_A, createdAt: FINE_TIME, record: b.record });
      expect(cleanRes.ok).toBe(true);
      if (cleanRes.ok) {
        const raw = JSON.stringify(cleanRes.value.draft);
        expect(raw).not.toContain('Secret');
        expect(raw).not.toContain('minOffer');
        expect(raw).not.toContain('evidenceAttachmentId');
        expect(raw).not.toContain(DID_B);
      }

      for (const leak of leakPayloads) {
        const res = buildDraft({
          type: b.type,
          author: DID_A,
          createdAt: BASE_HOUR,
          record: { ...b.record, [leak.key]: leak.val },
        });
        expect(res.ok).toBe(false);
        if (!res.ok) {
          expect(res.error.code).toBe('FEDERATION_EXPORT_FORBIDDEN_FIELD');
        }
      }
    }
  });

  it('TEST-PS-083-09.T19 ensures rejected field values never appear in AppError params, fields, or message (PS-083-04.R02)', () => {
    const secretEmail = 'very-sensitive-address@private.example';
    const secretStreet = '742 Evergreen Private Blvd';
    const res1 = buildDraft({
      type: 'classrup.bazaar.listing/v1',
      author: DID_A,
      createdAt: BASE_HOUR,
      record: makeListingSource({ email: secretEmail }),
    });
    expect(res1.ok).toBe(false);
    if (!res1.ok) {
      const serialized = JSON.stringify(res1.error);
      expect(serialized).not.toContain(secretEmail);
    }

    const res2 = buildDraft({
      type: 'classrup.identity.profile/v1',
      author: DID_A,
      createdAt: BASE_HOUR,
      record: makeProfileSource({ homeAddress: secretStreet }),
    });
    expect(res2.ok).toBe(false);
    if (!res2.ok) {
      const serialized = JSON.stringify(res2.error);
      expect(serialized).not.toContain(secretStreet);
    }
  });

  it('TEST-PS-083-09.T20 ignores caller expectedRole hints per F16.S01.M01 RoleResolverPort contract', () => {
    const res = roleFor('classrup.moderation.reasons/v1', {
      envelope: {
        author: DID_A,
        payload: { relayId: RELAY_ID_1 },
        ext: { signerKey: DID_A },
      },
      expectedRole: 'listing_author',
    });
    expect(res.ok).toBe(false);
    if (!res.ok) expect(res.error.code).toBe('FEDERATION_SIGNER_ROLE_INVALID');

    const port = createRoleResolverPort();
    const validWithHint = port.roleFor(
      'classrup.bazaar.listing/v1',
      {
        envelope: {
          author: DID_A,
          payload: { listingId: LISTING_ID },
          ext: { signerKey: DID_A },
        },
        expectedRole: 'relay_operator',
      },
      { portableDocs: TEST_PORTABLE_DOCS },
    );
    expect(validWithHint.ok).toBe(true);
    if (validWithHint.ok) expect(validWithHint.value.role).toBe('listing author');
  });

  it('TEST-PS-083-09.T21 validates maxAge durations across statement registry entries', () => {
    expect(maxAgeOf('classrup.bazaar.listing/v1')).toBe(120 * 86_400_000);
    expect(maxAgeOf('classrup.identity.profile/v1')).toBe(400 * 86_400_000);
    expect(maxAgeOf('classrup.services.offering/v1')).toBe(400 * 86_400_000);
    expect(maxAgeOf('classrup.rentals.offering/v1')).toBe(400 * 86_400_000);
    expect(maxAgeOf('classrup.rentals.busy_blocks/v1')).toBe(1 * 86_400_000);
    expect(maxAgeOf('classrup.federation.ack/v1')).toBe(60 * 86_400_000);
    expect(maxAgeOf('classrup.federation.peer_offer/v1')).toBe(14 * 86_400_000);
    expect(maxAgeOf('classrup.federation.relay_identity/v1')).toBe(30 * 86_400_000);
    expect(maxAgeOf('classrup.federation.blocklist/v1')).toBe(180 * 86_400_000);
    expect(maxAgeOf('classrup.federation.move/v1')).toBe(210 * 86_400_000);
    expect(maxAgeOf('classrup.federation.move_cancel/v1')).toBe(210 * 86_400_000);
    expect(maxAgeOf('classrup.moderation.moderation_key/v1')).toBe(120 * 86_400_000);
    expect(maxAgeOf('classrup.services.availability_summary/v1')).toBeNull();
    expect(maxAgeOf('classrup.governance.policy_comment/v1')).toBe(45 * 86_400_000);
    expect(maxAgeOf('classrup.governance.policy_cosign/v1')).toBe(60 * 86_400_000);
    expect(maxAgeOf('classrup.notify.quiet_hours_mirror/v1')).toBe(400 * 86_400_000);
    expect(maxAgeOf('classrup.federation.tombstone/v1')).toBeNull();
  });

  it('TEST-PS-083-09.T22 derives deterministic commitment subjectKeys from statement envelopes', () => {
    expect(
      subjectKeyOf('classrup.bazaar.reservation/v1', {
        author: DID_A,
        payload: { items: [{ listingId: LISTING_ID, variantId: 'v2' }] },
      }),
    ).toBe(`reservation:${LISTING_ID}:v2`);

    expect(
      subjectKeyOf('classrup.bazaar.reservation/v1', {
        author: DID_A,
        payload: { items: [{ listingId: LISTING_ID }] },
      }),
    ).toBe(`reservation:${LISTING_ID}:_`);

    expect(
      subjectKeyOf('classrup.federation.move/v1', {
        author: DID_A,
        payload: { subjectDid: DID_A, toRelay: RELAY_ID_2 },
      }),
    ).toBe(`move:${DID_A}`);

    expect(
      subjectKeyOf('classrup.federation.move/v1', {
        author: DID_A,
        payload: { subject: DID_B, toRelay: RELAY_ID_2 },
      }),
    ).toBe(`move:${DID_B}`);

    expect(
      subjectKeyOf('classrup.comms.consent/v1', {
        author: DID_A,
        payload: {
          subjectType: 'bazaar_negotiation',
          subjectRef: 'neg-42',
          statementKey: 'consent.bazaar.negotiation.accept.v1',
        },
      }),
    ).toBe('consent:bazaar_negotiation:neg-42:consent.bazaar.negotiation.accept.v1');

    expect(
      subjectKeyOf('classrup.commerce.deal/v1', {
        author: DID_A,
        payload: { dealId: 'deal-99' },
      }),
    ).toBe('deal:deal-99');
  });

  it('TEST-PS-083-09.T23 floors UTC timestamps via publicTime, ceils busy_blocks interval ends to full hours, and rejects undeclared fine timestamps', () => {
    const busyRes = buildDraft({
      type: 'classrup.rentals.busy_blocks/v1',
      author: DID_A,
      createdAt: '2026-11-04T10:59:59.999Z',
      record: makeBusyBlocksSource(),
    });
    expect(busyRes.ok).toBe(true);
    if (busyRes.ok) {
      expect(busyRes.value.draft.createdAt).toBe('2026-11-04T10:00:00.000Z');
      expect(busyRes.value.draft.payload['fromUtc']).toBe('2026-11-04T10:00:00.000Z');
      expect(busyRes.value.draft.payload['toUtc']).toBe('2026-11-10T18:00:00.000Z');
      const intervals = busyRes.value.draft.payload['intervals'] as Array<{ start: string; end: string; unitsBusy: number }>;
      expect(intervals[0]?.start).toBe('2026-11-05T09:00:00.000Z');
      expect(intervals[0]?.end).toBe('2026-11-05T12:00:00.000Z'); // 11:20 raised to 12:00
      expect(intervals[1]?.start).toBe('2026-11-06T14:00:00.000Z');
      expect(intervals[1]?.end).toBe('2026-11-06T16:00:00.000Z'); // exact hour preserved
    }

    const undeclaredFine = buildDraft({
      type: 'classrup.bazaar.listing/v1',
      author: DID_A,
      createdAt: BASE_HOUR,
      record: makeListingSource({ exactBookedAt: FINE_TIME }),
    });
    expect(undeclaredFine.ok).toBe(false);
    if (!undeclaredFine.ok) expect(undeclaredFine.error.code).toBe('FEDERATION_EXPORT_FORBIDDEN_FIELD');

    expect(assertCoarseTime(BASE_HOUR).ok).toBe(true);
    expect(assertCoarseTime(FINE_TIME).ok).toBe(false);
    expect(snapToPublicCell('u33db7x')).toBe('u33db');
  });

  it('TEST-PS-083-09.T24 validates registry export structure, subjectKey/version metadata, and audience defaults across all entries', () => {
    const exported = exportRegistry();
    expect(exported.version).toBe(1);
    expect(exported.entries.length).toBe(Object.keys(STATEMENT_REGISTRY).length);

    for (const row of exported.entries) {
      if (row.aliasOf) {
        const target = entryFor(row.aliasOf);
        expect(target).toBeDefined();
        expect(row.roleResolution).toBe(target?.roleResolution);
        expect(row.maxAgeDays).toBe(target?.maxAgeDays);
        continue;
      }
      expect((row.subjectKey ?? '').length).toBeGreaterThan(0);
      expect((row.versionField ?? '').length).toBeGreaterThan(0);
      if (row.audience === 'public' || row.audience === 'relay_to_relay' || row.audience === 'relay_local') {
        expect(row.privacyClass).toBe('P0');
        expect(row.acknowledger).toBe('none');
      } else if (row.audience === 'relay' || row.audience === 'community') {
        expect(['destination_relay', 'as_target', 'none']).toContain(row.acknowledger);
        expect(['P1', 'P2']).toContain(row.privacyClass);
      } else if (row.audience === 'participants') {
        expect(row.privacyClass).toBe('P2');
        expect(['counterparty', 'none']).toContain(row.acknowledger);
      }
    }
  });

  it('TEST-PS-083-09.T25 verifies complete coverage of F01..F18 canonical statement types including F03, F07, and F08.S02.M01', () => {
    const expectedCanonical = [
      'classrup.services.availability_summary/v1',
      'classrup.services.quote_request/v1',
      'classrup.services.quote/v1',
      'classrup.services.quote_acceptance/v1',
      'classrup.services.quote_decline/v1',
      'classrup.services.booking_confirmation/v1',
      'classrup.services.booking_cancellation/v1',
      'classrup.services.milestone_submission/v1',
      'classrup.services.milestone_approval/v1',
      'classrup.services.milestone_changes_request/v1',
      'classrup.services.booking_completion/v1',
      'classrup.services.dispute_notice/v1',
      'classrup.services.dispute_withdrawal/v1',
      'classrup.identity.device_link/v1',
      'classrup.identity.handle_claim/v1',
      'classrup.identity.handle_release/v1',
      'classrup.identity.recovery_notice/v1',
      'classrup.identity.recovery_dispute/v1',
      'classrup.identity.recovery_kit_notice/v1',
      'classrup.identity.portable_doc/v1',
      'classrup.identity.review/v1',
      'classrup.identity.review_ticket/v1',
      'classrup.identity.attestation/v1',
      'classrup.identity.attestation_revocation/v1',
      'classrup.identity.attestation_endorsement/v1',
      'classrup.comms.offer_card/v1',
      'classrup.security.role_statement/v1',
      'classrup.security.role_approval/v1',
      'classrup.security.audit_anchor/v1',
      'classrup.security.keyrevocation/v1',
      'classrup.security.incident_notice/v1',
    ];
    for (const t of expectedCanonical) {
      expect(entryFor(t), `Missing canonical statement ${t}`).toBeDefined();
      expect(registryEntry(t)).toBe(entryFor(t));
    }
    expect(entryFor('classrup.federation.ack/v1')?.roleResolution).toBe('principal_or_named_relay');
    expect(entryFor('classrup.federation.blocklist/v1')?.keyClass).toBe('principal_or_relay');
    expect(entryFor('classrup.federation.key_rotation/v1')?.audience).toBe('public');
  });

  it('TEST-PS-083-09.T26 checks services.offering, rentals.offering, and rentals.busy_blocks exact closed key sets', () => {
    const svc = buildDraft({
      type: 'classrup.services.offering/v1',
      author: DID_A,
      createdAt: BASE_HOUR,
      record: makeServiceOfferingSource(),
    });
    expect(svc.ok).toBe(true);
    if (svc.ok) {
      expect(Object.keys(svc.value.draft.payload).sort()).toEqual([
        'credentials',
        'listingId',
        'minBillableMinutes',
        'offeringId',
        'prev',
        'providerId',
        'providerTimeZone',
        'publishedAt',
        'rate',
        'rateType',
        'remoteCapable',
        'seq',
        'serviceAreaCell',
        'skillCodes',
      ]);
      const creds = svc.value.draft.payload['credentials'] as Array<Record<string, unknown>>;
      expect(creds[0]).not.toHaveProperty('evidenceAttachmentId');
    }

    const rnt = buildDraft({
      type: 'classrup.rentals.offering/v1',
      author: DID_A,
      createdAt: BASE_HOUR,
      record: makeRentalOfferingSource(),
    });
    expect(rnt.ok).toBe(true);
    if (rnt.ok) {
      expect(rnt.value.draft.payload['checklistTemplate']).toEqual(['Frame undamaged', 'Brakes responsive']);
      expect(rnt.value.draft.payload).not.toHaveProperty('storageBinCode');
    }

    const busy = buildDraft({
      type: 'classrup.rentals.busy_blocks/v1',
      author: DID_A,
      createdAt: BASE_HOUR,
      record: makeBusyBlocksSource(),
    });
    expect(busy.ok).toBe(true);
    if (busy.ok) {
      const ivs = busy.value.draft.payload['intervals'] as Array<Record<string, unknown>>;
      expect(Object.keys(ivs[0]!).sort()).toEqual(['end', 'start', 'unitsBusy']);
      expect(ivs[0]).not.toHaveProperty('renterDid');
      expect(ivs[0]).not.toHaveProperty('bookingId');
    }
  });

  it('TEST-PS-083-09.T27 exposes author, recordKey, version, listingRevision, expiresAt, inStock, variants, acceptedCurrencies, mailboxHints, and giveaway closesAt on listing mirrors', () => {
    const sellBuilt = buildDraft({
      type: 'classrup.bazaar.listing/v1',
      author: DID_A,
      createdAt: BASE_HOUR,
      record: makeListingSource(),
    });
    expect(sellBuilt.ok).toBe(true);
    if (!sellBuilt.ok) return;

    const sellVal = validateInbound({ ...sellBuilt.value.draft, seq: 4, prev: 'sha256-p3', cid: 'sha256-c4', sig: 's4' });
    expect(sellVal.ok).toBe(true);
    if (!sellVal.ok) return;
    const sellMirror = unwrap(toMirrorView(sellVal.value));
    expect(sellMirror.kind).toBe('listing');
    expect(sellMirror.type).toBe('classrup.bazaar.listing/v1');
    expect(sellMirror.remote).toBe(true);
    expect(sellMirror.readOnly).toBe(true);
    expect(sellMirror.fields).toEqual(sellVal.value.payload);
    if (sellMirror.kind === 'listing') {
      expect(sellMirror.author).toBe(DID_A);
      expect(sellMirror.recordKey).toBe(`classrup.bazaar.listing/v1:${LISTING_ID}`);
      expect(sellMirror.version).toBe(2);
      expect(sellMirror.listingRevision).toBe(2);
      expect(sellMirror.expiresAt).toBe('2026-12-04T10:00:00.000Z');
      expect(sellMirror.inStock).toBe(true);
      expect(sellMirror.variants).toHaveLength(1);
      expect(sellMirror.acceptedCurrencies).toEqual(['EUR', 'USDC']);
      expect(sellMirror.mailboxHints).toHaveLength(1);
    }

    const giveawayBuilt = buildDraft({
      type: 'classrup.bazaar.listing/v1',
      author: DID_A,
      createdAt: BASE_HOUR,
      record: makeListingSource({
        kind: 'giveaway',
        sell: undefined,
        giveaway: {
          selectionMode: 'queue',
          queueLimit: 5,
          closesAt: '2026-11-10T15:30:00.000Z',
        },
      }),
    });
    expect(giveawayBuilt.ok).toBe(true);
    if (!giveawayBuilt.ok) return;

    const giveVal = validateInbound({ ...giveawayBuilt.value.draft, seq: 5, prev: 'sha256-p4', cid: 'sha256-c5', sig: 's5' });
    expect(giveVal.ok).toBe(true);
    if (giveVal.ok) {
      const m = unwrap(toMirrorView(giveVal.value));
      expect(m.kind).toBe('listing');
      expect(m.remote).toBe(true);
      expect(m.readOnly).toBe(true);
      if (m.kind === 'listing') {
        expect(m.closesAt).toBe('2026-11-10T15:00:00.000Z');
      }
    }
  });

  it('TEST-PS-083-09.T28 validates inbound profile and tombstone records, maps clean mirrors, and resolves DelegationsPort', () => {
    const profRes = buildDraft({
      type: 'classrup.identity.profile/v1',
      author: DID_A,
      createdAt: BASE_HOUR,
      record: makeProfileSource(),
    });
    expect(profRes.ok).toBe(true);
    if (profRes.ok) {
      const vProf = validateInbound({ ...profRes.value.draft, seq: 1, prev: null, cid: 'sha256-prof', sig: 'sig' });
      expect(vProf.ok).toBe(true);
      if (vProf.ok) {
        const m = unwrap(toMirrorView(vProf.value));
        expect(m.kind).toBe('profile');
        expect(m.type).toBe('classrup.identity.profile/v1');
        expect(m.remote).toBe(true);
        expect(m.readOnly).toBe(true);
        if (m.kind === 'profile') expect(m.displayPseudonym).toBe('RiverTrader');
      }
    }

    const tombRes = validateInbound({
      v: 1,
      type: 'classrup.federation.tombstone/v1',
      author: DID_A,
      createdAt: BASE_HOUR,
      seq: 2,
      prev: 'sha256-prof',
      cid: 'sha256-tomb',
      sig: 'sig',
      payload: { targetCid: 'sha256-prof', reason: 'owner_withdrawn' },
      ext: { stream: 'pub', audience: 'public' },
    });
    expect(tombRes.ok).toBe(true);
    if (tombRes.ok) {
      const m = unwrap(toMirrorView(tombRes.value));
      expect(m.kind).toBe('tombstone');
      expect(m.remote).toBe(true);
      expect(m.readOnly).toBe(true);
      if (m.kind === 'tombstone') expect(m.targetCid).toBe('sha256-prof');
    }

    const delegatedRole = roleFor(
      'classrup.governance.policy_decision/v1',
      {
        envelope: {
          author: DID_B,
          payload: {
            publisherId: DID_A,
            proposalId: 'p-del-1',
            proposalReceipt: '2026-10-18T00:00:00.000Z',
            decidedAt: '2026-10-20T00:00:00.000Z',
          },
          ext: { signerKey: DID_B },
        },
      },
      {
        portableDocs: TEST_PORTABLE_DOCS,
        delegations: {
          listed: (publisherId, key): DelegatedRoleRecord | undefined =>
            publisherId === DID_A && key === DID_B
              ? {
                  role: 'decider',
                  firstListedReceiptAt: '2026-10-01T00:00:00.000Z',
                  anchoredAt: '2026-10-01T00:00:00.000Z',
                  listVersion: 1,
                }
              : undefined,
        },
      },
    );
    expect(delegatedRole.ok).toBe(true);
  });

  it('TEST-PS-083-09.T29 detects commitment conflicts on classrup.federation.move/v1 and resolves OperatorKeysPort', () => {
    const moveA = {
      type: 'classrup.federation.move/v1',
      author: DID_A,
      cid: 'sha256-m1',
      payload: { subject: DID_A, fromRelay: RELAY_ID_1, toRelay: RELAY_ID_2, status: 'open' },
    };
    const moveB = {
      type: 'classrup.federation.move/v1',
      author: DID_A,
      cid: 'sha256-m2',
      payload: { subjectDid: DID_A, fromRelay: RELAY_ID_1, toRelay: 'relay:other26chars12345678901234', status: 'open' },
    };
    const moveSameTarget = {
      type: 'classrup.federation.move/v1',
      author: DID_A,
      cid: 'sha256-m3',
      payload: { subjectDid: DID_A, fromRelay: RELAY_ID_1, toRelay: RELAY_ID_2, status: 'open' },
    };

    expect(conflictsWith(moveA, moveB)).toBe(true);
    expect(conflictsWith(moveA, moveSameTarget)).toBe(false);

    const opPortCheck = roleFor(
      'classrup.governance.transparency_draft/v1',
      {
        envelope: {
          author: DID_B,
          payload: { relayId: RELAY_ID_1, contentCid: 'sha256-draft-op' },
          ext: { signerKey: DID_B },
        },
      },
      {
        portableDocs: TEST_PORTABLE_DOCS,
        operatorKeys: {
          of: (relayId) => (relayId === RELAY_ID_1 ? [DID_B] : []),
        },
      },
    );
    expect(opPortCheck.ok).toBe(true);
  });

  it('TEST-PS-083-09.T30 distinguishes acknowledger none for comms messages/federation.ack/relay receipts vs counterparty for consent/offers/reservations', () => {
    expect(entryFor('classrup.comms.message/v1')?.acknowledger).toBe('none');
    expect(entryFor('classrup.comms.message_delete/v1')?.acknowledger).toBe('none');
    expect(entryFor('classrup.comms.message_receipt/v1')?.acknowledger).toBe('none');
    expect(entryFor('classrup.federation.ack/v1')?.acknowledger).toBe('none');
    expect(entryFor('classrup.platform.relay_receipt/v1')?.acknowledger).toBe('none');
    expect(entryFor('classrup.governance.transparency_counts/v1')?.acknowledger).toBe('none');

    expect(entryFor('classrup.comms.consent/v1')?.acknowledger).toBe('counterparty');
    expect(entryFor('classrup.bazaar.offer/v1')?.acknowledger).toBe('counterparty');
    expect(entryFor('classrup.bazaar.reservation/v1')?.acknowledger).toBe('counterparty');
  });

  it('TEST-PS-083-09.T31 enforces conditional want.maxBudget only when budgetVisible is true and exact key sets across listing kinds', () => {
    const wantHidden = buildDraft({
      type: 'classrup.bazaar.listing/v1',
      author: DID_A,
      createdAt: BASE_HOUR,
      record: makeListingSource({
        kind: 'want',
        sell: undefined,
        variants: undefined,
        want: {
          categoryId: CATEGORY_ID,
          keywords: ['frame'],
          minCondition: 'good',
          quantityWanted: 1,
          barterAcceptable: true,
          neededBy: FINE_TIME,
          budgetVisible: false,
          maxBudget: { amount: 20000, currency: 'EUR' },
        },
      }),
    });
    expect(wantHidden.ok).toBe(true);
    if (wantHidden.ok) {
      const wantObj = wantHidden.value.draft.payload['want'] as Record<string, unknown>;
      expect(wantObj).not.toHaveProperty('maxBudget');
      expect(wantObj).not.toHaveProperty('budgetVisible');
      expect(wantObj['neededBy']).toBe(BASE_HOUR);
    }

    const wantVisible = buildDraft({
      type: 'classrup.bazaar.listing/v1',
      author: DID_A,
      createdAt: BASE_HOUR,
      record: makeListingSource({
        kind: 'want',
        sell: undefined,
        variants: undefined,
        want: {
          categoryId: CATEGORY_ID,
          keywords: ['frame'],
          minCondition: 'good',
          quantityWanted: 1,
          barterAcceptable: true,
          budgetVisible: true,
          maxBudget: { amount: 20000, currency: 'EUR' },
        },
      }),
    });
    expect(wantVisible.ok).toBe(true);
    if (wantVisible.ok) {
      const wantObj = wantVisible.value.draft.payload['want'] as Record<string, unknown>;
      expect(wantObj['maxBudget']).toEqual({ amount: 20000, currency: 'EUR' });
      expect(wantObj).not.toHaveProperty('budgetVisible');
    }
  });

  it('TEST-PS-083-09.T32 evaluates reservation and deal commitment conflicts accurately', () => {
    const res1 = {
      type: 'classrup.bazaar.reservation/v1',
      author: DID_A,
      cid: 'sha256-r1',
      payload: {
        holder: { type: 'deal', id: 'd1' },
        items: [{ listingId: LISTING_ID, variantId: 'v1', allocationSeq: 1, quantity: 1 }],
        expiresAt: '2026-12-01T00:00:00.000Z',
        released: false,
      },
    };
    const res2 = {
      type: 'classrup.bazaar.reservation/v1',
      author: DID_A,
      cid: 'sha256-r2',
      payload: {
        holder: { type: 'deal', id: 'd2' },
        items: [{ listingId: LISTING_ID, variantId: 'v1', allocationSeq: 1, quantity: 1 }],
        expiresAt: '2026-12-01T00:00:00.000Z',
        released: false,
      },
    };
    const resDifferentAlloc = {
      ...res2,
      cid: 'sha256-r3',
      payload: {
        ...res2.payload,
        items: [{ listingId: LISTING_ID, variantId: 'v1', allocationSeq: 2, quantity: 1 }],
      },
    };

    expect(conflictsWith(res1, res2, { nowMs: Date.parse('2026-11-10T00:00:00.000Z') })).toBe(true);
    expect(conflictsWith(res1, resDifferentAlloc, { nowMs: Date.parse('2026-11-10T00:00:00.000Z') })).toBe(false);
    expect(conflictsWith(res1, { ...res2, payload: { ...res2.payload, released: true } })).toBe(false);

    const deal1 = {
      type: 'classrup.commerce.deal/v1',
      author: DID_A,
      cid: 'sha256-d1',
      payload: { dealId: 'deal-1', obligationDigest: 'sha256-ob1' },
    };
    const deal2 = {
      type: 'classrup.commerce.deal/v1',
      author: DID_A,
      cid: 'sha256-d2',
      payload: { dealId: 'deal-1', obligationDigest: 'sha256-ob2' },
    };
    expect(conflictsWith(deal1, deal2)).toBe(true);
  });

  it('TEST-PS-083-09.T33 detects consent commitment conflicts within same revision (incl. negotiation_accept alias) and allows distinct revisions', () => {
    const cRev1A = {
      type: 'classrup.comms.consent/v1',
      author: DID_B,
      cid: 'sha256-c1',
      payload: {
        subjectType: 'bazaar_negotiation',
        subjectRef: 'neg-1',
        statementKey: 'consent.bazaar.negotiation.accept.v1',
        subjectRevision: 1,
        subjectRevisionHash: 'sha256-hash1',
        kind: 'consent',
      },
    };
    const cRev1B = {
      type: 'classrup.bazaar.negotiation_accept/v1',
      author: DID_B,
      cid: 'sha256-c2',
      payload: {
        subjectType: 'bazaar_negotiation',
        subjectRef: 'neg-1',
        statementKey: 'consent.bazaar.negotiation.accept.v1',
        subjectRevision: 1,
        subjectRevisionHash: 'sha256-hash2',
        kind: 'consent',
      },
    };
    const cRev1DeclineSameHash = {
      ...cRev1A,
      cid: 'sha256-c3',
      payload: { ...cRev1A.payload, kind: 'decline' },
    };
    const cRev2 = {
      ...cRev1A,
      cid: 'sha256-c4',
      payload: { ...cRev1A.payload, subjectRevision: 2, subjectRevisionHash: 'sha256-hash-rev2' },
    };

    expect(conflictsWith(cRev1A, cRev1B)).toBe(true);
    expect(conflictsWith(cRev1A, cRev1DeclineSameHash)).toBe(true);
    expect(conflictsWith(cRev1A, cRev2)).toBe(false);
  });

  it('fuzzes allowlist bypass attempts, nested coordinates/PII, and non-UTC-hour timestamp leaks via fast-check', () => {
    const coordKeys = ['lat', 'lon', 'lng', 'latitude', 'longitude'] as const;
    const piiKeys = ['homeAddress', 'streetAddress', 'email', 'phoneNumber', 'iban'] as const;
    const fineMinuteArb = fc.integer({ min: 1, max: 59 });
    const fineSecondArb = fc.integer({ min: 1, max: 59 });

    fc.assert(
      fc.property(
        fc.constantFrom(...coordKeys, ...piiKeys),
        fc.stringMatching(/^[a-zA-Z0-9@.]{5,18}$/),
        fineMinuteArb,
        fineSecondArb,
        fc.stringMatching(/^[a-z]{4,10}Bypass$/),
        (badKey, badVal, min, sec, bypassKey) => {
          const fineIso = `2026-11-04T12:${String(min).padStart(2, '0')}:${String(sec).padStart(2, '0')}.000Z`;

          // 1. Nested forbidden field anywhere in record must refuse without echoing value
          const badOut = buildDraft({
            type: 'classrup.bazaar.listing/v1',
            author: DID_A,
            createdAt: fineIso,
            record: makeListingSource({ nestedTrap: { [badKey]: badVal } }),
          });
          expect(badOut.ok).toBe(false);
          if (!badOut.ok) {
            expect(badOut.error.code).toBe('FEDERATION_EXPORT_FORBIDDEN_FIELD');
            expect(JSON.stringify(badOut.error)).not.toContain(badVal);
          }

          // 2. Declared timestamps on built drafts are always strictly UTC hour floored
          const cleanOut = buildDraft({
            type: 'classrup.bazaar.listing/v1',
            author: DID_A,
            createdAt: fineIso,
            record: makeListingSource({ publishedAt: fineIso, expiresAt: '2026-12-01T08:45:10.000Z' }),
          });
          expect(cleanOut.ok).toBe(true);
          if (cleanOut.ok) {
            expect(cleanOut.value.draft.createdAt.endsWith(':00:00.000Z')).toBe(true);
            expect(String(cleanOut.value.draft.payload['publishedAt']).endsWith(':00:00.000Z')).toBe(true);
            expect(String(cleanOut.value.draft.payload['expiresAt']).endsWith(':00:00.000Z')).toBe(true);

            // 3. Inbound fine timestamp leak OR unallowlisted field bypass attempt is always refused
            const inboundFine = validateInbound({
              ...cleanOut.value.draft,
              seq: 1,
              prev: null,
              createdAt: fineIso,
            });
            expect(inboundFine.ok).toBe(false);
            if (!inboundFine.ok) expect(inboundFine.error.code).toBe('FEDERATION_PAYLOAD_INVALID');

            const inboundBypass = validateInbound({
              ...cleanOut.value.draft,
              seq: 1,
              prev: null,
              payload: { ...cleanOut.value.draft.payload, [bypassKey]: badVal },
            });
            expect(inboundBypass.ok).toBe(false);
            if (!inboundBypass.ok) expect(inboundBypass.error.code).toBe('FEDERATION_PAYLOAD_INVALID');
          }

          // 4. Undeclared fine-grained timestamp field in record refuses export
          const fineLeakOut = buildDraft({
            type: 'classrup.identity.profile/v1',
            author: DID_A,
            createdAt: BASE_HOUR,
            record: makeProfileSource({ secretExactLoginAt: fineIso }),
          });
          expect(fineLeakOut.ok).toBe(false);
          if (!fineLeakOut.ok) expect(fineLeakOut.error.code).toBe('FEDERATION_EXPORT_FORBIDDEN_FIELD');
        },
      ),
      { numRuns: 200 },
    );
  });

  it('enforces per-field visibility and fieldClasses on identity profiles without leaking non-public fields', () => {
    const partialVis = unwrap(
      buildDraft({
        type: 'classrup.identity.profile/v1',
        author: DID_A,
        createdAt: BASE_HOUR,
        record: makeProfileSource({
          avatar: { blobId: 'blob:av-1', hash: 'sha256-av', alt: 'Avatar', width: 64, height: 64 },
          visibility: { bio: 'private', languages: 'contacts', mailboxes: 'private' },
          fieldClasses: { avatar: 'P1' },
        }),
      }),
    );
    expect(partialVis.draft.payload['bio']).toBeUndefined();
    expect(partialVis.draft.payload['languages']).toBeUndefined();
    expect(partialVis.draft.payload['mailboxes']).toBeUndefined();
    expect(partialVis.draft.payload['mailboxHints']).toBeUndefined();
    expect(partialVis.draft.payload['regionCell']).toBeUndefined();
    expect(partialVis.draft.payload['avatar']).toBeUndefined();

    // Non-visibility-managed public field marked > P0 in record.fieldClasses refuses export
    const forbiddenCls = buildDraft({
      type: 'classrup.bazaar.listing/v1',
      author: DID_A,
      createdAt: BASE_HOUR,
      record: makeListingSource({ fieldClasses: { title: 'P2' } }),
    });
    expect(forbiddenCls.ok).toBe(false);
    if (!forbiddenCls.ok) expect(forbiddenCls.error.code).toBe('FEDERATION_EXPORT_FORBIDDEN_FIELD');
  });

  it('rejects nested unknown keys on inbound sub-objects, strings >10000 code points (V06), non-JSON inputs (V07), and checks V11 participants/control schemas', () => {
    const baseListing = unwrap(
      buildDraft({
        type: 'classrup.bazaar.listing/v1',
        author: DID_A,
        createdAt: BASE_HOUR,
        record: makeListingSource(),
      }),
    );
    const validBase = { ...baseListing.draft, seq: 1, prev: null, cid: 'sha256-c1', sig: 'sig-1' };

    // Nested extra keys rejected in sell, variants, media, mailboxHints
    const badSell = validateInbound({
      ...validBase,
      payload: { ...validBase.payload, sell: { ...(validBase.payload['sell'] as object), secretMargin: 99 } },
    });
    expect(badSell.ok).toBe(false);
    if (!badSell.ok) expect(badSell.error.code).toBe('FEDERATION_PAYLOAD_INVALID');

    const badMedia = validateInbound({
      ...validBase,
      payload: { ...validBase.payload, media: [{ ref: 'blob:1', alt: 'ok', gpsExifDump: 'secret' }] },
    });
    expect(badMedia.ok).toBe(false);

    const badVariant = validateInbound({
      ...validBase,
      payload: {
        ...validBase.payload,
        variants: [{ variantId: 'v1', label: 'Blue', inStock: true, internalCost: 100 }],
      },
    });
    expect(badVariant.ok).toBe(false);

    // V06 string cap = 10,000 code points
    const ok10k = validateInbound({
      ...validBase,
      payload: { ...validBase.payload, description: '😀'.repeat(MAX_INBOUND_STRING_CODE_POINTS) },
    });
    expect(ok10k.ok).toBe(true);
    const bad10001 = validateInbound({
      ...validBase,
      payload: { ...validBase.payload, description: '😀'.repeat(MAX_INBOUND_STRING_CODE_POINTS + 1) },
    });
    expect(bad10001.ok).toBe(false);
    if (!bad10001.ok) expect(bad10001.error.code).toBe('FEDERATION_PAYLOAD_INVALID');

    // V07 non-JSON payloads return Result err instead of throwing
    const nanPayload = validateInbound({ ...validBase, payload: { ...validBase.payload, listingRevision: Number.NaN } });
    expect(nanPayload.ok).toBe(false);
    const bigIntPayload = validateInbound({ ...validBase, payload: { bigintField: 10n } });
    expect(bigIntPayload.ok).toBe(false);

    // V11 participants ciphertext shape + 12,288 byte limit
    const smallPart = validateInbound({
      v: 1,
      type: 'classrup.comms.message/v1',
      author: DID_A,
      createdAt: FINE_TIME,
      seq: 1,
      prev: null,
      cid: 'sha256-msg',
      sig: 'sig-msg',
      payload: { alg: 'xchacha20poly1305', ciphertext: 'abc', recipientsKeyIds: [DID_B] },
    });
    expect(smallPart.ok).toBe(true);

    const largePart = validateInbound({
      v: 1,
      type: 'classrup.comms.message/v1',
      author: DID_A,
      createdAt: FINE_TIME,
      seq: 1,
      prev: null,
      cid: 'sha256-msg-big',
      sig: 'sig-msg',
      payload: {
        alg: 'xchacha20poly1305',
        ciphertext: 'a'.repeat(MAX_PARTICIPANTS_PAYLOAD_BYTES),
        recipientsKeyIds: [DID_B],
      },
    });
    expect(largePart.ok).toBe(false);
    if (!largePart.ok) expect(largePart.error.code).toBe('FEDERATION_PAYLOAD_INVALID');

    // Control schema tombstone accepts targetRecordKey + non-hourly createdAt
    const tombByRecord = validateInbound({
      v: 1,
      type: 'classrup.federation.tombstone/v1',
      author: DID_A,
      createdAt: FINE_TIME,
      seq: 2,
      prev: 'sha256-1',
      cid: 'sha256-tomb-rk',
      sig: 'sig',
      payload: { targetRecordKey: `classrup.bazaar.listing/v1:${LISTING_ID}`, reason: 'retracted' },
    });
    expect(tombByRecord.ok).toBe(true);

    // Unverified / unstored record cannot produce MirrorView
    const unstored = unwrap(
      validateInbound({
        ...validBase,
        stored: false,
      }),
    );
    const mirrorRejected = toMirrorView(unstored);
    expect(mirrorRejected.ok).toBe(false);
    if (!mirrorRejected.ok) expect(mirrorRejected.error.code).toBe('FEDERATION_PAYLOAD_INVALID');
  });

  it('fails closed in roleFor when required resolvers are omitted and blocks pinned relay keys from principal statements', () => {
    const missingSub = roleFor('classrup.bazaar.offer/v1', {
      envelope: { author: DID_A, payload: { listingId: LISTING_ID }, ext: { signerKey: DID_A } },
    });
    expect(missingSub.ok).toBe(false);
    if (!missingSub.ok) expect(missingSub.error.code).toBe('FEDERATION_SIGNER_ROLE_INVALID');

    const missingCurator = roleFor('classrup.moderation.tag/v1', {
      envelope: { author: DID_A, payload: { targetCid: 'sha256-1' }, ext: { signerKey: DID_A } },
    });
    expect(missingCurator.ok).toBe(false);

    const missingAuthList = roleFor('classrup.governance.policy_decision/v1', {
      envelope: {
        author: DID_B,
        payload: { publisherId: DID_A, proposalId: 'p1', proposalReceipt: BASE_HOUR, decidedAt: '2026-12-01T00:00:00.000Z' },
        ext: { signerKey: DID_B },
      },
    });
    expect(missingAuthList.ok).toBe(false);

    const missingCycle = roleFor('classrup.bazaar.reservation/v1', {
      envelope: { author: DID_A, payload: { items: [{ listingId: LISTING_ID }] }, ext: { signerKey: DID_A } },
    });
    expect(missingCycle.ok).toBe(false);

    const relaySpoofPrincipal = roleFor(
      'classrup.bazaar.listing/v1',
      {
        envelope: { author: RELAY_KEY_1, payload: { listingId: LISTING_ID }, ext: { signerKey: RELAY_KEY_1 } },
      },
      {
        pinnedRelayKeys: new Map([[RELAY_ID_1, [RELAY_KEY_1]]]),
        portableDocs: new Map([[RELAY_KEY_1, { did: RELAY_KEY_1, activeKeys: [RELAY_KEY_1] }]]),
      },
    );
    expect(relaySpoofPrincipal.ok).toBe(false);
    if (!relaySpoofPrincipal.ok) expect(relaySpoofPrincipal.error.code).toBe('FEDERATION_SIGNER_ROLE_INVALID');
  });

  it('resolves classrup.federation.ack/v1 for both principal counterparty acks (with or without targetRelayId) and addressed relay acks', () => {
    const resolvers: RoleResolutionResolvers = {
      portableDocs: TEST_PORTABLE_DOCS,
      pinnedRelayKeys: new Map([[RELAY_ID_1, [RELAY_KEY_1]]]),
    };

    // Positive: principal counterparty ack on a participants statement even when targetRelayId context is supplied
    const principalAck = roleFor(
      'classrup.federation.ack/v1',
      {
        envelope: {
          author: DID_B,
          payload: { ackedCid: 'sha256-msg-1', ackedType: 'classrup.comms.message/v1' },
          ext: { signerKey: DID_B },
        },
        targetRelayId: RELAY_ID_1,
      },
      resolvers,
    );
    expect(principalAck.ok).toBe(true);
    if (principalAck.ok) expect(principalAck.value.keyClass).toBe('principal');

    // Positive: addressed named relay ack on a relay statement
    const relayAck = roleFor(
      'classrup.federation.ack/v1',
      {
        envelope: {
          author: RELAY_KEY_1,
          payload: { ackedCid: 'sha256-bid-1', ackedType: 'classrup.auctions.bid/v1', relayId: RELAY_ID_1 },
          ext: { signerKey: RELAY_KEY_1 },
        },
      },
      resolvers,
    );
    expect(relayAck.ok).toBe(true);
    if (relayAck.ok) expect(relayAck.value.keyClass).toBe('relay');

    // Negative: unlisted principal cannot ack without valid portableDoc / active key
    const unknownPrincipalAck = roleFor(
      'classrup.federation.ack/v1',
      {
        envelope: {
          author: 'did:key:z6MkUnlistedPrincipal',
          payload: { ackedCid: 'sha256-msg-1', ackedType: 'classrup.comms.message/v1' },
          ext: { signerKey: 'did:key:z6MkUnlistedPrincipal' },
        },
      },
      resolvers,
    );
    expect(unknownPrincipalAck.ok).toBe(false);
    if (!unknownPrincipalAck.ok) expect(unknownPrincipalAck.error.code).toBe('FEDERATION_SIGNER_ROLE_INVALID');

    // Negative: unpinned relay key rejected for relay ack
    const wrongRelayAck = roleFor(
      'classrup.federation.ack/v1',
      {
        envelope: {
          author: RELAY_KEY_2,
          payload: { ackedCid: 'sha256-bid-1', ackedType: 'classrup.auctions.bid/v1', relayId: RELAY_ID_1 },
          ext: { signerKey: RELAY_KEY_2 },
        },
      },
      resolvers,
    );
    expect(wrongRelayAck.ok).toBe(false);
    if (!wrongRelayAck.ok) expect(wrongRelayAck.error.code).toBe('FEDERATION_SIGNER_ROLE_INVALID');
  });

  it('round-trips F05 object cancellationPolicy on classrup.rentals.offering/v1 through buildDraft -> validateInbound -> toMirrorView and rejects extra/invalid nested keys', () => {
    const f05Policy = { freeUntilHours: 48, fee: { amount: '1000', currency: 'CAD' } };
    const built = unwrap(
      buildDraft({
        type: 'classrup.rentals.offering/v1',
        author: DID_A,
        createdAt: BASE_HOUR,
        record: makeRentalOfferingSource({ cancellationPolicy: f05Policy }),
      }),
    );
    expect(built.draft.payload['cancellationPolicy']).toEqual(f05Policy);

    const validated = unwrap(
      validateInbound({
        ...built.draft,
        seq: 1,
        prev: null,
        cid: 'sha256-rental-f05',
        sig: 'sig-rental-f05',
      }),
    );
    expect(validated.payload['cancellationPolicy']).toEqual(f05Policy);

    const mirror = unwrap(toMirrorView(validated));
    expect(mirror.kind).toBe('rental_offering');
    expect(mirror.fields['cancellationPolicy']).toEqual(f05Policy);

    // Extra nested key inside cancellationPolicy rejected in both buildDraft and validateInbound
    const extraKeyDraft = buildDraft({
      type: 'classrup.rentals.offering/v1',
      author: DID_A,
      createdAt: BASE_HOUR,
      record: makeRentalOfferingSource({
        cancellationPolicy: { ...f05Policy, internalPenaltyOverride: true },
      }),
    });
    expect(extraKeyDraft.ok).toBe(false);
    if (!extraKeyDraft.ok) expect(extraKeyDraft.error.code).toBe('FEDERATION_PAYLOAD_INVALID');

    const extraKeyInbound = validateInbound({
      ...built.draft,
      seq: 1,
      prev: null,
      cid: 'sha256-rental-bad',
      sig: 'sig-bad',
      payload: {
        ...built.draft.payload,
        cancellationPolicy: { ...f05Policy, extraNested: 'bad' },
      },
    });
    expect(extraKeyInbound.ok).toBe(false);
    if (!extraKeyInbound.ok) expect(extraKeyInbound.error.code).toBe('FEDERATION_PAYLOAD_INVALID');

    // Out-of-range freeUntilHours or negative Money rejected
    const badHoursInbound = validateInbound({
      ...built.draft,
      seq: 1,
      prev: null,
      payload: { ...built.draft.payload, cancellationPolicy: { freeUntilHours: 721, fee: { amount: '1000', currency: 'CAD' } } },
    });
    expect(badHoursInbound.ok).toBe(false);

    const negMoneyInbound = validateInbound({
      ...built.draft,
      seq: 1,
      prev: null,
      payload: { ...built.draft.payload, cancellationPolicy: { freeUntilHours: 48, fee: { amount: '-100', currency: 'CAD' } } },
    });
    expect(negMoneyInbound.ok).toBe(false);
  });
});
