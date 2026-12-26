/**
 * Builders for the public statements `apps/relay` accepts: listing, profile and tombstone. Each returns an unsigned
 * draft for `signEnvelope`, or every problem the relay would have refused it for. No dependencies; never throws.
 *
 * The rules mirror the relay's intake contract (`validateInbound` and the inbox rules of `@classrup/federation`).
 * Nothing you wrote is rounded, truncated or dropped: a time that is not on the hour, a location finer than L2 or an
 * unknown field is an error, so what gets published is what you passed in.
 */

const HOUR_MS = 3_600_000;
const DAY_MS = 86_400_000;
const MAX_FUTURE_SKEW_MS = 5 * 60_000;
const MAX_STRING_CODE_POINTS = 10_000;
const MAX_PAYLOAD_BYTES = 65_536;
// The relay stops 16 levels below the payload, and free-form JSON starts up to 3 levels down (variant attributes).
const MAX_DEPTH = 14;

const UTC_TIME_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?Z$/;
const DID_RE = /^did:key:z6Mk[1-9A-HJ-NP-Za-km-z]{44}$/;
const CID_RE = /^sha256-[A-Za-z0-9_-]{43}$/;
const CELL_RE = /^[0-9bcdefghjkmnpqrstuvwxyz]+$/;
const CURRENCY_RE = /^[A-Z][A-Z0-9]{2,9}$/;
const AMOUNT_RE = /^(0|[1-9][0-9]{0,77})$/;
const COORDINATE_KEYS = new Set(['lat', 'lon', 'lng', 'latitude', 'longitude']);

/** The hour `time` falls in, as the ISO string public statements carry. Throws `RangeError` on an invalid time. */
export function publicHour(time = Date.now()) {
  const ms = new Date(time).getTime();
  return new Date(ms - (((ms % HOUR_MS) + HOUR_MS) % HOUR_MS)).toISOString();
}

const isPlain = (v) => {
  if (v === null || typeof v !== 'object') return false;
  const proto = Object.getPrototypeOf(v);
  return proto === Object.prototype || proto === null;
};

/* ---- rules: (value, path, fail) => the value to publish, or undefined after reporting ------------------------- */

const text =
  ({ empty = false, pattern, hint } = {}) =>
  (v, path, fail) => {
    if (typeof v !== 'string') return fail(path, 'type', 'must be a string');
    if (!empty && v.length === 0) return fail(path, 'required', 'must not be empty');
    if ([...v].length > MAX_STRING_CODE_POINTS) return fail(path, 'string_too_long', `longer than ${MAX_STRING_CODE_POINTS} characters`);
    if (pattern && !pattern.test(v)) return fail(path, 'format', hint);
    return v;
  };

const bool = (v, path, fail) => (typeof v === 'boolean' ? v : fail(path, 'type', 'must be true or false'));

const integer =
  (min) =>
  (v, path, fail) =>
    Number.isSafeInteger(v) && v >= min ? v : fail(path, 'type', `must be a whole number, ${min} or more`);

const oneOf =
  (...values) =>
  (v, path, fail) =>
    values.includes(v) ? v : fail(path, 'value', `must be one of ${values.join(', ')}`);

const list =
  (item, { min = 0, max = Infinity } = {}) =>
  (v, path, fail) => {
    if (!Array.isArray(v)) return fail(path, 'type', 'must be an array');
    if (v.length < min || v.length > max) {
      return fail(path, 'count', max === Infinity ? `needs at least ${min}` : `needs ${min} to ${max} entries`);
    }
    return Array.from(v, (x, i) => item(x, `${path}[${i}]`, fail));
  };

/** A field that may be left out. */
const optional = (rule) => Object.assign((v, path, fail) => rule(v, path, fail), { optional: true });

/** A closed object: the relay refuses any field it does not list. `undefined` counts as left out. */
const object = (shape) => (v, path, fail) => {
  if (!isPlain(v)) return fail(path, 'type', 'must be a plain object');
  const at = (key) => (path === '' ? key : `${path}.${key}`);
  for (const key of Object.keys(v)) {
    if (v[key] === undefined || Object.hasOwn(shape, key)) continue;
    if (COORDINATE_KEYS.has(key.toLowerCase())) {
      fail(at(key), 'coordinate_forbidden', 'coordinates are never published; use an L2 regionCell');
    } else fail(at(key), 'field_not_allowed', 'is not a field the relay accepts');
  }
  const out = {};
  for (const [key, rule] of Object.entries(shape)) {
    if (v[key] === undefined) {
      if (!rule.optional) fail(at(key), 'required', 'is required');
      continue;
    }
    out[key] = rule(v[key], at(key), fail);
  }
  return out;
};

