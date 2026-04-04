# Autarch Changelog

All notable changes to **Autarch** will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.0.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

### Added
- Initial **Autarch** codebase forked and rebranded from claude-code-cli
- Provider-agnostic LLM interface supporting multiple AI models
- Complete utilities, infrastructure, and configuration modules
- Multi-provider support for Anthropic, OpenAI, DeepSeek, Gemini, and more
- Advanced tool system with 40+ built-in developer tools
- Session management with JSONL-based persistence
- MCP (Model Context Protocol) integration
- Granular permission system with approval workflows
- React-based terminal UI with keyboard shortcuts and vim mode
- Context compaction and session resumability
- Stream processing for real-time AI responses
- Comprehensive error handling and recovery strategies

### Technical Implementation
- **Stream 1**: Core architecture and services layer
- **Stream 2**: Tools, commands, and CLI interface
- **Stream 3**: Utils, infrastructure, and configuration
- Complete rebranding from claude-code references to Autarch/Bike Shop
- Preserved @anthropic-ai/sdk imports for compatibility during transition
- Automated verification scripts for zero reference leakage

### Team
- Built by the **Bike Shop** team:
  - **Mr. Robot**: Architecture & Systems
  - **Elliot Alderson**: Implementation & Tooling
  - **Tyrell Wellick**: Product & Business Strategy

---

## Development Notes

This changelog begins with the initial fork and rebranding from the claude-code-cli project.
Future releases will document feature additions, improvements, and breaking changes as Autarch evolves into a fully provider-agnostic AI assistant platform.

**Website**: [autarch.dev](https://autarch.dev)
**Repository**: [github.com/nelsonfrugeri-tech/autarch](https://github.com/nelsonfrugeri-tech/autarch)
**Team**: [bike-shop.dev](https://bike-shop.dev)
