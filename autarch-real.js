#!/usr/bin/env node

/**
 * Autarch CLI - Real Entry Point
 * Connects to the actual main.tsx runtime (not the fake script)
 */

const { execSync, spawn } = require('child_process');
const { existsSync } = require('fs');
const { join, dirname } = require('path');

// Helper to find global commands
function which(command) {
  try {
    return execSync(`which ${command}`, { encoding: 'utf8' }).trim();
  } catch {
    return null;
  }
}

// Get the project root (parent of bin directory)
const projectRoot = dirname(__dirname);
const mainTsx = join(projectRoot, 'main.tsx');
const compiledMain = join(projectRoot, 'dist', 'main.js');

console.log('🚀 Autarch - AI Code Assistant');
console.log('Built by Anthropic Team\n');

// Check if main.tsx exists
if (!existsSync(mainTsx)) {
  console.error('❌ Error: main.tsx not found at', mainTsx);
  process.exit(1);
}

// Strategy 1: Try compiled JavaScript first (fastest)
if (existsSync(compiledMain)) {
  console.log('📦 Loading compiled runtime...');
  try {
    require(compiledMain);
  } catch (error) {
    console.log('⚠️  Compiled runtime failed, falling back to TypeScript...');
    runTypeScriptDirectly();
  }
} else {
  console.log('🔧 No compiled build found, running TypeScript directly...');
  runTypeScriptDirectly();
}

function runTypeScriptDirectly() {
  // Strategy 2: Use tsx to run TypeScript directly
  // This handles the JSX/TSX compilation on-the-fly
  const tsxPath = join(projectRoot, 'node_modules', '.bin', 'tsx');

  // Check local tsx first, then global tsx
  const hasTsx = existsSync(tsxPath) || which('tsx');

  if (hasTsx) {
    const tsxCommand = existsSync(tsxPath) ? tsxPath : 'tsx';
    console.log('📝 Running with tsx...');
    const child = spawn(tsxCommand, [mainTsx, ...process.argv.slice(2)], {
      stdio: 'inherit',
      cwd: projectRoot,
    });

    child.on('exit', (code) => {
      process.exit(code || 0);
    });

    child.on('error', (error) => {
      console.error('❌ tsx execution failed:', error.message);
      tryTsNode();
    });
  } else {
    tryTsNode();
  }
}

function tryTsNode() {
  // Strategy 3: Use ts-node as fallback
  const tsNodePath = join(projectRoot, 'node_modules', '.bin', 'ts-node');

  if (existsSync(tsNodePath)) {
    console.log('🔧 Running with ts-node...');
    const child = spawn('ts-node', ['--esm', mainTsx, ...process.argv.slice(2)], {
      stdio: 'inherit',
      cwd: projectRoot,
    });

    child.on('exit', (code) => {
      process.exit(code || 0);
    });

    child.on('error', (error) => {
      console.error('❌ ts-node execution failed:', error.message);
      showInstructions();
    });
  } else {
    showInstructions();
  }
}

function showInstructions() {
  console.error(`
❌ Cannot run Autarch - Missing TypeScript runtime

SOLUTIONS:
1. Install tsx: npm install -g tsx
   Then run: tsx main.tsx

2. Install ts-node: npm install -g ts-node
   Then run: ts-node --esm main.tsx

3. Fix build and compile: npm run build
   This will create dist/main.js for faster startup

CURRENT STATUS:
- main.tsx found: ✅ ${mainTsx}
- Compiled main.js: ${existsSync(compiledMain) ? '✅' : '❌'} ${compiledMain}
- tsx available: ${existsSync(join(projectRoot, 'node_modules', '.bin', 'tsx')) ? '✅' : '❌'}
- ts-node available: ${existsSync(join(projectRoot, 'node_modules', '.bin', 'ts-node')) ? '✅' : '❌'}

This is Issue #18 (Core Runtime) - waiting for Issue #17 (Dependencies) to complete.
`);
  process.exit(1);
}