#!/usr/bin/env node

// Autarch CLI - AI Code Assistant
// Launches the real CLI built by esbuild

const { existsSync } = require('fs');
const { join } = require('path');

const cliPath = join(__dirname, '..', 'dist', 'cli.mjs');

if (!existsSync(cliPath)) {
  console.error('❌ Autarch CLI not built yet. Run: npm run build');
  process.exit(1);
}

// Dynamic import for ESM module from CJS
import(cliPath).catch((err) => {
  console.error('❌ Failed to start Autarch:', err.message);
  process.exit(1);
});
