#!/usr/bin/env node
/**
 * Autarch Build Script
 *
 * Uses esbuild to bundle the TypeScript source into a single executable JS file.
 * Replaces Bun's build system from the original claude-code.
 */
import { build } from 'esbuild';
import { readFileSync } from 'fs';
import { dirname, join, resolve } from 'path';
import { fileURLToPath } from 'url';

const __dirname = dirname(fileURLToPath(import.meta.url));
const pkg = JSON.parse(readFileSync(join(__dirname, 'package.json'), 'utf-8'));

console.log(`🔨 Building Autarch v${pkg.version}...`);
const startTime = Date.now();

// Plugin to resolve 'src/...' imports to project root
const srcPathPlugin = {
  name: 'src-path-resolver',
  setup(build) {
    // Resolve 'src/foo/bar.js' → './foo/bar.js' (relative to project root)
    build.onResolve({ filter: /^src\// }, (args) => {
      const relativePath = args.path.replace(/^src\//, './');
      return build.resolve(relativePath, {
        resolveDir: __dirname,
        kind: args.kind,
      });
    });
  },
};

try {
  const result = await build({
    entryPoints: ['entrypoints/cli.tsx'],
    bundle: true,
    outfile: 'dist/cli.mjs',
    format: 'esm',
    platform: 'node',
    target: 'node18',
    jsx: 'automatic',

    plugins: [srcPathPlugin],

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

    // External modules - don't bundle these
    external: [
      // Node.js built-ins
      'node:*', 'fs', 'fs/*', 'path', 'os', 'child_process', 'crypto',
      'util', 'events', 'stream', 'stream/*', 'net', 'tls', 'http',
      'https', 'url', 'querystring', 'readline', 'tty', 'assert',
      'buffer', 'string_decoder', 'worker_threads', 'perf_hooks',
      'async_hooks', 'v8', 'inspector', 'dns', 'dgram', 'cluster',
      'zlib', 'module', 'constants', 'diagnostics_channel', 'process',

      // Heavy native/SDK dependencies
      '@anthropic-ai/sdk', '@anthropic-ai/*',
      // '@opentelemetry/*', // bundled inline for CJS/ESM compat
      '@modelcontextprotocol/*',
      '@grpc/*',
      '@protobufjs/*',
      // @ant/* bundled inline (stub modules)
      'better-sqlite3',
      'fsevents',

      // NPM dependencies (to be installed by npm install)
      'zod', 'zod/*',
      'semver',
      'execa',
      'chalk',
      'commander',
      '@commander-js/*',
      'react', 'react/*', 'react-dom', 'react-dom/*',
      'react-reconciler', 'react-reconciler/*',
      'ink', 'ink/*',
      'lodash-es', 'lodash-es/*',
      'figures',
      'https-proxy-agent',
      'socks-proxy-agent',
      'xml2js',
      'diff',
      'yoga-wasm-web',
      'ws',
      'strip-ansi',
      'ansi-escapes',
      'cli-cursor',
      'log-update',
      'wrap-ansi',
      'widest-line',
      'string-width',
      'slice-ansi',
      'patch-console',
      'stack-utils',
      'type-fest',
      'ci-info',
      'cli-truncate',
      'code-excerpt',
      'indent-string',
      'auto-bind',
      'yoga-layout', 'yoga-layout/*',
      // Additional npm deps found during build
      '@alcalzone/ansi-tokenize',
      '@aws-sdk/*',
      '@azure/*',
      // @bike-shop-ai/* bundled inline (stub modules)
      '@smithy/*',
      '@growthbook/growthbook',
      'ajv',
      'asciichart',
      'audio-capture-napi',
      'bidi-js',
      'chokidar',
      'cli-boxes',
      // color-diff-napi bundled inline
      'emoji-regex',
      'env-paths',
      'fflate',
      'fuse.js',
      'get-east-asian-width',
      'google-auth-library',
      'ignore',
      // jsonc-parser bundled inline (ESM resolution issues)
      'lru-cache',
      'marked',
      'modifiers-napi',
      'p-map',
      'picomatch',
      'proper-lockfile',
      'qrcode',
      'sharp',
      'shell-quote',
      'signal-exit',
      'supports-hyperlinks',
      'tree-kill',
      'turndown',
      'undici',
      'usehooks-ts',
      'vscode-jsonrpc', 'vscode-jsonrpc/*',
      'xss',
      'yaml',
      'axios', 'axios/*',
    ],

    // Source maps for debugging
    sourcemap: true,
    minify: false,

    // Handle .js imports resolving to .ts files
    resolveExtensions: ['.tsx', '.ts', '.jsx', '.js', '.mjs'],

    // Loaders for non-standard file types
    loader: {
      '.md': 'text',
      '.txt': 'text',
    },

    // Log level
    logLevel: 'warning',

    // Banner
    banner: {
      js: [
        '#!/usr/bin/env node',
        '// Autarch - AI Code Assistant',
        '// Built by Bike Shop Team',
        'import { createRequire as __autarch_createRequire } from "module";',
        'var require = __autarch_createRequire(import.meta.url);',
      ].join('\n'),
    },
  });

  const elapsed = Date.now() - startTime;

  if (result.warnings.length > 0) {
    console.log(`⚠️  ${result.warnings.length} warnings`);
  }

  console.log(`✅ Build complete in ${elapsed}ms → dist/cli.mjs`);
} catch (error) {
  console.error('❌ Build failed:', error.message);

  if (error.errors) {
    // Group errors by type
    const byFile = {};
    for (const e of error.errors) {
      const file = e.location?.file || 'unknown';
      byFile[file] = (byFile[file] || 0) + 1;
    }

    console.error(`\n${error.errors.length} total errors across ${Object.keys(byFile).length} files:`);
    const sorted = Object.entries(byFile).sort((a, b) => b[1] - a[1]);
    for (const [file, count] of sorted.slice(0, 15)) {
      console.error(`  ${file}: ${count} errors`);
    }

    // Show first 10 unique error messages
    const uniqueErrors = [...new Set(error.errors.map(e => e.text))];
    console.error(`\nTop error types (${uniqueErrors.length} unique):`);
    for (const text of uniqueErrors.slice(0, 10)) {
      console.error(`  → ${text}`);
    }
  }

  process.exit(1);
}