/** Free-form JSON (variant attributes and the like): copied, with the relay's bounds and no coordinates. */
const json = (v, path, fail, depth = 0) => {
  if (v === null || typeof v === 'boolean') return v;
  if (typeof v === 'string') return text({ empty: true })(v, path, fail);
  if (typeof v === 'number') return Number.isFinite(v) ? v : fail(path, 'type', 'must be a finite number');
  if (depth >= MAX_DEPTH) return fail(path, 'nesting_too_deep', 'is nested too deeply');
  if (Array.isArray(v)) return Array.from(v, (x, i) => json(x, `${path}[${i}]`, fail, depth + 1));
  if (!isPlain(v)) return fail(path, 'type', 'must be plain JSON');
  return Object.fromEntries(
    Object.entries(v)
      .filter(([, x]) => x !== undefined)
      .map(([key, x]) => [
        key,
        COORDINATE_KEYS.has(key.toLowerCase())
          ? fail(`${path}.${key}`, 'coordinate_forbidden', 'coordinates are never published')
          : json(x, `${path}.${key}`, fail, depth + 1),
      ]),
  );
};

const jsonObject = (v, path, fail) => (isPlain(v) ? json(v, path, fail) : fail(path, 'type', 'must be a plain object'));

/** A time on the hour, as a `Date` or a UTC ISO 8601 string. */
const hourTime = (v, path, fail) => {
  const ms = v instanceof Date ? v.getTime() : typeof v === 'string' && UTC_TIME_RE.test(v) ? Date.parse(v) : NaN;
  // Date.parse moves 30 February or 24:00 on to the next day, which would publish a time the caller never wrote.
  if (Number.isNaN(ms) || (typeof v === 'string' && !new Date(ms).toISOString().startsWith(v.slice(0, 16)))) {
    return fail(path, 'invalid_time', 'must be a Date or a UTC time such as 2026-01-31T10:00:00Z');
  }
  if (ms % HOUR_MS !== 0) return fail(path, 'fine_grained_timestamp', 'public times are on the hour; use publicHour()');
  return new Date(ms).toISOString();
};

/** L2, the finest location a federated statement may carry, is a 4 or 5 character geohash cell. */
const cell = (v, path, fail) => {
  if (typeof v !== 'string' || !CELL_RE.test(v)) return fail(path, 'invalid_geohash', 'must be a lowercase geohash cell');
  if (v.length > 5) return fail(path, 'location_finer_than_l2', 'is finer than L2: publish at most 5 characters');
  if (v.length < 4) return fail(path, 'invalid_region_cell', 'needs 4 or 5 characters');
  return v;
};

const money = object({
  amount: text({ pattern: AMOUNT_RE, hint: 'must be a whole number of minor units as a string, such as "2500"' }),
  currency: text({ pattern: CURRENCY_RE, hint: 'must be an uppercase currency code, such as EUR' }),
});
const mailbox = object({ relayId: text(), mailboxId: text() });

const altText = (v, path, fail) => {
  if (typeof v !== 'string' || v.trim() === '' || [...v].length > 140) return fail(path, 'alt', 'must be 1 to 140 characters');
  return v;
};
const mediaItem = (v, path, fail) => {
  const out = object({ ref: text(), alt: optional(altText), decorative: optional(bool) })(v, path, fail);
  if (isPlain(v) && v.alt === undefined && v.decorative !== true) {
    fail(path, 'alt_or_decorative_required', 'needs alt text, or decorative: true');
  }
  return out;
};

/* ---- payloads ------------------------------------------------------------------------------------------------ */

const sellTerms = object({
  askingPrice: money,
  acceptedCurrencies: list(text({ pattern: CURRENCY_RE, hint: 'must be an uppercase currency code' })),
  paymentMethods: list(text()),
  cryptoAssets: optional(json),
  negotiable: bool,
  pickup: bool,
  delivery: bool,
  deliveryNote: optional(text({ empty: true })),
});

