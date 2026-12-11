// Log and error redaction for F16.S01.M02 (PS-127): key deny-list, labelled 43-char base64url / 64-char hex
// pattern scanner, Error/stack scrubbing, Secret wrapper detection, and redaction metrics.
// Isomorphic: zero node: imports.
import { truncateIp, type Logger, type LogFields, type MetricsRegistry } from '@classrup/kernel';
import { encodeBase64url } from '../../cryptography/index.ts';
import { bytesToHex, isSecret, SECRET_REDACTED, type Secret } from './secret.ts';

const TEXT_ENCODER = new TextEncoder();

export const SECRET_DROP_KEYS: ReadonlySet<string> = new Set([
  'token',
  'secret',
  'password',
  'privatekey',
  'recoverycode',
  'email',
  'address',
  'lat',
  'lon',
  'note',
  'body',
  'ciphertext',
  'authorization',
  'cookie',
  'setcookie',
  'passphrase',
  'apikey',
  'latitude',
  'longitude',
  'lng',
  'plaintext',
  'bearer',
  'pwd',
  'passwd',
  'pepper',
  'vapid',
  'smtppassword',
  'datakey',
  'signingkey',
  'secretkey',
  'accesskey',
  'credential',
  'credentials',
]);

export const SECRET_DROP_SUFFIXES: readonly string[] = [
  'token',
  'secret',
  'password',
  'privatekey',
  'recoverycode',
  'email',
  'address',
  'note',
  'body',
  'ciphertext',
  'passphrase',
  'passwd',
  'pepper',
  'apikey',
  'datakey',
  'signingkey',
  'secretkey',
  'accesskey',
  'credential',
  'credentials',
];

export const SECRET_KEY_PREFIXES: readonly string[] = ['relaysecret', 'classrupsecret'];

const IP_KEYS = new Set([
  'ip',
  'ipaddress',
  'remoteaddress',
  'clientip',
  'remoteip',
  'forwardedfor',
  'xforwardedfor',
  'xrealip',
]);

const MAX_DEPTH = 12;
const MAX_STRING = 4096;

function normalizeKey(key: string): string {
  return key.toLowerCase().replace(/[-_]/g, '');
}

export function isSecretDeniedKey(key: string): boolean {
  const n = normalizeKey(key);
  return (
    SECRET_DROP_KEYS.has(n) ||
    SECRET_KEY_PREFIXES.some((p) => n.startsWith(p)) ||
    SECRET_DROP_SUFFIXES.some((s) => n.endsWith(s))
  );
}

function isIpKey(key: string): boolean {
  return IP_KEYS.has(normalizeKey(key));
}

