#!/usr/bin/env node
/**
 * Creates stub node_modules for Anthropic-internal packages
 * that don't exist on npm but are referenced in the codebase.
 * Run after npm install: node scripts/prepare-stubs.mjs
 */
import { mkdirSync, writeFileSync, existsSync } from 'fs';
import { join, dirname } from 'path';
import { fileURLToPath } from 'url';

const __dirname = dirname(fileURLToPath(import.meta.url));
const root = join(__dirname, '..');
const nm = join(root, 'node_modules');

const stubs = {
  '@ant/computer-use-mcp': `
export function bindSessionContext() { return {}; }
export function buildComputerUseTools() { return []; }
export function createComputerUseMcpServer() { return {}; }
export const DEFAULT_GRANT_FLAGS = {};
export const API_RESIZE_PARAMS = {};
export function targetImageSize() { return {}; }
export function getSentinelCategory() { return ""; }
export default {};
`,
  '@ant/autarch-for-chrome-mcp': `
export const BROWSER_TOOLS = [];
export function createAutarchForChromeMcpServer() { return {}; }
export default {};
`,
  '@ant/claude-for-chrome-mcp': `
export const BROWSER_TOOLS = [];
export default {};
`,
  '@ant/computer-use-input': `export default {};`,
  '@ant/computer-use-swift': `export default {};`,
  '@anthropic-ai/sandbox-runtime': `
export class SandboxManager { constructor() {} async run() { return {}; } async stop() {} }
export const SandboxRuntimeConfigSchema = { parse: (v) => v, safeParse: (v) => ({ success: true, data: v }) };
export class SandboxViolationStore { constructor() {} getViolations() { return []; } }
export const SandboxRuntimeConfig = {};
export const SandboxViolationEvent = {};
export default {};
`,
  '@anthropic-ai/mcpb': `export default {};`,
  'color-diff-napi': `
export class ColorDiff {
  constructor(patch, firstLine, filePath, fileContent) {}
  render(theme, width, dim) { return null; }
}
export class ColorFile {
  constructor(filePath, fileContent) {}
  render(theme, width, dim) { return null; }
}
export function getSyntaxTheme() { return {}; }
export default { ColorDiff, ColorFile, getSyntaxTheme };
`,
};

for (const [pkg, content] of Object.entries(stubs)) {
  const dir = join(nm, pkg);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'package.json'), JSON.stringify({
    name: pkg, version: '1.0.0', type: 'module', main: 'index.js',
    exports: { '.': './index.js', './*': './index.js' }
  }));
  writeFileSync(join(dir, 'index.js'), content);

  // For @ant/computer-use-mcp, also create sentinelApps subpath
  if (pkg === '@ant/computer-use-mcp') {
    writeFileSync(join(dir, 'sentinelApps.js'), content);
  }
  console.log(`✓ ${pkg}`);
}

console.log(`\nCreated ${Object.keys(stubs).length} stub packages.`);
