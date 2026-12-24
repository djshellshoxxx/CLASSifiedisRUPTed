// Schema major window (CTR-SCH-001 SCH-3): the current major, plus the previous one for 180 days after the current one
// was released. It only decides acceptance; upgrading an accepted previous major is a migration (SCH-4).
import { appError, type AppError } from '../errors/app-error.ts';
import { err, ok, type Result } from '../errors/result.ts';
import { isTimestamp } from './schemas.ts';

export const PREVIOUS_MAJOR_WINDOW_MS = 180 * 86_400_000;

const TYPE_RE = /^(classrup\.[a-z][a-z0-9_]*(?:\.[a-z][a-z0-9_]*)+)\/v([1-9][0-9]{0,3})$/;

export interface ResolvedSchema<S> {
  readonly schema: S;
  readonly major: number;
  /** False for a previous major still inside its window. */
  readonly current: boolean;
}

export interface SchemaRegistry<S> {
  /** Registers `classrup.<slug>.<entity>/v<major>`. Majors of a name are consecutive; misuse throws. */
  register(type: string, schema: S, releasedAt: string): void;
  /** UNSUPPORTED_SCHEMA_VERSION for anything but the current or a still-accepted previous major. */
  resolve(type: string, now: number): Result<ResolvedSchema<S>, AppError>;
}

interface Version<S> {
  readonly schema: S;
  readonly releasedAt: number;
}

export function createSchemaRegistry<S>(): SchemaRegistry<S> {
  const names = new Map<string, Map<number, Version<S>>>();
  return {
    register(type, schema, releasedAt) {
      const m = TYPE_RE.exec(type);
      if (!m || !isTimestamp(releasedAt)) throw new TypeError(`schema registry: invalid type or release date for ${type}`);
      const [, name, digits] = m as unknown as [string, string, string];
      const major = Number(digits);
      const versions = names.get(name) ?? new Map<number, Version<S>>();
      const latest = Math.max(0, ...versions.keys());
      const at = Date.parse(releasedAt);
      if (latest > 0 && (major !== latest + 1 || at < versions.get(latest)!.releasedAt)) {
        throw new TypeError(`schema registry: ${type} must follow v${latest} in number and release date`);
      }
      names.set(name, versions.set(major, { schema, releasedAt: at }));
    },
    resolve(type, now) {
      const m = TYPE_RE.exec(type);
      const versions = m ? names.get(m[1]!) : undefined;
      if (m && versions) {
        const major = Number(m[2]);
        const current = Math.max(0, ...[...versions].filter(([, v]) => v.releasedAt <= now).map(([n]) => n));
        const found = versions.get(major);
        if (found && (major === current || (major === current - 1 && now < versions.get(current)!.releasedAt + PREVIOUS_MAJOR_WINDOW_MS))) {
          return ok({ schema: found.schema, major, current: major === current });
        }
      }
      return err(appError('UNSUPPORTED_SCHEMA_VERSION', { params: { target: type } }));
    },
  };
}
