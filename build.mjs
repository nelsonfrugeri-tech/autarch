#!/usr/bin/env node
/**
 * Autarch Build Script
 *
 * Uses esbuild to bundle the TypeScript source into a single executable JS file.
 * Replaces Bun's build system from the original claude-code.
 *
 * Key transformations:
 * - `bun:bundle` → shims/bun-bundle.ts (feature() always returns false)
 * - `MACRO.VERSION` → runtime version from package.json via shims/macro.ts
 * - JSX/TSX → React.createElement
 * - All imports bundled into single dist/cli.mjs
 */
import { build } from 'esbuild';
import { readFileSync } from 'fs';
import { dirname, join } from 'path';
import { fileURLToPath } from 'url';

const __dirname = dirname(fileURLToPath(import.meta.url));
const pkg = JSON.parse(readFileSync(join(__dirname, 'package.json'), 'utf-8'));

console.log(`🔨 Building Autarch v${pkg.version}...`);
const startTime = Date.now();

try {
  await build({
    entryPoints: ['entrypoints/cli.tsx'],
    bundle: true,
    outfile: 'dist/cli.mjs',
    format: 'esm',
    platform: 'node',
    target: 'node18',
    jsx: 'automatic',

    // Replace bun:bundle imports with our shim
    alias: {
      'bun:bundle': './shims/bun-bundle.ts',
    },

    // Define build-time constants
    define: {
      'MACRO.VERSION': JSON.stringify(pkg.version),
      'MACRO.GIT_HASH': JSON.stringify(process.env.GIT_HASH || 'dev'),
      'MACRO.BUILD_DATE': JSON.stringify(new Date().toISOString()),
    },

    // External modules - don't bundle native/heavy deps
    external: [
      // Node.js built-ins
      'fs', 'path', 'os', 'child_process', 'crypto', 'util', 'events',
      'stream', 'net', 'tls', 'http', 'https', 'url', 'querystring',
      'readline', 'tty', 'assert', 'buffer', 'string_decoder',
      'worker_threads', 'perf_hooks', 'async_hooks', 'v8', 'inspector',
      'dns', 'dgram', 'cluster', 'zlib', 'module',
      // Node.js built-ins with node: prefix
      'node:*',
      // Heavy native dependencies - keep external
      '@anthropic-ai/sdk',
      '@opentelemetry/*',
      'better-sqlite3',
      'esbuild',
      'fsevents',
    ],

    // Source maps for debugging
    sourcemap: true,

    // Minify for production (but keep readable for now)
    minify: false,

    // Handle .js imports resolving to .ts files
    resolveExtensions: ['.tsx', '.ts', '.jsx', '.js', '.mjs'],

    // Log level
    logLevel: 'warning',

    // Banner with shebang for direct execution
    banner: {
      js: '#!/usr/bin/env node\n// Autarch - AI Code Assistant\n// Built by Bike Shop Team\n',
    },
  });

  const elapsed = Date.now() - startTime;
  console.log(`✅ Build complete in ${elapsed}ms → dist/cli.mjs`);
} catch (error) {
  console.error('❌ Build failed:', error.message);

  // On build failure, provide diagnostic info
  if (error.errors) {
    console.error('\nBuild errors:');
    for (const e of error.errors.slice(0, 20)) {
      console.error(`  ${e.location?.file || '?'}:${e.location?.line || '?'} → ${e.text}`);
    }
    if (error.errors.length > 20) {
      console.error(`  ... and ${error.errors.length - 20} more errors`);
    }
  }

  process.exit(1);
}
