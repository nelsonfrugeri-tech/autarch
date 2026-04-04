# Changelog

All notable changes to this project will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.0.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

### Added

- **Phase 1: Project Foundation** — Fork and rebrand of agent framework codebase
  - Utilities layer (`utils/`) — 329+ utility files for various subsystems
  - Infrastructure modules (`services/`, `remote/`, `server/`, `bridge/`)
  - Session and state management (`state/`, `migrations/`, `context/`)
  - Task execution system (`tasks/`, `Task.ts`)
  - Configuration and setup (`setup.ts`, `projectOnboardingState.ts`)
  - Voice mode and output styles support
  - Project structure and core dependencies

### Changed

- **Rebranding to Autarch** — All references updated from Claude/Anthropic to Autarch/Bike Shop
- **Repository established** — github.com/nelsonfrugeri-tech/autarch
- **Documentation** — README and project docs rewritten for Autarch framework

### Fixed

- Zero vazamento of external company references (verified)
- All imports and configurations updated for Autarch

## Roadmap

### Phase 2: Multi-Provider Architecture
- [ ] LLMProvider interface abstraction
- [ ] Anthropic adapter implementation
- [ ] OpenAI adapter implementation
- [ ] DeepSeek adapter support
- [ ] Gemini adapter support

### Phase 3: Testing & CI/CD
- [ ] Unit tests for core components
- [ ] Integration tests for agent loop
- [ ] CI/CD pipeline setup
- [ ] Performance benchmarks

### Phase 4: Production Release
- [ ] Documentation completion
- [ ] Security audit
- [ ] First stable release (v1.0.0)

---

**Autarch** — Building the future of agent frameworks, one model at a time.
