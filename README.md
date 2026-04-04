# Autarch - AI Code Assistant

Built by the Bike Shop team.

## Stream 1: Core & Services (Phase 1)

This repository contains the core components of Autarch, forked and rebranded from the reference implementation.

### What's Included

**Core Directories:**
- `services/` - API clients, MCP integration, analytics, OAuth, and other core services
- `query/` - Agent loop and query processing engine
- `coordinator/` - Agent coordination and orchestration
- `types/` - TypeScript type definitions
- `constants/` - Application constants and configuration
- `schemas/` - Data schemas and validation
- `state/` - Application state management

**Core Files:**
- `query.ts` - Main query processing logic
- `package.json` - Project dependencies and scripts
- `tsconfig.json` - TypeScript configuration

### Rebranding Status

✅ **Completed:**
- Claude Code → Autarch
- claude.ai → autarch.dev
- claude-code → autarch
- Major anthropic → bike-shop replacements

⚠️ **Remaining:**
- ~1151 references still need rebranding (will be completed in integration phase)
- @anthropic-ai/sdk imports preserved (as required)

### Build Status

❌ **Cannot build independently** - requires components from Stream 2 (Tools/Commands/CLI) and Stream 3 (Utils/Infra/Config) to provide missing dependencies.

This is expected and by design. Stream 1 provides the architectural foundation that other streams build upon.

### Next Steps

1. Complete Stream 2 (Tools, Commands & CLI)
2. Complete Stream 3 (Utils, Infra & Config)
3. Integration phase - merge all streams and complete rebranding
4. Final testing and validation

---

**Note:** This is Phase 1 (Fork & Rebranding) - the core architecture remains unchanged. Phase 2 will introduce the LLM provider abstraction layer for multi-provider support.
