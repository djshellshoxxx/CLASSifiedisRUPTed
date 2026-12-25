import { generateKeyPairSync, sign, verify } from 'node:crypto';
import { canonicalJson, sha256Hex } from '@classrup/kernel';
import { describe, expect, it } from 'vitest';
import { buildExportBundle, type ExportSectionPort } from './index.ts';

const keys = generateKeyPairSync('ed25519');
const signer = { principal: 'did:key:zTest', async sign(bytes: Uint8Array) { return sign(null, bytes, keys.privateKey).toString('base64url'); } };
const options = { tenantId: 't', accountId: 'a', signer, now: () => new Date('2026-01-01T00:00:00.000Z') };

function section(name: string, moduleId: string, records: unknown[], schema = `${name}/v1`): ExportSectionPort {
  return {
    section: () => ({ name, moduleId, schemas: [`${name}/v1`], media: false, classifications: { [`${name}/v1`]: { id: { class: 'P1' }, secret: { class: 'P4' } } } }),
    async *lines() { for (const record of records) yield { schema, record }; },
  };
}

describe('CTR-IOX-001:IOX-5 export orchestrator', () => {
  it('CTR-IOX-001:IOX-5 composes module-owned sections into one signed classrup-export/v1 bundle without P4 or unclassified fields', async () => {
    const result = await buildExportBundle([section('b.two', 'F02', [{ id: '2' }]), section('a.one', 'F01', [{ id: '1', secret: 'key', other: 'x' }])], options);
    if (!result.ok) throw new Error(result.error.code);
    const [first, ...body] = result.value.text.trimEnd().split('\n');
    const { signature, ...manifest } = JSON.parse(first!) as Record<string, unknown> & { signature: string };
    expect(manifest).toMatchObject({ format: 'classrup-export/v1', did: signer.principal, modules: ['F01', 'F02'], counts: { 'a.one': 1, 'b.two': 1 } });
    expect(verify(null, Buffer.from(canonicalJson(manifest)), keys.publicKey, Buffer.from(signature, 'base64url'))).toBe(true);
    expect(body).toHaveLength(2);
    expect((manifest['sha256'] as Record<string, string>)['a.one']).toBe(await sha256Hex(`${body[0]}\n`));
    expect(body[0]).not.toContain('key');
    expect(body[0]).not.toContain('other');
  });

  it('CTR-IOX-001:IOX-5 keeps the owner\'s own P2 and P3 fields', async () => {
    const own: ExportSectionPort = {
      section: () => ({ name: 'a.own', moduleId: 'F01', schemas: ['a.own/v1'], media: false, classifications: { 'a.own/v1': { id: { class: 'P1' }, body: { class: 'P2' }, homeCell5: { class: 'P3' } } } }),
      async *lines() { yield { schema: 'a.own/v1', record: { id: '1', body: 'my message', homeCell5: '9q8yy' } }; },
    };
    const result = await buildExportBundle([own], options);
    if (!result.ok) throw new Error(result.error.code);
    expect(result.value.text).toContain('{"record":{"body":"my message","homeCell5":"9q8yy","id":"1"},"schema":"a.own/v1"}');
  });

  it('CTR-IOX-001:IOX-5 a duplicate section name or a failing section fails the whole export', async () => {
    for (const sections of [
      [section('a.one', 'F01', []), section('a.one', 'F02', [])],
      [section('a.one', 'F01', [{ id: '1' }]), section('b.two', 'F02', [{ id: '2' }], 'b.other/v1')],
      [section('a.one', 'F01', [{ id: '1' }]), { ...section('b.two', 'F02', []), lines: () => { throw new Error('unreadable'); } }],
    ]) {
      const result = await buildExportBundle(sections, options);
      expect(result.ok ? 'bundle' : result.error.code).toBe('PRIVACY_EXPORT_SECTION_FAILED');
    }
  });
});