const wantFields = object({
  categoryId: text(),
  keywords: list(text()),
  minCondition: text(),
  quantityWanted: optional(integer(1)),
  barterAcceptable: bool,
  barterNote: optional(text({ empty: true })),
  maxDistanceBucket: optional(json),
  neededBy: optional(hourTime),
  maxBudget: optional(money),
  budgetVisible: optional(bool),
});
const wantTerms = (v, path, fail) => {
  const out = wantFields(v, path, fail);
  if (out === undefined) return out;
  const { budgetVisible, ...wire } = out;
  if (wire.maxBudget !== undefined && budgetVisible !== true) {
    fail(`${path}.maxBudget`, 'budget_not_visible', 'is public: set budgetVisible: true to publish it, or leave it out');
  }
  return { quantityWanted: 1, ...wire };
};

const giveawayTerms = object({ selectionMode: text(), queueLimit: integer(0), closesAt: optional(hourTime) });

/** Which terms object each listing kind carries. */
const TERMS = { sell: 'sell', want: 'want', wanted: 'want', giveaway: 'giveaway' };

const listingFields = object({
  listingId: text(),
  kind: oneOf(...Object.keys(TERMS)),
  title: text(),
  description: text({ empty: true }),
  categoryId: text(),
  condition: optional(text()),
  media: optional(list(mediaItem)),
  tags: optional(list(text({ empty: true }))),
  locale: text(),
  regionCell: cell,
  subtypeRef: optional(text()),
  tenantId: text(),
  listingRevision: optional(integer(1)),
  publishedAt: optional(hourTime),
  expiresAt: hourTime,
  inStock: optional(bool),
  barterAcceptable: optional(bool),
  mailboxHints: list(mailbox, { min: 1, max: 3 }),
  variants: optional(
    list(
      object({
        variantId: text(),
        label: text(),
        attributes: optional(jsonObject),
        price: optional(money),
        inStock: bool,
      }),
    ),
  ),
  sell: optional(sellTerms),
  want: optional(wantTerms),
  giveaway: optional(giveawayTerms),
});

const profileFields = object({
  displayPseudonym: text(),
  bio: optional(text({ empty: true })),
  avatar: optional(
    object({
      ref: text(),
      mime: text(),
      widthPx: optional(integer(1)),
      heightPx: optional(integer(1)),
      bytes: optional(integer(0)),
      sha256: optional(text()),
    }),
  ),
  languages: optional(list(text())),
  regionCell: optional(cell),
  mailboxes: optional(list(mailbox, { max: 5 })),
  publishedAt: optional(hourTime),
});

/* ---- envelopes ----------------------------------------------------------------------------------------------- */

const previousSeq = (v, path, fail) =>
  Number.isSafeInteger(v) && v >= 1 && v < Number.MAX_SAFE_INTEGER
    ? v
    : fail(path, 'type', `must be a whole number between 1 and ${Number.MAX_SAFE_INTEGER - 1}`);
const previousRef = object({ seq: previousSeq, cid: text({ pattern: CID_RE, hint: 'must be the cid of a signed envelope' }) });

/**
 * Checks the header shared by all three, lets `payloadOf` build the payload, and assembles the draft.
 * `bodyKeys` are the input members `payloadOf` reads.
 */
