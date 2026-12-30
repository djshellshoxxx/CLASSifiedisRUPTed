import type { DisputeContextRef, DisputeMediatorDirectoryEntry, DisputeMediatorDirectoryListing, DisputeParty } from './schema.ts';

export interface ResolvedDisputeContext {
  readonly parties: readonly DisputeParty[];
  readonly contextCid: string;
}

export interface DisputeContextPort {
  readonly types: readonly string[];
  resolve(contextRef: DisputeContextRef): ResolvedDisputeContext | undefined;
}

export interface DisputeMediatorDirectoryPort {
  verifyEntry(entry: DisputeMediatorDirectoryEntry): boolean;
  listEntries?(relayId: string): Promise<readonly DisputeMediatorDirectoryListing[]> | readonly DisputeMediatorDirectoryListing[];
}

export interface DisputeBlockPort {
  isBlockedEither(a: string, b: string): boolean;
}

export interface DisputeCurrencyPort {
  isKnownCurrency(code: string): boolean;
}

export interface AttachmentTransportPort {
  send(blobRef: string, recipients: readonly string[], perObjectKey: string): Promise<{
    readonly attachmentId: string;
    readonly cipherBlobRef: string;
    readonly syncState: 'prepared' | 'transport_acknowledged' | 'peer_accepted';
  }>;
}

export interface DisputeKeyStatusPort {
  getPublicKey?(keyId: string): Uint8Array | undefined;
  isRevoked?(keyId: string): boolean;
}

export interface DisputeDeviceLinkVerifierPort {
  verifyLink(input: {
    readonly signerId: string;
    readonly signingKeyId: string;
    readonly keyLink?: Readonly<Record<string, unknown>>;
  }): { readonly verified: boolean; readonly publicKey?: Uint8Array; readonly reason?: string };
}

export interface DisputeOptions {
  readonly vaultId: string;
  readonly contextPort: DisputeContextPort;
  readonly localPrincipal?: () => string;
  readonly mediatorDirectory?: DisputeMediatorDirectoryPort;
  readonly blockPort?: DisputeBlockPort;
  readonly currencyPort?: DisputeCurrencyPort;
  readonly attachmentTransport?: AttachmentTransportPort;
  readonly keyStatus?: DisputeKeyStatusPort;
  readonly deviceLinkVerifier?: DisputeDeviceLinkVerifierPort;
}
