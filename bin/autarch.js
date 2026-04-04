#!/usr/bin/env node

const packageInfo = require('../package.json');

// Simple color functions (no external deps)
const colors = {
  cyan: (text) => `\x1b[36m${text}\x1b[0m`,
  green: (text) => `\x1b[32m${text}\x1b[0m`,
  yellow: (text) => `\x1b[33m${text}\x1b[0m`,
  red: (text) => `\x1b[31m${text}\x1b[0m`,
  gray: (text) => `\x1b[90m${text}\x1b[0m`,
  bold: (text) => `\x1b[1m${text}\x1b[0m`
};

console.log(colors.cyan(colors.bold('🚀 Autarch - AI Code Assistant')));
console.log(colors.gray(`Version ${packageInfo.version} - Built by Bike Shop Team`));
console.log();

const command = process.argv[2];
const args = process.argv.slice(3);

if (!command || command === '--help' || command === '-h') {
  console.log(colors.bold('Usage:'));
  console.log('  autarch [command] [options]');
  console.log();
  console.log(colors.bold('Commands:'));
  console.log('  --version, -v    Show version information');
  console.log('  --help, -h       Show this help message');
  console.log('  status           Show Autarch status');
  console.log();
  console.log(colors.yellow('📝 Note: This is Phase 1 - Basic CLI structure'));
  console.log(colors.yellow('   Full LLM integration coming in Phase 2'));
  console.log();
  console.log(colors.bold('Features Ready:'));
  console.log(colors.green('  ✅ Core & Services migration'));
  console.log(colors.green('  ✅ Tools, Commands & CLI migration'));
  console.log(colors.green('  ✅ Utils, Infra & Config migration'));
  console.log();
  process.exit(0);
}

if (command === '--version' || command === '-v') {
  console.log(packageInfo.version);
  process.exit(0);
}

if (command === 'status') {
  console.log(colors.green(colors.bold('✅ Autarch Status: READY')));
  console.log();
  console.log('🏗️  Phase 1: Complete');
  console.log(colors.gray('  - Core & Services migration: ✅ MERGED'));
  console.log(colors.gray('  - Tools, Commands & CLI migration: ✅ MERGED'));
  console.log(colors.gray('  - Utils, Infra & Config migration: ✅ MERGED'));
  console.log();
  console.log('📦 Dependencies:');
  console.log(colors.gray('  - @anthropic-ai/sdk: ✅ Preserved for Phase 2'));
  console.log(colors.gray('  - Core packages: ✅ Installed'));
  console.log();
  console.log('🔄 Next Phase:');
  console.log(colors.yellow('  - LLM Provider Abstraction Layer'));
  console.log(colors.yellow('  - Multi-provider support (OpenAI, DeepSeek, Gemini)'));
  console.log();
  process.exit(0);
}

// Handle unknown commands
console.log(colors.red(`❌ Unknown command: ${command}`));
console.log(colors.gray('Run "autarch --help" for available commands'));
process.exit(1);