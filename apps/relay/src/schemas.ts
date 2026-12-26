// Named record schemas served at `GET /api/v1/schemas` (CTR-SCH-001 SCH-1). Each definition is the one its owning
// package exports; nothing is redefined here. A schema name has exactly one entry: a second one fails at load.
import { FLAG_SETTING_SCHEMA_ID, flagSettingSchema } from '@classrup/platform/flags';
import { BACKUP_RECORD_SCHEMA_ID, backupRecordSchema } from '@classrup/platform/backups';
import { accountLimitSchema } from '@classrup/moderation/antifraud/limits';
import { riskAssessmentSchema } from '@classrup/moderation/antifraud/risk';
import { signalSchema } from '@classrup/moderation/antifraud/signals';
import * as z from 'zod';

const DEFINITIONS: readonly (readonly [string, z.ZodType])[] = [
  [BACKUP_RECORD_SCHEMA_ID, backupRecordSchema],
  [FLAG_SETTING_SCHEMA_ID, flagSettingSchema],
  ['classrup.moderation.accountlimit/v1', accountLimitSchema],
  ['classrup.moderation.riskassessment/v1', riskAssessmentSchema],
  ['classrup.moderation.signal/v1', signalSchema],
];

/** Schema name to JSON Schema. Refinements JSON Schema cannot express are left out: the zod definition is the rule. */
export function renderSchemas(definitions: readonly (readonly [string, z.ZodType])[] = DEFINITIONS): Readonly<Record<string, unknown>> {
  const out: Record<string, unknown> = {};
  for (const [name, schema] of definitions) {
    if (name in out) throw new Error(`schema ${name} is defined twice`);
    out[name] = z.toJSONSchema(schema, { io: 'input', unrepresentable: 'any' });
  }
  return out;
}
