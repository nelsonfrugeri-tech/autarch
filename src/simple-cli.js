#!/usr/bin/env node

/**
 * Autarch - Simple Interactive CLI
 * A claude-code equivalent with interactive chat capabilities
 */

import readline from 'readline';
import chalk from 'chalk';
import Anthropic from '@anthropic-ai/sdk';
import { execSync, spawn } from 'child_process';
import { readFileSync, writeFileSync, existsSync, readdirSync, statSync } from 'fs';
import { join, resolve, dirname, relative } from 'path';
import { fileURLToPath } from 'url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);

// Configuration
const ANTHROPIC_MODEL = 'claude-3-5-sonnet-20241022';
const CONFIG_FILE = join(process.env.HOME, '.config', 'autarch', 'config.json');

class AutarchCLI {
  constructor() {
    this.anthropic = null;
    this.rl = null;
    this.conversationHistory = [];
    this.workingDir = process.cwd();
  }

  async initialize() {
    console.log(chalk.blue.bold('🤖 Autarch - AI Code Assistant'));
    console.log(chalk.gray('Initializing...'));

    // Check for API key
    const apiKey = process.env.ANTHROPIC_API_KEY || this.loadApiKey();

    if (!apiKey) {
      console.log(chalk.yellow('\n⚠️  No ANTHROPIC_API_KEY found.'));
      console.log(chalk.gray('Please set your API key:'));
      console.log(chalk.green('export ANTHROPIC_API_KEY="your-key-here"'));
      console.log(chalk.gray('Or configure it interactively...'));

      const apiKeyFromInput = await this.promptForApiKey();
      if (apiKeyFromInput) {
        this.saveApiKey(apiKeyFromInput);
        this.anthropic = new Anthropic({ apiKey: apiKeyFromInput });
      } else {
        console.log(chalk.red('❌ Cannot continue without API key'));
        process.exit(1);
      }
    } else {
      this.anthropic = new Anthropic({ apiKey });
    }

    // Setup readline interface
    this.rl = readline.createInterface({
      input: process.stdin,
      output: process.stdout,
      prompt: chalk.blue('autarch> ')
    });

    console.log(chalk.green('✅ Ready to assist!'));
    console.log(chalk.gray(`Working directory: ${this.workingDir}`));
    console.log(chalk.gray('Type your questions or commands. Use Ctrl+C to exit.\n'));
  }

  async promptForApiKey() {
    return new Promise((resolve) => {
      const rl = readline.createInterface({
        input: process.stdin,
        output: process.stdout
      });

      rl.question('Enter your Anthropic API key: ', (apiKey) => {
        rl.close();
        const trimmedKey = apiKey.trim();
        if (!trimmedKey) {
          console.log(chalk.yellow('No API key provided.'));
          resolve(null);
        } else if (!trimmedKey.startsWith('sk-ant-')) {
          console.log(chalk.yellow('⚠️  API key should start with "sk-ant-"'));
          resolve(trimmedKey); // Still accept it, might be valid
        } else {
          resolve(trimmedKey);
        }
      });
    });
  }

  loadApiKey() {
    try {
      if (existsSync(CONFIG_FILE)) {
        const config = JSON.parse(readFileSync(CONFIG_FILE, 'utf8'));
        return config.anthropic_api_key;
      }
    } catch (error) {
      // Config file doesn't exist or is invalid
    }
    return null;
  }

  saveApiKey(apiKey) {
    try {
      const configDir = dirname(CONFIG_FILE);
      execSync(`mkdir -p "${configDir}"`, { stdio: 'ignore' });

      const config = existsSync(CONFIG_FILE)
        ? JSON.parse(readFileSync(CONFIG_FILE, 'utf8'))
        : {};

      config.anthropic_api_key = apiKey;
      writeFileSync(CONFIG_FILE, JSON.stringify(config, null, 2));
      console.log(chalk.green('✅ API key saved to config'));
    } catch (error) {
      console.log(chalk.yellow('⚠️  Could not save API key to config'));
    }
  }

