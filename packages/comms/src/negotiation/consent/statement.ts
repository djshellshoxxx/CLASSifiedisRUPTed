import { canonicalJson, sha256Hex, timestamp, uuidv7, z } from '@classrup/kernel';
import { decodeBase64url, ed25519VerifyStrict, encodeBase64url, publicKeyFromDid, type StatementSigner } from '@classrup/security';

export const SUBJECT_TYPES = ['bazaar_offer', 'bazaar_negotiation', 'mutiny_proposal', 'mutiny_cycle', 'services_booking', 'rentals_reservation', 'rentals_deposit', 'comms_meetup'] as const;
export type SubjectType = (typeof SUBJECT_TYPES)[number];
export const hashSchema = z.string().regex(/^[a-f0-9]{64}$/);
export const cidSchema = z.string().regex(/^sha256-[a-f0-9]{64}$/);
export const statementKeySchema = z.string().regex(/^[a-z][a-z0-9]*(?:\.[a-z0-9]+)+$/).max(80);
/** did:key accepted only when the authoritative decoder (security publicKeyFromDid) accepts it (T-08 / DIV-06). */
function isDecodableDid(value: string): boolean {
  try { publicKeyFromDid(value); return true; } catch { return false; }
}
// Module-private on purpose: exported through `export *` it would join the comms public API next to governance's weaker,
// prefix-only didKeySchema. Consumers take it from payloadSchema.shape.signerDid. Every violated rule is reported (format,
// size, then INVALID_DID_KEY from the decoder); pinned in consent.test.ts.
const didKeySchema = z.string().startsWith('did:key:').max(128).refine(isDecodableDid, { params: { code: 'INVALID_DID_KEY' } });
export const payloadSchema = z.strictObject({
  signerDid: didKeySchema, signerKeyId: didKeySchema, subjectType: z.enum(SUBJECT_TYPES), subjectRef: uuidv7(), subjectRevision: z.int().min(1),
  subjectRevisionHash: hashSchema, statementKey: statementKeySchema, statementTextHash: hashSchema,
  signedAtClaim: timestamp(), kind: z.enum(['consent', 'decline', 'revocation']), revokes: cidSchema.optional(),
}).refine(p => (p.kind === 'revocation') === (p.revokes !== undefined));
export type ConsentPayload = z.output<typeof payloadSchema>;
export const statementSchema = z.strictObject({ payload: payloadSchema, signature: z.string().regex(/^[A-Za-z0-9_-]{86}$/), cid: cidSchema });
export type ConsentStatement = z.output<typeof statementSchema>;

/** Exact consent domain separation, independent of the alpha federation envelope. */
export function consentSigningBytes(payload: ConsentPayload): Uint8Array<ArrayBuffer> {
  return new TextEncoder().encode(`classrup.consent.v1\0${canonicalJson(payloadSchema.parse(payload))}`);
}
export async function signConsentStatement(signer: StatementSigner, payload: ConsentPayload): Promise<ConsentStatement> {
  const detached = payloadSchema.parse(payload);
  if (signer.principal !== detached.signerDid) throw new Error('Consent signer mismatch');
  const signature = encodeBase64url(await signer.sign(consentSigningBytes(detached)));
  return statementSchema.parse({ payload: detached, signature, cid: `sha256-${await sha256Hex(canonicalJson({ payload: detached, signature }))}` });
}

/** Root-key verification by default. Device delegation must be established by an explicit key resolver. */
export async function verifyConsentStatement(input: unknown, keyFor: (payload: ConsentPayload) => Promise<Uint8Array | undefined> = async p => p.signerKeyId === p.signerDid ? publicKeyFromDid(p.signerDid) : undefined): Promise<ConsentStatement> {
  const statement = statementSchema.parse(input);
  const bytes = await keyFor(statement.payload);
  if (!bytes || bytes.length !== 32) throw new Error('Consent key is not authorized');
  const expected = `sha256-${await sha256Hex(canonicalJson({ payload: statement.payload, signature: statement.signature }))}`;
  if (statement.cid !== expected) throw new Error('Consent CID mismatch');
  // P1 (matrix DIV-01 / IR-001): raw crypto.subtle.verify is engine dependent (small-order/non-canonical keys,
  // mixed-order R). Strict noble verifier is engine independent; same fix as federation/envelope.ts.
  if (!ed25519VerifyStrict(decodeBase64url(statement.signature, 64), consentSigningBytes(statement.payload), new Uint8Array(bytes))) throw new Error('Consent signature invalid');
  return statement;
}
