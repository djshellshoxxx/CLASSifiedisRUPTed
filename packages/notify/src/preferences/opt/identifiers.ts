// CTR-PRV-001:PRV-10 notification channel exception: the only identifiers a relay may hold (email address and locale;
// Web Push endpoint, p256dh, auth and topic key). Stored as P3: sealed at rest, never evented, logged, federated or
// backed up, and removed when the consent ends or the channel is removed.
import { defineRepo, timestamp, z, type WriteScope, decodableDid } from '@classrup/kernel';
import { classification, retention } from '@classrup/privacy';
import { decodeBase64url } from '@classrup/security';

export const CHANNEL_IDENTIFIERS_STATEMENT = 'classrup.notify.channel_identifiers/v1';
/** CTR-PRV-001:PRV-10 maximum retention window (24 hours) for channel identifiers after withdrawal or removal. */
export const CHANNEL_WITHDRAWAL_PURGE_HOURS = retention.CHANNEL_WITHDRAWAL_PURGE_HOURS;
/** Longest allowed gap between two runs of the identifier purge job (24 h). */
export const CHANNEL_PURGE_MAX_INTERVAL_MS = CHANNEL_WITHDRAWAL_PURGE_HOURS * 3_600_000;

/** Canonical unpadded text of exactly `length` bytes, checked by the security package codec. */
const keyOfLength = (length: number) => z.string().max(128).refine((text) => {
  try { return decodeBase64url(text, length).length === length; } catch { return false; }
});
export const channelIdentifiersSchema = z.discriminatedUnion('channel', [
  z.strictObject({ channel: z.literal('email'), address: z.email().max(254), locale: z.string().regex(/^[A-Za-z]{2,3}(-[A-Za-z0-9]{2,8}){0,3}$/) }),
  z.strictObject({ channel: z.literal('push'), endpoint: z.url({ protocol: /^https$/ }).max(2048),
    p256dh: keyOfLength(65), auth: keyOfLength(16), topicKey: keyOfLength(32) }),
]);
export type ChannelIdentifiers = z.output<typeof channelIdentifiersSchema>;

/** Signed by the consenting user and sent to the consented relay only. `identifiers: null` removes the channel. */
export const channelIdentifiersStatementSchema = z.strictObject({
  consentId: z.string().min(1).max(64), userDid: decodableDid(), relayId: z.string().min(1).max(253),
  issuedAt: timestamp(), identifiers: channelIdentifiersSchema.nullable(),
});
export type ChannelIdentifiersStatement = z.output<typeof channelIdentifiersStatementSchema>;

/** Keyed by consentId. A removed channel keeps only `issuedAt`, so an older statement cannot bring identifiers back. */
export const identifierRepo = defineRepo({ type: 'notify.channel_identifier', indexes: {},
  schema: z.strictObject({ userDid: z.string().max(128), issuedAt: timestamp(), sealed: z.string().min(1).max(8192).optional() }) });

classification.registerClassification({ schema: 'notify.channel_identifier', fields: {
  userDid: { class: 'P3', redact: 'drop' }, issuedAt: { class: 'P3', redact: 'drop' }, sealed: { class: 'P3', redact: 'drop' },
} });

export function dropChannelIdentifiers(tx: WriteScope, consentId: string): boolean {
  const repo = tx.repo(identifierRepo);
  const rec = repo.get(consentId);
  if (!rec) return false;
  const removed = repo.remove(consentId, { expectedRevision: rec.revision });
  if (!removed.ok) throw new Error(`channel identifier removal failed: ${removed.error.code}`);
  return true;
}