  async sendMessage(userInput) {
    try {
      // Add user message to history
      this.conversationHistory.push({ role: 'user', content: userInput });

      console.log(chalk.gray('🤔 Thinking...'));

      // Prepare messages for Anthropic API
      const messages = this.conversationHistory.slice(); // Copy history

      // Build system prompt with available tools
      const systemPrompt = this.buildSystemPrompt();

      // Call Anthropic API
      const response = await this.anthropic.messages.create({
        model: ANTHROPIC_MODEL,
        max_tokens: 4000,
        temperature: 0,
        system: systemPrompt,
        messages: messages,
        tools: this.getTools()
      });

      // Process the response
      await this.processResponse(response);

    } catch (error) {
      console.log(chalk.red(`❌ Error: ${error.message}`));
      if (error.status === 401) {
        console.log(chalk.yellow('Please check your ANTHROPIC_API_KEY'));
      }
    }
  }

  buildSystemPrompt() {
    return `You are Autarch, an AI code assistant similar to Claude Code. You can help users with:

- Reading and analyzing code files
- Writing and editing files
- Running bash commands
- Searching through codebases
- General programming assistance

Working directory: ${this.workingDir}

When using tools, be helpful and thorough in your responses. Always explain what you're doing and why.`;
  }

  getTools() {
    return [
      {
        "name": "bash",
        "description": "Execute bash commands in the working directory",
        "input_schema": {
          "type": "object",
          "properties": {
            "command": {
              "type": "string",
              "description": "The bash command to execute"
            }
          },
          "required": ["command"]
        }
      },
      {
        "name": "read_file",
        "description": "Read the contents of a file",
        "input_schema": {
          "type": "object",
          "properties": {
            "path": {
              "type": "string",
              "description": "The path to the file to read"
            }
          },
          "required": ["path"]
        }
      },
      {
        "name": "write_file",
        "description": "Write content to a file",
        "input_schema": {
          "type": "object",
          "properties": {
            "path": {
              "type": "string",
              "description": "The path to the file to write"
            },
            "content": {
              "type": "string",
              "description": "The content to write to the file"
            }
          },
          "required": ["path", "content"]
        }
      },
      {
        "name": "edit_file",
        "description": "Edit a file by replacing specific text",
        "input_schema": {
          "type": "object",
          "properties": {
            "path": {
              "type": "string",
              "description": "The path to the file to edit"
            },
            "old_text": {
              "type": "string",
              "description": "The text to replace"
            },
            "new_text": {
              "type": "string",
              "description": "The replacement text"
            }
          },
          "required": ["path", "old_text", "new_text"]
        }
      },
      {
        "name": "list_files",
        "description": "List files in a directory or find files matching a pattern",
        "input_schema": {
          "type": "object",
          "properties": {
            "path": {
              "type": "string",
              "description": "The directory path to list (default: current directory)"
            },
            "pattern": {
              "type": "string",
              "description": "Optional pattern to filter files (e.g., '*.js', '*.py')"
            },
            "recursive": {
              "type": "boolean",
              "description": "Whether to search recursively (default: false)"
            }
          }
        }
      }
    ];
  }

  async processResponse(response) {
    let assistantResponse = '';

    for (const block of response.content) {
      if (block.type === 'text') {
        assistantResponse += block.text;
        console.log(block.text);
      } else if (block.type === 'tool_use') {
        console.log(chalk.cyan(`\n🔧 Using tool: ${block.name}`));

        const result = await this.executeTool(block.name, block.input);

        // For continuing the conversation with tool results
        this.conversationHistory.push({
          role: 'assistant',
          content: [block]
        });
        this.conversationHistory.push({
          role: 'user',
          content: [{
            type: 'tool_result',
            tool_use_id: block.id,
            content: result
          }]
        });

        // Get follow-up response after tool execution
        const followUp = await this.anthropic.messages.create({
          model: ANTHROPIC_MODEL,
          max_tokens: 4000,
          temperature: 0,
          system: this.buildSystemPrompt(),
          messages: this.conversationHistory,
          tools: this.getTools()
        });

        await this.processResponse(followUp);
        return; // Exit after processing tool use
      }
    }

    // Add assistant response to history
    if (assistantResponse) {
      this.conversationHistory.push({
        role: 'assistant',
        content: assistantResponse
      });
    }
  }

