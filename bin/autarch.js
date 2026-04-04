#!/usr/bin/env node

// Autarch CLI - AI Code Assistant
// Launches the simple interactive CLI

import { existsSync } from 'fs';
import { join, dirname } from 'path';
import { fileURLToPath } from 'url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);

const simpleCli = join(__dirname, '..', 'src', 'simple-cli.js');

if (!existsSync(simpleCli)) {
  console.error('❌ Simple CLI not found');
  process.exit(1);
}

// Import and run the simple CLI
import(simpleCli).catch((err) => {
  console.error('❌ Failed to start Autarch:', err.message);
  process.exit(1);
});
