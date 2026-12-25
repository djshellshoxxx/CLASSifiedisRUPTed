// DIV-12: files are parsed strictly before verification, so a repeated field name is rejected
// instead of silently keeping the last value.
import { parseStrictJson } from '../../../packages/federation/src/index.ts';
import { UiError } from './ui-error.ts';

/** `maxBytes` is the caller's file-size limit. It bounds the decoded text, which is never longer in characters. */
export function parseImportJson(text: string, maxBytes: number): unknown {
  try { return parseStrictJson(text, { maxRawBytes: maxBytes }); }
  catch { throw new UiError('error.file_invalid_json'); }
}
