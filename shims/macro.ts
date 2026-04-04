/**
 * Shim for MACRO.VERSION and other build-time macros.
 * In the original, Bun inlines these at build time.
 * We read from package.json at runtime instead.
 */
import { readFileSync } from 'fs';
import { join, dirname } from 'path';
import { fileURLToPath } from 'url';

function getVersion(): string {
  try {
    // Try multiple paths to find package.json
    const paths = [
      join(process.cwd(), 'package.json'),
      join(dirname(fileURLToPath(import.meta.url)), '..', 'package.json'),
      join(dirname(fileURLToPath(import.meta.url)), '..', '..', 'package.json'),
    ];
    for (const p of paths) {
      try {
        const pkg = JSON.parse(readFileSync(p, 'utf-8'));
        if (pkg.version) return pkg.version;
      } catch { /* try next */ }
    }
  } catch { /* fallback */ }
  return '1.0.0';
}

export const MACRO = {
  VERSION: getVersion(),
  GIT_HASH: process.env.AUTARCH_GIT_HASH || 'dev',
  BUILD_DATE: process.env.AUTARCH_BUILD_DATE || new Date().toISOString(),
} as const;

// Make MACRO available globally for files that reference it without import
(globalThis as any).MACRO = MACRO;
