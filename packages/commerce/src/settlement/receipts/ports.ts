import type { ReadScope } from '@classrup/kernel';
import type { KeyHandle } from '@classrup/security';
import type { Deal, PaymentClaim } from '../../payments/noncustodial/index.ts';
import type { KeyLink, RelayReceipt } from './schema.ts';

export interface ReceiptClaimLookupPort {
  getClaim(tx: ReadScope, claimId: string): PaymentClaim | undefined;
  getClaimByCid?(tx: ReadScope, claimCid: string): PaymentClaim | undefined;
  getDeal(tx: ReadScope, dealId: string): Deal | undefined;
}

export interface DeviceLinkVerifyResult {
  readonly verified: boolean;
  readonly publicKey?: Uint8Array;
  readonly reason?: string;
}

export interface ReceiptDeviceLinkVerifierPort {
  verifyLink(input: {
    readonly signerId: string;
    readonly signingKeyId: string;
    readonly keyLink: KeyLink;
  }): DeviceLinkVerifyResult;
}

export interface ReceiptKeyStatusResult {
  readonly status: 'active' | 'revoked' | 'unknown';
  readonly revocationEffectiveFrom?: string;
}

export interface ReceiptKeyStatusPort {
  getRevocation?(keyId: string): ReceiptKeyStatusResult;
  getPublicKey?(keyId: string): Uint8Array | undefined;
}

export interface ReceiptRelayReceiptVerifierPort {
  verify(relayReceipt: RelayReceipt, expectedReceiptCid: string): boolean;
}

export interface ReceiptBlockPort {
  isBlockedEither(a: string, b: string): boolean;
}

export interface ReceiptDisputePort {
  hasOpenDispute(dealId: string): boolean;
}

export interface ReceiptSignerPort {
  readonly signerId: string;
  readonly keyHandle: KeyHandle;
  readonly keyLink: KeyLink;
}

export interface ReceiptOptions {
  readonly vaultId: string;
  localPrincipal(): string;
  readonly signer: ReceiptSignerPort;
  readonly claims: ReceiptClaimLookupPort;
  readonly deviceLinkVerifier: ReceiptDeviceLinkVerifierPort;
  readonly relayReceiptVerifier?: ReceiptRelayReceiptVerifierPort;
  readonly keyStatus?: ReceiptKeyStatusPort;
  readonly blockPort?: ReceiptBlockPort;
  readonly disputePort?: ReceiptDisputePort;
}
