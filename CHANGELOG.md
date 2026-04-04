# Changelog - Autarch Core & Services

## [1.0.0] - 2026-04-04

### Added - Stream 1: Core & Services
- Forked and copied core directories from claude-code-cli reference
  - `services/` - Complete API services and integrations (38 subdirectories)
  - `query/` - Agent loop and query processing engine
  - `coordinator/` - Agent coordination system
  - `types/` - TypeScript type definitions (10 subdirectories)
  - `constants/` - Application constants (23 files)
  - `schemas/` - Data validation schemas
  - `state/` - Application state management (8 files)
  - `query.ts` - Main query processing logic
- Project setup files
  - `package.json` - Configured for Autarch with TypeScript and @anthropic-ai/sdk
  - `tsconfig.json` - TypeScript compilation configuration
  - `README.md` - Documentation for Stream 1

### Changed - Rebranding
- Replaced "Claude Code" → "Autarch" throughout codebase
- Replaced "claude.ai" → "autarch.dev" throughout codebase
- Replaced "claude-code" → "autarch" in naming
- Partial replacement of anthropic references → bike-shop
- Preserved @anthropic-ai/sdk imports as required for functionality

### Architecture
- Maintained original architecture and file structure
- Preserved all API service implementations
- Kept original TypeScript types and schemas
- Maintained compatibility with existing interfaces

### Notes
- Build currently fails due to missing dependencies (expected)
- Dependencies will be resolved when Stream 2 & 3 are integrated
- Approximately 1151 references still require rebranding in integration phase
- Foundation established for multi-LLM provider support in Phase 2