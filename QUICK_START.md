# Autarch Quick Start Guide

## Installation & Setup

### 1. Clone and Install
```bash
git clone https://github.com/nelsonfrugeri-tech/autarch.git
cd autarch
npm install
```

### 2. Set API Key
```bash
export ANTHROPIC_API_KEY="sk-ant-your-api-key-here"
```

### 3. Run Autarch
```bash
node bin/autarch.js
```

## Example Session

```
$ node bin/autarch.js
🤖 Autarch - AI Code Assistant
Initializing...
✅ Ready to assist!
Working directory: /Users/you/project
Type your questions or commands. Use Ctrl+C to exit.

autarch> List all JavaScript files in this project

🔧 Using tool: list_files
📁 Found 3 files:
index.js
test.js
utils.js

I found 3 JavaScript files in your project:
- index.js
- test.js
- utils.js

Would you like me to analyze any of these files or help with something specific?

autarch> Read the package.json and explain what this project does

🔧 Using tool: read_file
📄 Read file: package.json

Based on the package.json, this is "autarch" - an AI Code Assistant built by the
Bike Shop team. It's designed as a claude-code equivalent that provides:

- Interactive AI chat with tool capabilities
- File operations (read, write, edit)
- Bash command execution
- Directory navigation and file searching
- Integration with Anthropic's Claude API

The project uses modern ESM modules and includes dependencies for terminal UI,
API integration, and various development tools.

autarch> Create a simple test file

🔧 Using tool: write_file
✅ Successfully wrote file: test-simple.js

I've created a simple test file called `test-simple.js` with basic test structure.
The file includes a sample test function and demonstrates how to use Node.js
testing capabilities.

autarch> exit
👋 Goodbye!
```

## Built-in Commands

- `exit` or `quit` - Exit the application
- `clear` - Clear the screen
- `reset` - Reset conversation history
- `cd <directory>` - Change working directory
- `pwd` - Show current directory
- `history` - View conversation history

## AI Tools

The AI has access to these tools:
- **bash** - Execute shell commands
- **read_file** - Read file contents
- **write_file** - Create or overwrite files
- **edit_file** - Edit files by replacing text
- **list_files** - List files with pattern matching

## Global Installation (Optional)

To install globally:
```bash
npm link
```

Then use:
```bash
autarch
```

## Requirements

- Node.js 18+
- Valid Anthropic API key
- Terminal that supports ANSI colors

## Getting Help

- Run `autarch --help` for command-line options
- Type any question in interactive mode
- Check the README.md for detailed documentation