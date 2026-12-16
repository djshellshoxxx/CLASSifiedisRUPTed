// Node module-customization hook (registered by gen-cycle-vectors.mjs, not meant to be run alone).
//
// The cycle engine imports a single symbol from `@classrup/kernel` (`canonicalJson`). That package is a
// pnpm workspace member, so resolving it normally needs `pnpm install`. This hook maps the bare specifier
// straight to the dependency-free source file that defines `canonicalJson`, which makes the generator
// zero-install: it needs only Node >= 22.18 (native TypeScript type stripping) and this checkout.
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../../..');
const canonicalUrl = new URL(`file://${path.join(repoRoot, 'packages/kernel/src/hash/canonical.ts')}`).href;

export async function resolve(specifier, context, nextResolve) {
  if (specifier === '@classrup/kernel') return { url: canonicalUrl, shortCircuit: true };
  return nextResolve(specifier, context);
}
