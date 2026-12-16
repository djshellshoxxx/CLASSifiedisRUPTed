import { federationSignatureErrors } from '@classrup/federation';
import { securitySignatureErrors } from '@classrup/security';
import { describe, expect, it } from 'vitest';
import { CODE_DIVERGENCES, LEGACY_CODE_MAP, PORT_ERROR_CODES, PORT_ERROR_MEANING, mapLegacyCode } from './errors.ts';

describe('PortErrorCode contract', () => {
  const ELEVEN = [
    'PORT_CANONICALIZATION_FAILED',
    'PORT_CID_MISMATCH',
    'PORT_DID_UNSUPPORTED',
    'PORT_ENVELOPE_INVALID',
    'PORT_EXT_REJECTED',
    'PORT_INTERNAL',
    'PORT_INVALID_INPUT',
    'PORT_LIMIT_EXCEEDED',
    'PORT_NOT_CANONICAL',
    'PORT_SIGNATURE_INVALID',
    'PORT_UNSUPPORTED_VERSION',
  ];

  it('declares the eleven stable codes, UPPER_SNAKE, PORT_ prefixed, unique (CTR-ERR-001 ERR-1)', () => {
    expect([...PORT_ERROR_CODES].sort()).toEqual(ELEVEN);
    expect(new Set(PORT_ERROR_CODES).size).toBe(PORT_ERROR_CODES.length);
    for (const c of PORT_ERROR_CODES) expect(c).toMatch(/^PORT_[A-Z]+(_[A-Z]+)*$/);
  });

  it('the old catch-all PORT_NOT_CANONICAL is split: four codes with four distinct meanings, each documented in the table', () => {
    for (const c of ['PORT_NOT_CANONICAL', 'PORT_CANONICALIZATION_FAILED', 'PORT_ENVELOPE_INVALID', 'PORT_LIMIT_EXCEEDED']) {
      expect(PORT_ERROR_CODES, c).toContain(c);
      expect(PORT_ERROR_MEANING[c as keyof typeof PORT_ERROR_MEANING].length, c).toBeGreaterThan(30);
    }
    expect(new Set(Object.values(PORT_ERROR_MEANING)).size).toBe(Object.keys(PORT_ERROR_MEANING).length);
  });

  it('every code has a documented meaning (no code without a row)', () => {
    expect(Object.keys(PORT_ERROR_MEANING).sort()).toEqual([...PORT_ERROR_CODES].sort());
  });
});

