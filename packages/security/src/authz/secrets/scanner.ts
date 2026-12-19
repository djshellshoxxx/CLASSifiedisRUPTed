// Isomorphic CI & pre-commit secret scanner engine for F16.S01.M02 (PS-127-02, T09, T10).
// Never includes matched secret values in findings or formatted reports (prints ruleId, path, line, 4-char sha256 prefix).
// Rejects inline suppression comments; supports reviewed SHA-256 (path + match hash) allowlist only.
import { appError, err, ok, z, type AppError, type Result } from '@classrup/kernel';
import { sha256 } from '../../cryptography/index.ts';
import { bytesToHex } from './secret.ts';

const TEXT_ENCODER = new TextEncoder();

export const SCANNER_RULES_VERSION = 'v1' as const;
export const PRIOR_SCANNER_RULES_VERSION = 'v0' as const;
export const SUPPORTED_SCANNER_RULES_VERSIONS = [
  SCANNER_RULES_VERSION,
  PRIOR_SCANNER_RULES_VERSION,
] as const;

export type ScannerRulesVersion = (typeof SUPPORTED_SCANNER_RULES_VERSIONS)[number];

export interface SecretScanFinding {
  readonly ruleId: string;
  readonly rulesVersion: ScannerRulesVersion;
  readonly severity: 'error';
  readonly path: string;
  readonly line: number;
  readonly fingerprint: string;
  readonly sha256: string;
  readonly message: string;
}

export interface SecretScanAllowlistEntry {
  readonly path: string;
  readonly sha256: string;
  readonly ruleId?: string;
  readonly reason: string;
  readonly expiresAt?: string;
}

export interface SecretScanAllowlist {
  readonly version: 1;
  readonly entries: readonly SecretScanAllowlistEntry[];
}

export interface SecretScanResult {
  readonly ok: boolean;
  readonly exitCode: 0 | 1;
  readonly rulesVersion: ScannerRulesVersion;
  readonly scannedFiles: number;
  readonly scannedLines: number;
  readonly allowlistedCount: number;
  readonly findings: readonly SecretScanFinding[];
}

const allowlistEntrySchema = z.strictObject({
  path: z.string().min(1).max(512),
  sha256: z.string().regex(/^[0-9a-f]{64}$/),
  ruleId: z.string().min(1).max(64).optional(),
  reason: z.string().min(3).max(500),
  expiresAt: z.string().min(10).max(64).optional(),
});

const allowlistSchema = z.strictObject({
  version: z.literal(1),
  entries: z.array(allowlistEntrySchema).max(2000),
});

export function parseAllowlist(raw: unknown): Result<SecretScanAllowlist, AppError> {
  const parsed = allowlistSchema.safeParse(raw);
  if (!parsed.success) {
    return err(appError('VALIDATION_FAILED', { fields: [{ path: 'allowlist', code: 'INVALID_ALLOWLIST' }] }));
  }
  return ok(parsed.data);
}

export function createAllowlistEntry(params: {
  readonly path: string;
  readonly match: string;
  readonly ruleId?: string;
  readonly reason: string;
  readonly expiresAt?: string;
}): SecretScanAllowlistEntry {
  return {
    path: normalizeScanPath(params.path),
    sha256: bytesToHex(sha256(TEXT_ENCODER.encode(params.match))),
    ...(params.ruleId ? { ruleId: params.ruleId } : {}),
    reason: params.reason,
    ...(params.expiresAt ? { expiresAt: params.expiresAt } : {}),
  };
}