function build(type, maxAgeDays, bodyKeys, input, options, payloadOf) {
  const issues = [];
  const report = (code) => (path, reason, message) => void issues.push({ path, code, reason, message });
  const header = report('VALIDATION_FAILED');
  const fail = report('FEDERATION_PAYLOAD_INVALID');
  const late = report('FEDERATION_RECORD_TIME_INVALID');
  const refused = () => ({
    ok: false,
    error: {
      code: issues[0].code,
      reason: issues[0].reason,
      message: issues.map((i) => `${i.path}: ${i.message}`).join('; '),
      issues,
    },
  });

  try {
    if (!isPlain(input)) {
      header('input', 'type', 'must be a plain object');
      return refused();
    }
    if (!isPlain(options)) {
      header('options', 'type', 'must be a plain object');
      return refused();
    }
    const known = new Set(['author', 'previous', 'createdAt', ...bodyKeys]);
    for (const key of Object.keys(input)) {
      if (input[key] !== undefined && !known.has(key)) header(key, 'field_not_allowed', `is not an input of this builder`);
    }
    const { author, previous } = input;
    if (typeof author !== 'string' || !DID_RE.test(author)) header('author', 'format', 'must be an Ed25519 did:key');
    if (previous === undefined) {
      header('previous', 'required', "is required: null for the author's first envelope, else {seq, cid} of the last one");
    } else if (previous !== null) previousRef(previous, 'previous', header);

    const now = options.now === undefined ? Date.now() : options.now;
    const validNow = typeof now === 'number' && Number.isFinite(now);
    if (!validNow) {
      header('options.now', 'invalid_time', 'must be a finite epoch millisecond timestamp');
    }
    const rawCreatedAt = input.createdAt === undefined ? (validNow ? publicHour(now) : undefined) : input.createdAt;
    const createdAt = rawCreatedAt === undefined ? undefined : hourTime(rawCreatedAt, 'createdAt', fail);
    if (validNow && createdAt !== undefined) {
      const age = now - Date.parse(createdAt);
      if (-age > MAX_FUTURE_SKEW_MS) late('createdAt', 'in_future', 'is in the future');
      if (maxAgeDays !== null && age > maxAgeDays * DAY_MS) late('createdAt', 'too_old', `is older than ${maxAgeDays} days`);
    }

    const payload = payloadOf({ createdAt, author, fail, report });
    if (issues.length > 0) return refused();
    if (new TextEncoder().encode(JSON.stringify(payload)).length > MAX_PAYLOAD_BYTES) {
      fail('payload', 'too_large', `is larger than ${MAX_PAYLOAD_BYTES} bytes`);
      return refused();
    }

    return {
      ok: true,
      value: {
        type,
        author,
        createdAt,
        seq: previous === null ? 1 : previous.seq + 1,
        prev: previous === null ? null : previous.cid,
        payload,
        // The relay holds no delegations, so it accepts only statements signed by the author's own key.
        ext: {
          stream: 'pub',
          signerKey: author,
          ...(type.endsWith('tombstone/v1') ? {} : { audience: 'public' }),
          ...(payload.regionCell === undefined ? {} : { locationLevel: 'L2' }),
        },
      },
    };
  } catch {
    // Only a hostile input object (a throwing getter or proxy) gets here.
    header('input', 'unreadable', 'could not be read');
    return refused();
  }
}

/** The owner's explicit per-record consent to publish. The builders never fill it in. */
function requireOptIn(record, path, report) {
  if (record?.federationOptIn !== true) {
    report('FEDERATION_NOT_OPTED_IN')(`${path}.federationOptIn`, 'not_opted_in', 'must be true: only opted-in records are published');
  }
}

export function buildListing(input, options = {}) {
  return build('classrup.bazaar.listing/v1', 120, ['listing'], input, options, ({ createdAt, fail, report }) => {
    requireOptIn(input.listing, 'listing', report);
    const { federationOptIn: _consent, ...listing } = isPlain(input.listing) ? input.listing : {};
    const fields = listingFields(isPlain(input.listing) ? listing : input.listing, 'listing', fail);
    if (fields === undefined) return {};
    const terms = TERMS[fields.kind];
    if (terms !== undefined) {
      for (const name of new Set(Object.values(TERMS))) {
        if (name === terms && listing[name] === undefined) fail(`listing.${name}`, 'required', `is required for kind ${fields.kind}`);
        if (name !== terms && listing[name] !== undefined) fail(`listing.${name}`, 'field_not_allowed', `does not belong to kind ${fields.kind}`);
      }
    }
    return {
      media: [],
      tags: [],
      listingRevision: 1,
      publishedAt: createdAt,
      inStock: true,
      barterAcceptable: false,
      ...fields,
      federationOptIn: true,
    };
  });
}

export function buildProfile(input, options = {}) {
  return build('classrup.identity.profile/v1', 400, ['profile'], input, options, ({ createdAt, author, fail, report }) => {
    requireOptIn(input.profile, 'profile', report);
    // Consent is checked here but is not a profile field on the wire.
    const { federationOptIn: _consent, ...profile } = isPlain(input.profile) ? input.profile : {};
    const fields = profileFields(isPlain(input.profile) ? profile : input.profile, 'profile', fail);
    return { publishedAt: createdAt, ...fields, did: author };
  });
}

export function buildTombstone(input, options = {}) {
  return build('classrup.federation.tombstone/v1', null, ['target', 'reason'], input, options, ({ fail }) =>
    object({ target: text(), reason: text() })({ target: input.target, reason: input.reason }, '', fail),
  );
}
