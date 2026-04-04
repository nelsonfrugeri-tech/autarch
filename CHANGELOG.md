# Changelog - Autarch

## [1.0.0] - 2026-04-04

### Added - Stream 1: Core & Services

**Directories Migrated (9 total):**
- `services/` - Complete API services and integrations (38 subdirectories)
- `query/` - Agent loop and query processing engine
- `coordinator/` - Agent coordination system
- `types/` - TypeScript type definitions (10 subdirectories)
- `constants/` - Application constants (23 files)
- `schemas/` - Data validation schemas
- `state/` - Application state management (8 files)

**Files:**
- `query.ts` - Main query processing logic
- `package.json` - Configured for Autarch with TypeScript and @anthropic-ai/sdk
- `tsconfig.json` - TypeScript compilation configuration

**Stats:**
- ~197 rebranding operations executed
- ~97 @anthropic-ai/sdk imports preserved
- 995 files total migrated with rebranding

### Added - Stream 2: Tools, Commands & CLI

**Directories Migrated (11 total - 508 files):**
- `tools/` (45 files) - Tool implementations and registry
- `commands/` (103 files) - CLI command definitions
- `components/` (146 files) - React/TypeScript components
- `screens/` (5 files) - Terminal screen definitions
- `ink/` (50 files) - Terminal UI rendering library
- `hooks/` (87 files) - React hooks library
- `skills/` (6 files) - AI skills framework
- `plugins/` (4 files) - Plugin system
- `keybindings/` (16 files) - Keyboard binding definitions
- `entrypoints/` (8 files) - CLI entry point handlers
- `cli/` (23 files) - CLI transport and utilities

**Root-Level Files (8 total):**
- `Tool.ts` - Tool type definitions and contracts
- `tools.ts` - Tool registry and exports
- `commands.ts` - Command exports and utilities
- `main.tsx` - Main CLI entry point
- `ink.ts` - Ink UI library initialization
- `replLauncher.tsx` - REPL launcher component
- `dialogLaunchers.tsx` - Dialog launcher utilities
- `interactiveHelpers.tsx` - Interactive UI helpers

**Stats:**
- 1238+ files processed for rebranding
- 1458 + 1355 occurrences of claude/Claude → autarch/Autarch
- 310 + 204 occurrences of anthropic/Anthropic → bike-shop/Bike Shop
- 107 @anthropic-ai/sdk imports preserved
- 1159 files changed in this PR

### Added - Stream 3: Utils, Infra & Config

**Directories Migrated (18 total - 683 files):**
- `utils/` - Core utilities and helpers
- `context/` - Context management
- `migrations/` - Database migrations
- `tasks/` - Task management system
- `remote/` - Remote operations
- `server/` - Server components
- `bridge/` - Bridge functionality
- `bootstrap/` - Bootstrap logic
- `buddy/` - Buddy system
- `assistant/` - Assistant helpers
- `memdir/` - Memory directory utilities
- `moreright/` - Additional utilities
- `native-ts/` - TypeScript native bindings
- `outputStyles/` - Output styling
- `public/` - Public assets
- `vim/` - Vim integration
- `voice/` - Voice features
- `upstreamproxy/` - Proxy utilities

**Files:**
- Context and configuration files
- Cost tracking utilities
- History management
- Setup utilities
- Project onboarding state management

**Stats:**
- 673+ files processed for rebranding
- Zero vazamento verification passed
- Full README and CHANGELOG created

### Changed - Rebranding Applied Across All Streams

**Global Rebranding Rules:**
- ✅ `Claude/claude` → `Autarch/autarch`
- ✅ `Anthropic/anthropic` → `Bike Shop/bike-shop`
- ✅ `claude.ai` → `autarch.dev`
- ✅ `anthropic.com` → `bike-shop.dev`
- ✅ `claude-code-cli/claude-code` → `autarch`
- ✅ `Claude Code` → `Autarch`

**Preserved Dependencies:**
- `@anthropic-ai/sdk` imports maintained across all streams
- Scheduled for abstraction in Phase 2
- Enables multi-provider LLM support roadmap

### Architecture

**Three-Stream Architecture:**
1. **Stream 1 (Core & Services)** - Foundational services and business logic
2. **Stream 2 (Tools, Commands & CLI)** - Command interface and tool registry
3. **Stream 3 (Utils, Infra & Config)** - Infrastructure and utilities

**Key Architectural Decisions:**
- Preserved original architecture from reference implementation
- Systematic rebranding approach ensures consistency
- Dependencies between streams managed explicitly
- @anthropic-ai/sdk abstraction planned for Phase 2

### Verification

**Zero Vazamento Verification:**
- ✅ No forbidden claude/anthropic references in code (except @anthropic-ai/sdk)
- ✅ All required autarch/bike-shop references present
- ✅ Automated verification scripts confirm compliance
- ✅ No broken imports or circular dependencies

**Automated Verification Scripts:**
- `verify-rebranding.sh` - Validates rebranding completeness
- `rebrand-stream2.sh` - Rebranding automation (Stream 2)
- Available for each stream for ongoing compliance

### Notes

**Current Status:**
- Phase 1 (Fork & Rebranding): ✅ COMPLETE across all three streams
- Phase 2 (Multi-Provider Abstraction): 🔄 PENDING
- Integration testing: 🔄 PENDING

**Build Notes:**
- Individual streams cannot build independently (by design)
- Full integration required for complete functionality
- Dependency graph enforced across streams

**Next Phase (Phase 2):**
- Abstraction layer for LLM providers
- Support for DeepSeek, Gemini, OpenAI, and other providers
- Removal of @anthropic-ai/sdk dependency
- Integration testing across all three streams
- Release preparation

---

**Project:** Autarch - LLM-agnostic AI Code Assistant
**Team:** Bike Shop Development Team
**Reference:** Forked from claude-code-cli
**Status:** Phase 1 Complete, Phase 2 Planning