// Fast, strictly linear (non-backtracking) patterns for labelled secrets and well-known token formats.
const LABELLED_SECRET_RE =
  /(?:^|[^A-Za-z0-9_-])((?:RELAY|CLASSRUP)_SECRET_[A-Z0-9_]+|[A-Za-z0-9_-]{0,32}(?:token|secret|password|passwd|pwd|private[-_]?key|api[-_]?key|passphrase|pepper|data[-_]?key|signing[-_]?key|access[-_]?key|vapid(?:[-_]?private[-_]?key)?|credential(?:s)?)|authorization|bearer)(['"]?\s*(?:=|:)\s*(?:Bearer\s+|Basic\s+)?["']?)([^\s"',;}{)\]`]{4,})/gi;

const BEARER_RE = /\b(Authorization\s*:\s*(?:Bearer|Basic)\s+|Bearer\s+)([A-Za-z0-9_+/=.-]{8,})/gi;
const URL_CREDS_RE = /(https?:\/\/)([^:/\s@]{1,128}):([^\s/@]{1,256})@/gi;
const KNOWN_TOKEN_RE =
  /\b(?:AKIA[0-9A-Z]{16}|ASIA[0-9A-Z]{16}|gh[pousr]_[A-Za-z0-9_]{36,}|github_pat_[A-Za-z0-9_]{22,}|xox[baprs]-[0-9A-Za-z-]{10,}|[sr]k_(?:live|test)_[0-9A-Za-z]{20,}|eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,})\b/g;

// Standalone 43-char base64url or 64-char hex explicitly preceded by a deny-listed label within a single token.
const LABELLED_43_OR_64_RE =
  /(?:^|[^A-Za-z0-9_-])([A-Za-z0-9_-]{0,32}(?:token|secret|password|passwd|pwd|key|pepper|bearer|auth|credential)[A-Za-z0-9_-]{0,24})(['"]?[^A-Za-z0-9_=-]{1,12})([A-Fa-f0-9]{64}|[A-Za-z0-9_-]{43})(?![A-Za-z0-9_-])/gi;

export interface RedactOptions {
  readonly knownSecrets?: Iterable<Secret | string>;
  readonly metrics?: MetricsRegistry;
}

function buildKnownForms(knownSecrets: Iterable<Secret | string> | undefined): string[] {
  if (!knownSecrets) return [];
  const forms = new Set<string>();
  for (const entry of knownSecrets) {
    const raw = isSecret(entry) ? entry.reveal() : typeof entry === 'string' ? entry : '';
    if (raw.length < 4) continue;
    forms.add(raw);
    const bytes = TEXT_ENCODER.encode(raw);
    forms.add(encodeBase64url(bytes));
    const hex = bytesToHex(bytes);
    forms.add(hex);
    forms.add(hex.toUpperCase());
  }
  // Longest first so substring overlaps redact the fullest match.
  return [...forms].sort((a, b) => b.length - a.length);
}

function stripPemBlocksLinear(text: string): { readonly text: string; readonly changed: boolean } {
  let out = text;
  let changed = false;
  let searchFrom = 0;
  while (true) {
    const start = out.indexOf('-----BEGIN ', searchFrom);
    if (start === -1) break;
    const headerEnd = out.indexOf('-----', start + 11);
    if (headerEnd === -1) break;
    const label = out.slice(start + 11, headerEnd);
    if (!label.endsWith('PRIVATE KEY')) {
      searchFrom = headerEnd + 5;
      continue;
    }
    const endMarker = `-----END ${label}-----`;
    const endIdx = out.indexOf(endMarker, headerEnd + 5);
    const sliceEnd = endIdx !== -1 ? endIdx + endMarker.length : out.length;
    out = `${out.slice(0, start)}${SECRET_REDACTED}${out.slice(sliceEnd)}`;
    changed = true;
    searchFrom = start + SECRET_REDACTED.length;
  }
  return { text: out, changed };
}

export function redactText(
  text: string,
  options: { readonly knownForms?: readonly string[]; readonly onRedacted?: () => void } = {},
): string {
  // Bound input length BEFORE executing any regexes to guarantee linear O(N) runtime.
  let out = text.length > MAX_STRING + 128 ? text.slice(0, MAX_STRING + 128) : text;
  let changed = false;

  if (options.knownForms && options.knownForms.length > 0) {
    for (const form of options.knownForms) {
      if (out.includes(form)) {
        out = out.replaceAll(form, SECRET_REDACTED);
        changed = true;
      }
    }
  }

  if (out.includes('-----BEGIN ')) {
    const pemRes = stripPemBlocksLinear(out);
    if (pemRes.changed) {
      out = pemRes.text;
      changed = true;
    }
  }

  out = out.replace(URL_CREDS_RE, (_m, scheme: string, user: string) => {
    changed = true;
    return `${scheme}${user}:${SECRET_REDACTED}@`;
  });

  out = out.replace(BEARER_RE, (_m, prefix: string) => {
    changed = true;
    return `${prefix}${SECRET_REDACTED}`;
  });

  out = out.replace(
    LABELLED_43_OR_64_RE,
    (full, label: string, sep: string, value: string) => {
      if (value === SECRET_REDACTED) return full;
      changed = true;
      const prefixChar = full.startsWith(label) ? '' : full[0] ?? '';
      return `${prefixChar}${label}${sep}${SECRET_REDACTED}`;
    },
  );

  out = out.replace(
    LABELLED_SECRET_RE,
    (full, key: string, sep: string, value: string) => {
      if (key.endsWith('_FILE')) return full;
      if (value === SECRET_REDACTED || value === '[redacted]') return full;
      changed = true;
      const prefixChar = full.startsWith(key) ? '' : full[0] ?? '';
      return `${prefixChar}${key}${sep}${SECRET_REDACTED}`;
    },
  );

  out = out.replace(KNOWN_TOKEN_RE, () => {
    changed = true;
    return SECRET_REDACTED;
  });

  const ip = truncateIp(out.trim());
  if (ip) {
    changed = true;
    out = ip;
  }

  if (changed) options.onRedacted?.();
  return out.length > MAX_STRING ? `${out.slice(0, MAX_STRING)}…` : out;
}

function redactIpValue(v: unknown): unknown {
  if (typeof v !== 'string') return SECRET_REDACTED;
  return v
    .split(',')
    .map((p) => truncateIp(p.trim()) ?? SECRET_REDACTED)
    .join(', ');
}

function walkValue(
  value: unknown,
  seen: WeakSet<object>,
  depth: number,
  ctx: { readonly knownForms: readonly string[]; readonly onRedacted: () => void },
): unknown {
  if (depth > MAX_DEPTH) return '[depth]';
  if (isSecret(value)) {
    ctx.onRedacted();
    return SECRET_REDACTED;
  }
  switch (typeof value) {
    case 'string':
      return redactText(value, ctx);
    case 'bigint':
      return value.toString();
    case 'function':
    case 'symbol':
      return undefined;
    case 'object': {
      if (value === null) return null;
      if (seen.has(value)) return '[circular]';
      seen.add(value);
      if (value instanceof Error) {
        const out: Record<string, unknown> = {
          name: value.name,
          message: redactText(value.message, ctx),
        };
        const code = (value as { code?: unknown }).code;
        if (typeof code === 'string') out['code'] = code;
        if (value.stack) {
          out['stack'] = redactText(value.stack.split('\n').slice(0, 8).join('\n'), ctx);
        }
        if (value.cause !== undefined) {
          out['cause'] = walkValue(value.cause, seen, depth + 1, ctx);
        }
        return out;
      }
      if (Array.isArray(value)) {
        return value.map((item) => walkValue(item, seen, depth + 1, ctx));
      }
      if (value instanceof Date) return value.toISOString();
      if (value instanceof Uint8Array || ArrayBuffer.isView(value)) {
        return `[Uint8Array(${value.byteLength})]`;
      }
      const out: Record<string, unknown> = {};
      for (const [k, v] of Object.entries(value)) {
        if (isIpKey(k)) {
          out[k] = redactIpValue(v);
        } else if (isSecretDeniedKey(k)) {
          ctx.onRedacted();
          out[k] = SECRET_REDACTED;
        } else {
          out[k] = walkValue(v, seen, depth + 1, ctx);
        }
      }
      return out;
    }
    default:
      return value;
  }
}

/**
 * Redacts Secret wrappers, deny-listed keys, labelled 43-char base64url / 64-char hex runs,
 * known provider secret formats, PEM blocks, and optional known raw secret values.
 */
export function redactSecrets(value: unknown, options: RedactOptions = {}): unknown {
  const knownForms = buildKnownForms(options.knownSecrets);
  const counter = options.metrics?.counter({
    name: 'classrup_security_log_redactions_total',
    help: 'Total secret redactions applied before logging or serialization.',
    labels: [],
  });
  const onRedacted = (): void => {
    counter?.inc();
  };
  return walkValue(value, new WeakSet(), 0, { knownForms, onRedacted });
}

export interface SecretRedactor {
  redact(value: unknown): unknown;
  redactString(text: string): string;
  wrapLogger(logger: Logger): Logger;
}

/** Creates a reusable redactor bound to known secrets (if any) and optional metrics. */
export function createSecretRedactor(options: {
  readonly getKnownSecrets?: () => Iterable<Secret | string>;
  readonly knownSecrets?: Iterable<Secret | string>;
  readonly metrics?: MetricsRegistry;
} = {}): SecretRedactor {
  const counter = options.metrics?.counter({
    name: 'classrup_security_log_redactions_total',
    help: 'Total secret redactions applied before logging or serialization.',
    labels: [],
  });
  const onRedacted = (): void => {
    counter?.inc();
  };
  const currentKnownForms = (): string[] =>
    buildKnownForms(options.getKnownSecrets ? options.getKnownSecrets() : options.knownSecrets);

  const redactFn = (value: unknown): unknown =>
    walkValue(value, new WeakSet(), 0, { knownForms: currentKnownForms(), onRedacted });

  const redactString = (text: string): string =>
    redactText(text, { knownForms: currentKnownForms(), onRedacted });

  const wrapLogger = (inner: Logger): Logger => {
    const cleanFields = (fields?: LogFields): LogFields | undefined =>
      fields === undefined ? undefined : (redactFn(fields) as LogFields);
    return {
      debug: (msg, fields) => inner.debug(redactString(msg), cleanFields(fields)),
      info: (msg, fields) => inner.info(redactString(msg), cleanFields(fields)),
      warn: (msg, fields) => inner.warn(redactString(msg), cleanFields(fields)),
      error: (msg, fields) => inner.error(redactString(msg), cleanFields(fields)),
      child: (bindings) => wrapLogger(inner.child((cleanFields(bindings) ?? {}) as LogFields)),
      dropped: () => inner.dropped(),
    };
  };

  return { redact: redactFn, redactString, wrapLogger };
}