  async executeTool(toolName, input) {
    try {
      switch (toolName) {
        case 'bash':
          return this.executeBash(input.command);
        case 'read_file':
          return this.readFile(input.path);
        case 'write_file':
          return this.writeFile(input.path, input.content);
        case 'edit_file':
          return this.editFile(input.path, input.old_text, input.new_text);
        case 'list_files':
          return this.listFiles(input.path, input.pattern, input.recursive);
        default:
          return `Unknown tool: ${toolName}`;
      }
    } catch (error) {
      return `Error executing ${toolName}: ${error.message}`;
    }
  }

  executeBash(command) {
    try {
      console.log(chalk.gray(`$ ${command}`));
      const output = execSync(command, {
        cwd: this.workingDir,
        encoding: 'utf8',
        maxBuffer: 1024 * 1024 // 1MB buffer
      });
      console.log(output);
      return output;
    } catch (error) {
      const errorMsg = `Command failed with exit code ${error.status}:\n${error.stderr || error.stdout || error.message}`;
      console.log(chalk.red(errorMsg));
      return errorMsg;
    }
  }

  readFile(path) {
    try {
      const fullPath = resolve(this.workingDir, path);
      const content = readFileSync(fullPath, 'utf8');
      console.log(chalk.gray(`📄 Read file: ${path}`));
      return content;
    } catch (error) {
      const errorMsg = `Failed to read file ${path}: ${error.message}`;
      console.log(chalk.red(errorMsg));
      return errorMsg;
    }
  }

  writeFile(path, content) {
    try {
      const fullPath = resolve(this.workingDir, path);
      writeFileSync(fullPath, content, 'utf8');
      const msg = `✅ Successfully wrote file: ${path}`;
      console.log(chalk.green(msg));
      return msg;
    } catch (error) {
      const errorMsg = `Failed to write file ${path}: ${error.message}`;
      console.log(chalk.red(errorMsg));
      return errorMsg;
    }
  }

  editFile(path, oldText, newText) {
    try {
      const fullPath = resolve(this.workingDir, path);
      let content = readFileSync(fullPath, 'utf8');

      if (!content.includes(oldText)) {
        const errorMsg = `Text to replace not found in file: ${path}`;
        console.log(chalk.red(errorMsg));
        return errorMsg;
      }

      content = content.replace(oldText, newText);
      writeFileSync(fullPath, content, 'utf8');

      const msg = `✅ Successfully edited file: ${path}`;
      console.log(chalk.green(msg));
      return msg;
    } catch (error) {
      const errorMsg = `Failed to edit file ${path}: ${error.message}`;
      console.log(chalk.red(errorMsg));
      return errorMsg;
    }
  }

  listFiles(path = '.', pattern = null, recursive = false) {
    try {
      const fullPath = resolve(this.workingDir, path);

      if (!existsSync(fullPath)) {
        const errorMsg = `Directory not found: ${path}`;
        console.log(chalk.red(errorMsg));
        return errorMsg;
      }

      const files = [];
      this.collectFiles(fullPath, files, pattern, recursive, fullPath);

      if (files.length === 0) {
        const msg = `No files found${pattern ? ` matching pattern: ${pattern}` : ''}`;
        console.log(chalk.yellow(msg));
        return msg;
      }

      const result = files.join('\n');
      console.log(chalk.gray(`📁 Found ${files.length} files:`));
      console.log(result);
      return result;
    } catch (error) {
      const errorMsg = `Failed to list files: ${error.message}`;
      console.log(chalk.red(errorMsg));
      return errorMsg;
    }
  }

  collectFiles(dirPath, files, pattern, recursive, basePath) {
    try {
      const items = readdirSync(dirPath);

      for (const item of items) {
        const itemPath = join(dirPath, item);
        const relativePath = relative(basePath, itemPath);
        const stat = statSync(itemPath);

        if (stat.isFile()) {
          if (!pattern || this.matchesPattern(item, pattern)) {
            files.push(relativePath);
          }
        } else if (stat.isDirectory() && recursive && !item.startsWith('.')) {
          this.collectFiles(itemPath, files, pattern, recursive, basePath);
        }
      }
    } catch (error) {
      // Skip directories that can't be read
    }
  }

