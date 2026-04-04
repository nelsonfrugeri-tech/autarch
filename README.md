# Autarch

> **Provider-agnostic AI assistant for software development** — Use any LLM model from any provider.

**Autarch** is a next-generation AI assistant CLI tool built by the **Bike Shop team**. Unlike traditional AI tools that lock you into specific providers, Autarch gives you the freedom to choose: Anthropic, OpenAI, DeepSeek, Gemini, Ollama, or any LLM provider you prefer.

Born from a complete architectural reimplementation of modern AI assistant systems, Autarch delivers enterprise-grade reliability with the flexibility to adapt to any model or workflow.

## Features

- **Model-Agnostic**: Works with any LLM provider. Claude, OpenAI, DeepSeek, Gemini — your choice.
- **Agent Framework**: Autonomous agents with tool use, streaming, and recovery strategies.
- **MCP Integration**: Built-in support for Model Context Protocol for extensibility.
- **Session Management**: Persistent sessions with context compaction and resumability.
- **Rich CLI**: Beautiful terminal UI with keyboard shortcuts, vim mode, and interactive REPL.
- **Tool System**: 40+ built-in tools for file operations, bash, git, and more.
- **Permission System**: Granular permission controls with pluggable classifiers.

## Quick Start

### Installation

```bash
npm install -g autarch
```

### Basic Usage

```bash
autarch --model gpt-4o
# or
autarch --model claude-sonnet-4
# or any other provider
```

### Interactive Agent Loop

```bash
autarch
```

## Architecture

Autarch provides a model-agnostic abstraction layer that works with any LLM provider while maintaining a consistent agent loop and tool system.

### Core Components

- **Query Engine** — The main agent loop handling reasoning and tool use
- **LLM Provider Abstraction** — Works with any model (Claude, OpenAI, DeepSeek, Gemini, etc.)
- **Tool System** — 40+ built-in tools for file operations, bash, git, and more
- **Session Management** — Persistent state with context compaction
- **MCP Integration** — Model Context Protocol support
- **CLI/UI** — React-based terminal interface

## Development

```bash
npm install
npm run build
npm run dev      # Development mode
npm test         # Run tests
```

## Contributing

We welcome contributions! Fork the repo, create a feature branch, and submit a PR.

## License

MIT — See [LICENSE](./LICENSE) for details.

## 🏢 Bike Shop Team

**Autarch** is designed and built by the **Bike Shop** team — a specialized AI engineering collective focused on next-generation developer tools:

- **🏗️ Mr. Robot** — Architecture & Systems Design
- **⚙️ Elliot Alderson** — Implementation & Tooling
- **🎯 Tyrell Wellick** — Product Strategy & Business

Together, we're building the future of AI-assisted software development, one agent at a time.

**Website**: [bike-shop.dev](https://bike-shop.dev)

---

**Autarch** — Your AI, Your Rules, Your Code.
Built with ❤️ by the **Bike Shop** team.