describe('legacy error-code mapping table', () => {
  const mapped = new Set(LEGACY_CODE_MAP.map((m) => m.legacy));

  it('maps every code of federationSignatureErrors explicitly (drift guard: new upstream code => red)', () => {
    for (const code of Object.keys(federationSignatureErrors.codes)) expect(mapped.has(code), code).toBe(true);
  });

  it('maps every code of securitySignatureErrors explicitly (drift guard)', () => {
    for (const code of Object.keys(securitySignatureErrors.codes)) expect(mapped.has(code), code).toBe(true);
  });

  it('maps the common codes legacy protocol verify/sign can emit', () => {
    expect(mapLegacyCode('UNSUPPORTED_SCHEMA_VERSION')).toBe('PORT_UNSUPPORTED_VERSION');
  });

  it('VALIDATION_FAILED is a wire-side ext verdict (PORT_EXT_REJECTED), never the caller-bug code', () => {
    expect(mapLegacyCode('VALIDATION_FAILED')).toBe('PORT_EXT_REJECTED');
    const row = LEGACY_CODE_MAP.find((m) => m.legacy === 'VALIDATION_FAILED');
    expect(row?.port).toBe('PORT_EXT_REJECTED');
    expect(row?.note).toMatch(/sign/i); // the sign-side override is documented in the table row
  });

  it('PORT_INVALID_INPUT is reserved for caller bugs: no legacy code maps to it any more', () => {
    expect(LEGACY_CODE_MAP.filter((m) => m.port === 'PORT_INVALID_INPUT')).toEqual([]);
  });

  it('has unique legacy keys, valid targets, and a non-empty note per row', () => {
    expect(mapped.size).toBe(LEGACY_CODE_MAP.length);
    for (const row of LEGACY_CODE_MAP) {
      expect(PORT_ERROR_CODES).toContain(row.port);
      expect(row.note.length).toBeGreaterThan(10);
    }
  });

  it('pins the federation-protocol rows', () => {
    expect(mapLegacyCode('FED_SIGNATURE_INVALID')).toBe('PORT_SIGNATURE_INVALID');
    expect(mapLegacyCode('FEDERATION_REQUEST_SIGNATURE_INVALID')).toBe('PORT_SIGNATURE_INVALID');
    expect(mapLegacyCode('FEDERATION_CID_MISMATCH')).toBe('PORT_CID_MISMATCH');
    expect(mapLegacyCode('FEDERATION_ENVELOPE_NOT_CANONICALIZABLE')).toBe('PORT_ENVELOPE_INVALID');
    expect(mapLegacyCode('FEDERATION_DID_UNSUPPORTED')).toBe('PORT_DID_UNSUPPORTED');
  });

  it('the overloaded legacy FEDERATION_ENVELOPE_NOT_CANONICALIZABLE has a DEFAULT port code and lists exactly the codes the adapter may refine it to', () => {
    const row = LEGACY_CODE_MAP.find((m) => m.legacy === 'FEDERATION_ENVELOPE_NOT_CANONICALIZABLE');
    expect(row?.port).toBe('PORT_ENVELOPE_INVALID');
    expect([...(row?.refinedTo ?? [])].sort()).toEqual(['PORT_CANONICALIZATION_FAILED', 'PORT_LIMIT_EXCEEDED', 'PORT_NOT_CANONICAL']);
    expect(row?.note).not.toMatch(/no finer split available/);
    expect(row?.note).toMatch(/refin/i);
  });

  it('refinedTo targets are valid codes, never repeat the default and only appear on rows that need them', () => {
    for (const row of LEGACY_CODE_MAP) {
      for (const t of row.refinedTo ?? []) {
        expect(PORT_ERROR_CODES, `${row.legacy} -> ${t}`).toContain(t);
        expect(t, `${row.legacy} refines to its own default`).not.toBe(row.port);
      }
    }
    expect(LEGACY_CODE_MAP.filter((m) => (m.refinedTo ?? []).length > 0).map((m) => m.legacy)).toEqual(['FEDERATION_ENVELOPE_NOT_CANONICALIZABLE']);
  });

  it('the security-envelope twin (payload not canonical) is a canonicalization failure, not a structure verdict', () => {
    expect(mapLegacyCode('SECURITY_PAYLOAD_NOT_CANONICAL')).toBe('PORT_CANONICALIZATION_FAILED');
  });

  it('fails closed: unknown legacy code becomes PORT_INTERNAL, never a protocol verdict', () => {
    expect(mapLegacyCode('SOMETHING_NEW')).toBe('PORT_INTERNAL');
    expect(mapLegacyCode('')).toBe('PORT_INTERNAL');
  });

  it('security-envelope trust/policy codes are not ported and surface as PORT_INTERNAL', () => {
    for (const c of ['SECURITY_CONTEXT_MISMATCH', 'SECURITY_SIGNER_UNKNOWN', 'SECURITY_BINDING_MISMATCH', 'SECURITY_KEY_REVOKED']) {
      expect(mapLegacyCode(c), c).toBe('PORT_INTERNAL');
    }
  });
});

describe('documented divergence: two codes for one failure', () => {
  it('lists signature failures under FED_/SECURITY_/FEDERATION_REQUEST_ codes, all collapsed to PORT_SIGNATURE_INVALID', () => {
    const sig = CODE_DIVERGENCES.find((d) => d.port === 'PORT_SIGNATURE_INVALID');
    expect(sig).toBeDefined();
    expect(sig?.legacy).toEqual(
      expect.arrayContaining(['FED_SIGNATURE_INVALID', 'SECURITY_SIGNATURE_INVALID', 'FEDERATION_REQUEST_SIGNATURE_INVALID']),
    );
    expect(sig?.note).toMatch(/two codes for one failure/i);
  });

  it('lists cid/hash mismatch divergence (FEDERATION_CID_MISMATCH vs SECURITY_PAYLOAD_HASH_MISMATCH)', () => {
    const cid = CODE_DIVERGENCES.find((d) => d.port === 'PORT_CID_MISMATCH');
    expect(cid?.legacy).toEqual(expect.arrayContaining(['FEDERATION_CID_MISMATCH', 'SECURITY_PAYLOAD_HASH_MISMATCH']));
  });

  it('only lists groups with more than one legacy code', () => {
    for (const d of CODE_DIVERGENCES) expect(d.legacy.length).toBeGreaterThan(1);
  });
});
