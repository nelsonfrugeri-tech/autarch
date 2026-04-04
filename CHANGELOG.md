# Changelog - Autarch

All notable changes to **Autarch** will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.0.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

### Added
- Initial fork and rebranding from claude-code-cli to Autarch
- Complete rebranding to Bike Shop team and Autarch project
- Preserved all core functionality while removing vendor lock-in
- Multi-provider LLM support foundation (Anthropic SDK temporarily maintained)

### Phase 1 - Core Migration
- **Stream 1**: Core & Services migration (services/, query/, types/, etc.)
- **Stream 2**: Tools, Commands & CLI migration (tools/, commands/, components/)
- **Stream 3**: Utils, Infra & Config migration (utils/, context/, migrations/)

### Technical
- Maintained compatibility with existing @anthropic-ai/sdk (phase 1)
- Complete text rebranding: claude→autarch, anthropic→bike-shop
- Zero vendor references remaining in user-facing content
- Preserved all 40+ built-in tools functionality
- Maintained session management and MCP integration

### Infrastructure
- Project structure reorganized for Bike Shop team
- README.md rewritten for Autarch branding
- CHANGELOG.md initialized for version tracking

### Next Phase Preview
- Phase 2 will abstract LLM provider layer for true multi-provider support
- OpenAI, DeepSeek, Gemini adapters planned
- Provider-agnostic architecture implementation

---

## Project Information

**Built by**: [Bike Shop Team](https://bike-shop.dev)
- 🏗️ Mr. Robot — Architecture & Systems Design
- ⚙️ Elliot Alderson — Implementation & Tooling  
- 🎯 Tyrell Wellick — Product Strategy & Business

**Repository**: https://github.com/bike-shop/autarch
**License**: MIT

---

*Autarch — Your AI, Your Rules, Your Code.*