  matchesPattern(filename, pattern) {
    // Simple pattern matching - convert glob-like patterns to regex
    const regexPattern = pattern
      .replace(/\./g, '\\.')
      .replace(/\*/g, '.*')
      .replace(/\?/g, '.');

    const regex = new RegExp(`^${regexPattern}$`, 'i');
    return regex.test(filename);
  }

  startInteractiveLoop() {
    this.rl.prompt();

    this.rl.on('line', async (input) => {
      const trimmed = input.trim();

      if (trimmed === '') {
        this.rl.prompt();
        return;
      }

      if (trimmed === 'exit' || trimmed === 'quit') {
        console.log(chalk.blue('👋 Goodbye!'));
        process.exit(0);
      }

      if (trimmed === 'clear') {
        console.clear();
        this.rl.prompt();
        return;
      }

      if (trimmed === 'reset') {
        this.conversationHistory = [];
        console.log(chalk.yellow('🔄 Conversation reset'));
        this.rl.prompt();
        return;
      }

      if (trimmed.startsWith('cd ')) {
        const newDir = trimmed.substring(3).trim();
        try {
          const fullPath = resolve(this.workingDir, newDir);
          process.chdir(fullPath);
          this.workingDir = fullPath;
          console.log(chalk.green(`📁 Changed directory to: ${this.workingDir}`));
        } catch (error) {
          console.log(chalk.red(`❌ Failed to change directory: ${error.message}`));
        }
        this.rl.prompt();
        return;
      }

      if (trimmed === 'pwd') {
        console.log(this.workingDir);
        this.rl.prompt();
        return;
      }

      if (trimmed === 'history') {
        console.log(chalk.cyan('📝 Conversation History:'));
        this.conversationHistory.forEach((msg, i) => {
          const role = msg.role === 'user' ? '👤 User' : '🤖 Assistant';
          console.log(`${i + 1}. ${role}: ${typeof msg.content === 'string' ? msg.content.substring(0, 100) : '[tool use]'}${msg.content.length > 100 ? '...' : ''}`);
        });
        this.rl.prompt();
        return;
      }

      await this.sendMessage(trimmed);
      console.log(); // Add blank line
      this.rl.prompt();
    });

    this.rl.on('SIGINT', () => {
      console.log(chalk.blue('\n👋 Goodbye!'));
      process.exit(0);
    });
  }
}

// Main execution
async function main() {
  const args = process.argv.slice(2);

  // Handle version command
  if (args.includes('--version') || args.includes('-v')) {
    console.log('autarch 1.0.0');
    return;
  }

  // Handle help command
  if (args.includes('--help') || args.includes('-h')) {
    console.log(`
${chalk.blue.bold('Autarch - AI Code Assistant')}

Usage: autarch [options]

Options:
  -v, --version     Show version number
  -h, --help        Show help

Interactive commands:
  exit, quit        Exit the application
  clear             Clear the screen
  reset             Reset conversation history
  cd <directory>    Change working directory
  pwd               Show current working directory
  history           Show conversation history

Available tools (used by AI):
  bash              Execute bash commands
  read_file         Read file contents
  write_file        Create or overwrite files
  edit_file         Edit files by replacing text
  list_files        List files with optional patterns

Environment variables:
  ANTHROPIC_API_KEY    Your Anthropic API key (required)

Examples:
  autarch                   Start interactive mode
  ANTHROPIC_API_KEY=sk-... autarch
`);
    return;
  }

  const cli = new AutarchCLI();
  await cli.initialize();
  cli.startInteractiveLoop();
}

// Handle unhandled errors
process.on('unhandledRejection', (reason, promise) => {
  console.error(chalk.red('Unhandled Rejection at:'), promise, chalk.red('reason:'), reason);
  process.exit(1);
});

process.on('uncaughtException', (error) => {
  console.error(chalk.red('Uncaught Exception:'), error);
  process.exit(1);
});

main().catch(error => {
  console.error(chalk.red('Failed to start Autarch:'), error);
  process.exit(1);
});