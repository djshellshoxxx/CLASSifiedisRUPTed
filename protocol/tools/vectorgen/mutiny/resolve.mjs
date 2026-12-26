// Node module-customization hook (registered by gen-cycle-vectors.mjs, not meant to be run alone).
//
// Maps the bare workspace specifier `@classrup/kernel` directly to its TypeScript entry point
// (`packages/kernel/src/index.ts`) so `packages/mutiny/src/cycle_matching/index.ts` resolves all
// kernel exports (`bytesToBase64url`, `canonicalJson`, `digestBytes`, `minorAmountPattern`, `z`)
// from source under Node >= 22.18 native type stripping. `zod` is supplied by `node_modules`
// (`corepack pnpm install --frozen-lockfile`).
import { fileURLToPath, pathToFileURL } from 'node:url';
import path from 'node:path';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../../..');
const kernelEntryUrl = pathToFileURL(path.join(repoRoot, 'packages/kernel/src/index.ts')).href;

export async function resolve(specifier, context, nextResolve) {
  if (specifier === '@classrup/kernel') return { url: kernelEntryUrl, shortCircuit: true };
  return nextResolve(specifier, context);
}
