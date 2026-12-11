export type ManualDeviceProfile = 'Pixel 7' | 'iPhone 14';

export interface ManualKeyboardSessionRecord {
  readonly testId: 'TEST-PS-109-09.T14';
  readonly device: ManualDeviceProfile;
  readonly keyboardType: 'external_hardware_keyboard';
  readonly dateIso: string;
  readonly owner: string;
  readonly criteriaPassed: readonly ('2.4.11' | '2.5.7' | '2.5.8')[];
  readonly blockers: number;
}

export interface ManualChecklistValidation {
  readonly valid: boolean;
  readonly missingDevices: readonly ManualDeviceProfile[];
  readonly missingCriteria: readonly string[];
  readonly errors: readonly string[];
}

const REQUIRED_DEVICES: readonly ManualDeviceProfile[] = ['Pixel 7', 'iPhone 14'];
const REQUIRED_CRITERIA = ['2.4.11', '2.5.7', '2.5.8'] as const;

/** Validates PS-109-09.R04 manual hardware-keyboard device session entries for F14.S01.M03 release checklist. */
export function validateManualKeyboardChecklist(
  records: readonly ManualKeyboardSessionRecord[],
): ManualChecklistValidation {
  const errors: string[] = [];
  const seenDevices = new Set<ManualDeviceProfile>();
  const missingCriteriaSet = new Set<string>();

  for (const record of records) {
    if (!record.owner.trim()) errors.push(`Missing owner for ${record.device}`);
    if (!/^\d{4}-\d{2}-\d{2}/.test(record.dateIso)) errors.push(`Invalid date for ${record.device}`);
    if (record.blockers !== 0) errors.push(`Recorded ${record.blockers} blockers on ${record.device}`);
    seenDevices.add(record.device);
    for (const c of REQUIRED_CRITERIA) {
      if (!record.criteriaPassed.includes(c)) missingCriteriaSet.add(`${record.device}:${c}`);
    }
  }

  const missingDevices = REQUIRED_DEVICES.filter((d) => !seenDevices.has(d));
  const missingCriteria = [...missingCriteriaSet];
  return {
    valid: errors.length === 0 && missingDevices.length === 0 && missingCriteria.length === 0,
    missingDevices,
    missingCriteria,
    errors,
  };
}
