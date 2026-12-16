// Shared "is this subpath declared by package.json exports?" for the dependency gate (tools/deps) and the
// app-boundary ratchet (tools/contracts). One implementation, so the two gates cannot diverge.
//
// Semantics follow Node package exports resolution (PACKAGE_EXPORTS_RESOLVE), restricted to what a gate needs.
// UNVERIFIED against the current Node docs (docs lookup was unavailable); written from the resolver algorithm:
//  - a string/array/conditions-object "exports" declares the package root only;
//  - a subpath-map key is an exact match, or a pattern containing exactly one '*';
//  - '*' matches one or more characters (slashes included), never the empty string;
//  - an exact key wins; otherwise the pattern with the longest base before '*' wins (then the longer key);
//  - the winning key's target must not be null (null blocks the subpath, also overriding broader patterns).
// Deliberate repo policy beyond Node: a package with no "exports" declares no subpath at all.

/** Normalises package.json "exports" to a subpath map ('.'-prefixed keys). */
function subpathMap(exp) {
  if (exp === undefined || exp === null) return {};
  if (typeof exp === 'string' || Array.isArray(exp)) return { '.': exp };
  if (typeof exp !== 'object') return {};
  // Conditions sugar ({ import, default }) is the root export; any '.'-prefixed key makes it a subpath map.
  return Object.keys(exp).some((k) => k.startsWith('.')) ? exp : { '.': exp };
}

/** True when the export target resolves to at least one non-null file (null blocks; conditions/arrays need one live branch). */
function hasTarget(target) {
  if (target === null || target === undefined) return false;
  if (typeof target === 'string') return true;
  if (Array.isArray(target)) return target.some(hasTarget);
  if (typeof target === 'object') return Object.values(target).some(hasTarget);
  return false;
}

/** Node's PATTERN_KEY_COMPARE: negative when key a is more specific than key b. */
function patternKeyCompare(a, b) {
  const baseA = a.indexOf('*') + 1;
  const baseB = b.indexOf('*') + 1;
  if (baseA !== baseB) return baseB - baseA;
  return b.length - a.length;
}

/** The export-map key that serves './<sub>' ('.' when sub is empty), or undefined when none matches. */
function matchingKey(map, want) {
  const keys = Object.keys(map);
  if (!want.includes('*') && keys.includes(want)) return want;
  let best;
  for (const key of keys) {
    const star = key.indexOf('*');
    if (star === -1 || key.lastIndexOf('*') !== star) continue;
    const base = key.slice(0, star);
    const trailer = key.slice(star + 1);
    if (want.length >= key.length && want.startsWith(base) && want.endsWith(trailer) && (best === undefined || patternKeyCompare(best, key) > 0)) best = key;
  }
  return best;
}

/**
 * True when `@classrup/<pkg>/<sub>` is served by the package's "exports" field value `exp`.
 * `sub` has no leading './'; an empty `sub` asks about the package root ('.').
 */
export function isSubpathDeclared(exp, sub) {
  const map = subpathMap(exp);
  const key = matchingKey(map, sub === '' ? '.' : `./${sub}`);
  return key !== undefined && hasTarget(map[key]);
}
