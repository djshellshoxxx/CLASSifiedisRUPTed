// F10.S01.M03 export sections of commerce (CTR-IOX-001 IOX-5): deals and payments, disputes and receipts.
import { dataExport } from '@classrup/privacy';
import { currencyRepo } from './valuation/currency/index.ts';
import { fxQuoteRepo } from './valuation/rates/index.ts';
import { dealRepo, paymentClaimRepo } from './payments/noncustodial/index.ts';
import { CASH_TERMS_CLASSIFICATION_MAP, CASH_TERMS_SCHEMA, cashTermsRepo } from './payments/cash/index.ts';
import { chainObservationRepo, cryptoRequestRepo } from './payments/crypto/index.ts';
import { DISPUTE_CLASSIFICATION_MAP, DISPUTE_SCHEMA, disputeCaseRepo } from './settlement/disputes/index.ts';
import { receiptRepo, RECEIPT_CLASSIFICATION_MAP, RECEIPT_SCHEMA } from './settlement/receipts/index.ts';
import { RECONCILIATION_CLASSIFICATION_MAP, RECONCILIATION_REPORT_SCHEMA, reconciliationReportRepo } from './settlement/reconciliation/index.ts';

type Data = Record<string, unknown>;
const payParty = (data: Data | undefined, did: string): boolean => data?.['payerId'] === did || data?.['payeeId'] === did;
const cashParty = (data: Data | undefined, did: string): boolean => data?.['proposerId'] === did || data?.['payerId'] === did;
const classesOf = (fields: Readonly<Record<string, { readonly class: 'P0' | 'P1' | 'P2' | 'P3' | 'P4' }>>) =>
  Object.fromEntries(Object.entries(fields).map(([path, field]) => [path, field.class]));

const section = dataExport.recordSection;

export const commerceExportSections = [
  section({ name: 'commerce.deals', moduleId: 'F09.S01.M01', records: [
    { repo: dealRepo, schema: 'classrup.commerce.deal/v1', class: 'P2',
      mine: (data, { ownerDid }) => (data['parties'] as readonly Data[] | undefined)?.some((p) => p['did'] === ownerDid) ?? false },
    { repo: paymentClaimRepo, schema: 'classrup.commerce.payment_claim/v1', class: 'P2', mine: (data, { ownerDid }) => payParty(data, ownerDid) },
    { repo: cashTermsRepo, schema: CASH_TERMS_SCHEMA, class: 'P2', classes: classesOf(CASH_TERMS_CLASSIFICATION_MAP.fields as never), mine: (data, { ownerDid }) => cashParty(data, ownerDid) },
    { repo: reconciliationReportRepo, schema: RECONCILIATION_REPORT_SCHEMA, class: 'P2', classes: classesOf(RECONCILIATION_CLASSIFICATION_MAP.fields as never) },
  ] }),
  section({ name: 'commerce.crypto', moduleId: 'F09.S01.M03', records: [
    { repo: cryptoRequestRepo, schema: 'classrup.commerce.crypto_request/v1', class: 'P2', mine: (data, { ownerDid }) => payParty(data, ownerDid) },
    { repo: chainObservationRepo, schema: 'classrup.commerce.chain_observation/v1', class: 'P2',
      mine: (data, { ownerDid, get }) => payParty(get(cryptoRequestRepo.type, String(data['requestId'])), ownerDid) },
  ], excluded: { 'commerce.crypto_verifier_config': 'device-local verifier endpoint settings (P3/P4)' } }),
  // Fiat rows are the bundled ISO reference list, not user data.
  section({ name: 'commerce.currencies', moduleId: 'F09.S03.M01',
    records: [{ repo: currencyRepo, schema: 'classrup.commerce.currency_def/v1', class: 'P0', mine: (data) => data['kind'] !== 'fiat' }],
    excluded: { 'commerce.currency_seed': 'bundled reference data', 'commerce.currency_counter': 'rate counter' } }),
  section({ name: 'commerce.fx_quotes', moduleId: 'F09.S03.M02', records: [{ repo: fxQuoteRepo, schema: 'classrup.commerce.fx_quote/v1', class: 'P1' }] }),
  // `bare` keeps the record shape that the modules' own import ports read.
  section({ name: 'commerce.disputes', moduleId: 'F09.S02.M02', records: [
    { repo: disputeCaseRepo, schema: DISPUTE_SCHEMA, class: 'P2', classes: classesOf(DISPUTE_CLASSIFICATION_MAP.fields as never), bare: true },
  ] }),
  section({ name: 'commerce.receipts', moduleId: 'F09.S02.M01', records: [
    { repo: receiptRepo, schema: RECEIPT_SCHEMA, class: 'P2', classes: classesOf(RECEIPT_CLASSIFICATION_MAP.fields as never), bare: true },
  ], excluded: { 'commerce.receipt_key_revocation': 'cached public key status' } }),
];

commerceExportSections.forEach(dataExport.registerExportSection);