export function normalizeScanPath(filePath: string): string {
  return filePath.replace(/\\/g, '/').replace(/^\.\//, '');
}

export function shannonEntropy(input: string): number {
  if (input.length === 0) return 0;
  const counts = new Map<string, number>();
  for (let i = 0; i < input.length; i += 1) {
    const ch = input[i]!;
    counts.set(ch, (counts.get(ch) ?? 0) + 1);
  }
  let entropy = 0;
  for (const count of counts.values()) {
    const p = count / input.length;
    entropy -= p * Math.log2(p);
  }
  return entropy;
}

const FORBIDDEN_FILE_PATTERNS: readonly RegExp[] = [
  /(?:^|\/)\.env(?:\.[^/]+)?$/i,
  /(?:^|\/)[^/]+\.(?:pem|key|p12|pfx)$/i,
  /(?:^|\/)id_(?:rsa|dsa|ecdsa|ed25519)$/i,
];

const ALLOWED_TEMPLATE_FILE_PATTERNS: readonly RegExp[] = [
  /(?:^|\/)\.env\.(?:example|sample|template)$/i,
];

export function isForbiddenSecretFilename(filePath: string): boolean {
  const normalized = normalizeScanPath(filePath);
  if (ALLOWED_TEMPLATE_FILE_PATTERNS.some((re) => re.test(normalized))) {
    return false;
  }
  return FORBIDDEN_FILE_PATTERNS.some((re) => re.test(normalized));
}

const INLINE_SUPPRESSION_RE =
  /(?:#|\/\/|\/\*)\s*(?:scan:ignore|allow-secret|secret-scan:ignore|gitleaks:allow|trufflehog:ignore)\b/i;

interface LinePatternRule {
  readonly id: string;
  readonly regex: RegExp;
  readonly message: string;
  /** Optional group index capturing just the secret material for hashing/entropy checks. */
  readonly captureGroup?: number;
  readonly minEntropy?: number;
  readonly neverAllowlist?: boolean;
  readonly skipAllowlistFiles?: boolean;
  readonly sinceVersion: ScannerRulesVersion;
}

const LINE_RULES: readonly LinePatternRule[] = [
  {
    id: 'SEC-INLINE-SUPPRESSION',
    regex: INLINE_SUPPRESSION_RE,
    message: 'Inline secret scanner suppression comment is prohibited; use a reviewed SHA-256 allowlist.',
    neverAllowlist: true,
    sinceVersion: 'v0',
  },
  {
    id: 'SEC-PEM-PRIVATE-KEY',
    regex: /-----BEGIN\s+(?:[A-Z0-9]+\s+)*PRIVATE KEY-----/,
    message: 'PEM private key header detected.',
    sinceVersion: 'v0',
  },
  {
    id: 'SEC-AWS-ACCESS-KEY',
    regex: /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/,
    message: 'AWS access key identifier detected.',
    sinceVersion: 'v0',
  },
  {
    id: 'SEC-GITHUB-TOKEN',
    regex: /\b(?:gh[pousr]_[A-Za-z0-9_]{36,}|github_pat_[A-Za-z0-9_]{22,})\b/,
    message: 'GitHub personal access token detected.',
    sinceVersion: 'v0',
  },
  {
    id: 'SEC-STRIPE-KEY',
    regex: /\b(?:sk|rk)_(?:live|test)_[0-9a-zA-Z]{24,}\b/,
    message: 'Stripe API key detected.',
    sinceVersion: 'v0',
  },
  {
    id: 'SEC-SLACK-TOKEN',
    regex: /\bxox(?:b|p|a|r|s)-[0-9A-Za-z-]{10,}\b/,
    message: 'Slack token detected.',
    sinceVersion: 'v0',
  },
  {
    id: 'SEC-JWT',
    regex: /\beyJ[A-Za-z0-9_-]{10,}\.eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b/,
    message: 'Hardcoded JWT bearer token detected.',
    sinceVersion: 'v1',
  },
  {
    id: 'SEC-URL-CREDENTIALS',
    regex: /\b[a-zA-Z][a-zA-Z0-9+.-]*:\/\/[^\s/:@"'`]+:[^\s/@"'`]+@[^\s/"'`]+/,
    message: 'Embedded credentials in URL detected.',
    sinceVersion: 'v1',
  },
  {
    id: 'SEC-RELAY-SECRET-LITERAL',
    regex: /\b(?:RELAY|CLASSRUP)_SECRET_(?!\w*_FILE\b)[A-Z0-9_]+(?:\s*[:=]\s*['"`]([A-Za-z0-9+/=_-]{8,})['"`]|\s*=\s*(?![A-Z0-9_]+(?:\s|$))([A-Za-z0-9+=_-]{16,}))/,
    message: 'Hardcoded RELAY_SECRET_ / CLASSRUP_SECRET_ literal assignment detected.',
    sinceVersion: 'v0',
  },
  {
    id: 'SEC-LABELLED-B64URL-43',
    regex: /\b[A-Za-z0-9_-]{0,32}(?:secret|token|pepper|vapid|private[_-]?key|api[_-]?key|password|passwd|credential)[A-Za-z0-9_-]{0,16}['"]?[^=\n]{0,30}[:=]\s*['"]([A-Za-z0-9_-]{43}=?)['"]/i,
    captureGroup: 1,
    message: 'Labelled 43-character base64url secret literal detected.',
    sinceVersion: 'v0',
  },
  {
    id: 'SEC-HEX-64',
    regex: /(?:^|[^0-9a-fA-F])([0-9a-fA-F]{64})(?:[^0-9a-fA-F]|$)/,
    captureGroup: 1,
    message: 'High-entropy 64-character hexadecimal string literal detected.',
    skipAllowlistFiles: true,
    sinceVersion: 'v0',
  },
  {
    id: 'SEC-ENTROPY-ASSIGNMENT',
    regex: /\b[A-Za-z0-9_-]{0,32}(?:secret|token|password|passwd|pepper|private[_-]?key|api[_-]?key|signing[_-]?key|data[_-]?key|vapid|credential)[A-Za-z0-9_-]{0,16}['"]?\s*[:=]\s*['"]([A-Za-z0-9+/=_-]{20,})['"]/i,
    captureGroup: 1,
    minEntropy: 3.8,
    message: 'High-entropy string literal assigned to a secret identifier.',
    sinceVersion: 'v1',
  },
];

const PLACEHOLDER_RE =
  /^(?:REDACTED|\[REDACTED\]|example|placeholder|changeme|dummy|test-only|xxx+|0{16,}|(?:RELAY|CLASSRUP)_SECRET_|(?:placeholder|example|dummy|sample)(?:-[a-z]+){1,4})$/i;

function isPlaceholderMatch(text: string): boolean {
  if (PLACEHOLDER_RE.test(text)) return true;
  if (/^\$\{.+\}$/.test(text)) return true;
  if (/^<\w[\w-]*>$/.test(text)) return true;
  return false;
}

function isAllowlistMetadataPath(path: string): boolean {
  const norm = normalizeScanPath(path).replace(/^\/+/, '');
  return norm === 'tools/ci/secrets-allowlist.json';
}

const HEX64_DIGEST_LABEL_RE =
  /(?:sha-?256|digest|checksum|commit(?:Sha)?|tree(?:Sha)?|parent(?:Sha)?|head(?:Sha)?|base(?:Sha)?|merge(?:Sha)?|blob|merkle|fileHash|expectedHash|actualHash|contentHash|manifestHash|bundleHash|lockHash|specHash|before|after)\b[^0-9a-fA-F\n]{0,20}$/i;

const HEX64_SECRET_KEYWORD_RE =
  /(?:secret|token|password|passwd|pepper|private[_-]?key|api[_-]?key|signing[_-]?key|data[_-]?key|vapid|credential|master[_-]?key|encryption[_-]?key|auth[_-]?key|[_-]sk\b)/i;

function isAllowlisted(
  allowlist: SecretScanAllowlist | undefined,
  path: string,
  hashHex: string,
  ruleId: string,
  nowMs: number,
): boolean {
  if (!allowlist) return false;
  const norm = normalizeScanPath(path);
  for (const entry of allowlist.entries) {
    if (normalizeScanPath(entry.path) !== norm) continue;
    if (entry.sha256 !== hashHex) continue;
    if (entry.ruleId && entry.ruleId !== ruleId) continue;
    if (entry.expiresAt) {
      const expMs = Date.parse(entry.expiresAt);
      if (Number.isFinite(expMs) && nowMs > expMs) continue;
    }
    return true;
  }
  return false;
}

function buildFinding(
  ruleId: string,
  rulesVersion: ScannerRulesVersion,
  path: string,
  line: number,
  matchValue: string,
  message: string,
): SecretScanFinding {
  const hash = bytesToHex(sha256(TEXT_ENCODER.encode(matchValue)));
  return {
    ruleId,
    rulesVersion,
    severity: 'error',
    path: normalizeScanPath(path),
    line,
    fingerprint: hash.slice(0, 4),
    sha256: hash,
    message,
  };
}

export interface ScanLineOptions {
  readonly path: string;
  readonly lineNumber: number;
  readonly lineText: string;
  readonly allowlist?: SecretScanAllowlist;
  readonly rulesVersion?: ScannerRulesVersion;
  readonly nowMs?: number;
}

export function scanLine(options: ScanLineOptions): {
  readonly findings: readonly SecretScanFinding[];
  readonly allowlisted: number;
} {
  const rulesVersion = options.rulesVersion ?? SCANNER_RULES_VERSION;
  const nowMs = options.nowMs ?? Date.now();
  const findings: SecretScanFinding[] = [];
  let allowlisted = 0;

  for (const rule of LINE_RULES) {
    if (rulesVersion === 'v0' && rule.sinceVersion === 'v1') continue;
    if (rule.skipAllowlistFiles && isAllowlistMetadataPath(options.path)) continue;

    const match = rule.regex.exec(options.lineText);
    if (!match) continue;

    const captured =
      rule.captureGroup !== undefined
        ? match[rule.captureGroup] ?? match[0]
        : match[1] ?? match[2] ?? match[0];

    if (isPlaceholderMatch(captured)) continue;
    if (rule.minEntropy !== undefined && shannonEntropy(captured) < rule.minEntropy) continue;
    if (rule.id === 'SEC-HEX-64') {
      if (normalizeScanPath(options.path).endsWith('SHA256SUMS.txt')) continue;
      // Skip explicit digest/commit SHA metadata (e.g. sha256/commit/digest labels), while blocking unlabeled or key/secret-labeled 64-hex literals.
      const idx = options.lineText.indexOf(captured);
      const prefix = options.lineText.slice(Math.max(0, idx - 48), idx);
      if (HEX64_DIGEST_LABEL_RE.test(prefix) && !HEX64_SECRET_KEYWORD_RE.test(prefix)) continue;
      // Ignore pure repeated single character (e.g., 64 zeroes used in genesis hashes).
      if (/^(.)\1{63}$/.test(captured)) continue;
    }

    const hashHex = bytesToHex(sha256(TEXT_ENCODER.encode(captured)));
    if (!rule.neverAllowlist && isAllowlisted(options.allowlist, options.path, hashHex, rule.id, nowMs)) {
      allowlisted += 1;
      continue;
    }

    findings.push(buildFinding(rule.id, rulesVersion, options.path, options.lineNumber, captured, rule.message));
  }

  return { findings, allowlisted };
}

export interface ScanFileInput {
  readonly path: string;
  readonly content: string;
}

export interface ScanFilesOptions {
  readonly files: readonly ScanFileInput[];
  readonly allowlist?: SecretScanAllowlist;
  readonly rulesVersion?: ScannerRulesVersion;
  readonly nowMs?: number;
}

export function scanFiles(options: ScanFilesOptions): SecretScanResult {
  const rulesVersion = options.rulesVersion ?? SCANNER_RULES_VERSION;
  const nowMs = options.nowMs ?? Date.now();
  const findings: SecretScanFinding[] = [];
  let scannedLines = 0;
  let allowlistedCount = 0;

  for (const file of options.files) {
    const normPath = normalizeScanPath(file.path);
    if (isForbiddenSecretFilename(normPath)) {
      const hashHex = bytesToHex(sha256(TEXT_ENCODER.encode(normPath)));
      if (isAllowlisted(options.allowlist, normPath, hashHex, 'SEC-FORBIDDEN-FILE', nowMs)) {
        allowlistedCount += 1;
      } else {
        findings.push(
          buildFinding(
            'SEC-FORBIDDEN-FILE',
            rulesVersion,
            normPath,
            1,
            normPath,
            'Forbidden secret file (.env, *.pem, *.key, or SSH private key) must not be committed.',
          ),
        );
      }
    }

    const lines = file.content.split(/\r?\n/);
    for (let i = 0; i < lines.length; i += 1) {
      scannedLines += 1;
      const lineResult = scanLine({
        path: normPath,
        lineNumber: i + 1,
        lineText: lines[i]!,
        allowlist: options.allowlist,
        rulesVersion,
        nowMs,
      });
      findings.push(...lineResult.findings);
      allowlistedCount += lineResult.allowlisted;
    }
  }

  return {
    ok: findings.length === 0,
    exitCode: findings.length === 0 ? 0 : 1,
    rulesVersion,
    scannedFiles: options.files.length,
    scannedLines,
    allowlistedCount,
    findings,
  };
}

export function scanUnifiedDiff(options: {
  readonly diffText: string;
  readonly allowlist?: SecretScanAllowlist;
  readonly rulesVersion?: ScannerRulesVersion;
  readonly nowMs?: number;
}): SecretScanResult {
  const rulesVersion = options.rulesVersion ?? SCANNER_RULES_VERSION;
  const nowMs = options.nowMs ?? Date.now();
  const findings: SecretScanFinding[] = [];
  const seenFiles = new Set<string>();
  let scannedLines = 0;
  let allowlistedCount = 0;

  let currentFile = 'unknown';
  let newLineNum = 0;

  for (const rawLine of options.diffText.split(/\r?\n/)) {
    if (rawLine.startsWith('diff --git ')) {
      const m = /^diff --git a\/.+ b\/(.+)$/.exec(rawLine);
      if (m?.[1]) {
        currentFile = normalizeScanPath(m[1]);
        seenFiles.add(currentFile);
      }
      continue;
    }
    if (rawLine.startsWith('+++ ')) {
      const pathPart = rawLine.slice(4).trim();
      if (pathPart !== '/dev/null') {
        currentFile = normalizeScanPath(pathPart.replace(/^b\//, ''));
        seenFiles.add(currentFile);
        if (isForbiddenSecretFilename(currentFile)) {
          const hashHex = bytesToHex(sha256(TEXT_ENCODER.encode(currentFile)));
          if (isAllowlisted(options.allowlist, currentFile, hashHex, 'SEC-FORBIDDEN-FILE', nowMs)) {
            allowlistedCount += 1;
          } else {
            findings.push(
              buildFinding(
                'SEC-FORBIDDEN-FILE',
                rulesVersion,
                currentFile,
                1,
                currentFile,
                'Forbidden secret file (.env, *.pem, *.key, or SSH private key) added in diff.',
              ),
            );
          }
        }
      }
      continue;
    }
    if (rawLine.startsWith('--- ')) {
      continue;
    }
    if (rawLine.startsWith('@@ ')) {
      const hunk = /\+(\d+)/.exec(rawLine);
      newLineNum = hunk ? Number.parseInt(hunk[1]!, 10) - 1 : 0;
      continue;
    }
    if (rawLine.startsWith('+')) {
      newLineNum += 1;
      scannedLines += 1;
      const lineText = rawLine.slice(1);
      const res = scanLine({
        path: currentFile,
        lineNumber: Math.max(1, newLineNum),
        lineText,
        allowlist: options.allowlist,
        rulesVersion,
        nowMs,
      });
      findings.push(...res.findings);
      allowlistedCount += res.allowlisted;
      continue;
    }
    if (rawLine.startsWith(' ')) {
      newLineNum += 1;
    }
  }

  return {
    ok: findings.length === 0,
    exitCode: findings.length === 0 ? 0 : 1,
    rulesVersion,
    scannedFiles: seenFiles.size,
    scannedLines,
    allowlistedCount,
    findings,
  };
}

/** Formats scan findings without ever printing raw matched secret content. */
export function formatScanReport(result: SecretScanResult): string {
  if (result.ok) {
    return `secret-scan (${result.rulesVersion}): ok (${result.scannedFiles} files, ${result.scannedLines} lines, ${result.allowlistedCount} allowlisted)`;
  }
  const lines = [
    `secret-scan (${result.rulesVersion}): FAILED (${result.findings.length} finding(s))`,
    ...result.findings.map(
      (f) => `  [${f.ruleId}] ${f.path}:${f.line} fingerprint=${f.fingerprint} sha256=${f.sha256} — ${f.message}`,
    ),
  ];
  return lines.join('\n');
}
