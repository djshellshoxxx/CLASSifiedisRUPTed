// DIV-12: files are parsed strictly before verification, so a repeated field name is rejected
// instead of silently keeping the last value.
import { parseStrictJson } from '../../../packages/federation/src/index.ts';
import { UiError } from './ui-error.ts';
import type { ShellKey } from './ui-text.ts';

/** `maxBytes` is the caller's file-size limit. It bounds the decoded text, which is never longer in characters. */
export function parseImportJson(text: string, maxBytes: number): unknown {
  try { return parseStrictJson(text, { maxRawBytes: maxBytes }); }
  catch { throw new UiError('error.file_invalid_json'); }
}

/** Validates file presence and byte cap, then parses with DIV-12 duplicate-key rejection. */
export async function readJsonFile(
  file: File | undefined,
  maxBytes: number,
  errors: { readonly missing?: ShellKey; readonly tooLarge?: ShellKey } = {},
): Promise<unknown> {
  if (!file) throw new UiError(errors.missing ?? 'error.choose_file');
  if (file.size > maxBytes) throw new UiError(errors.tooLarge ?? 'error.import_too_large');
  return parseImportJson(await file.text(), maxBytes);
}
