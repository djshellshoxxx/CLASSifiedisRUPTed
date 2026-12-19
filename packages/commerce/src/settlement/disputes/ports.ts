import type { DisputeContextRef, DisputeMediatorDirectoryEntry, DisputeParty } from './schema.ts';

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

export interface DisputeOptions {
  readonly vaultId: string;
  readonly contextPort: DisputeContextPort;
  readonly mediatorDirectory?: DisputeMediatorDirectoryPort;
  readonly blockPort?: DisputeBlockPort;
  readonly currencyPort?: DisputeCurrencyPort;
  readonly attachmentTransport?: AttachmentTransportPort;
}
