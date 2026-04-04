# Autarch Homologation Test Plan

**Phase 1.5: Functional Equivalence Validation**
**Objective:** Verify that Autarch functions identically to the original claude-code-cli
**Status:** 🔧 BUILD CONFIG FIX IN PROGRESS - Oracle Analysis Complete
**Date:** 2026-04-04

---

## 🚨 CRITICAL FINDINGS - Phase 1 Testing Results

### Integration Crisis Discovered (2026-04-04)
**During Phase 1 Build Integration Testing, critical systemic failures identified:**

#### Immediate Blockers Resolved ✅
- **Merge conflict markers** in 3 files (analyzeContext.ts, sideQuery.ts, yoloClassifier.ts)
- **Malformed identifiers** from incorrect rebranding (spaces in function names)
- **SDK import preservation** violations (BikeShop vs Anthropic naming)

#### Critical Integration Failures 🚨 → ✅ BUILD CONFIG ISSUE (Resolved Analysis)
- **3,508 TypeScript compilation errors** across all three streams
- **Missing dependencies** (chalk, zod/v4, @opentelemetry modules, @types/lodash-es)
- **Broken import paths** (src/ references → fixable with tsconfig.json)
- **Module resolution failures** (moduleResolution setting issue)

**Oracle Deep-Dive Analysis Results:**
- ✅ **70% of errors (2,341):** Fixed by ONE tsconfig.json change (baseUrl + paths)
- ✅ **20% of errors (700+):** Fixed by adding missing dependencies to package.json
- ✅ **10% of errors (467):** Cascading type errors that auto-resolve

**Result:** ~~Phase 1.5 BLOCKED~~ → **BUILD CONFIG FIX IN PROGRESS**
**Revised Timeline:** 1-2 days (not crisis-level effort)
**Action:** Oracle implementing focused configuration fixes
**Stream Work Status:** ✅ **Streams are solid** - no rework needed

---

## Test Scope

### Critical Success Criteria
✅ **Build Integration** - All three streams build together successfully
✅ **Functional Equivalence** - Autarch behaves identically to claude-code
✅ **CLI Interface** - All commands work without regression
✅ **Performance** - No significant performance degradation

### Test Environment
- **Platform:** macOS/Linux development environment
- **Node.js:** Latest LTS version
- **Dependencies:** All @anthropic-ai/sdk imports preserved
- **Base Branch:** `master` with all three streams merged

---

## Phase 1: Build Integration Testing

### 1.1 Dependency Resolution
```bash
# Verify package.json integration
npm install

# Expected: Clean install without conflicts
# Validate: All dependencies resolve correctly
# Check: No circular dependencies or missing imports
```

**Success Criteria:**
- [ ] `npm install` completes without errors
- [ ] No dependency conflicts or version mismatches
- [ ] All @anthropic-ai/sdk references preserved correctly

### 1.2 TypeScript Compilation
```bash
# Build the integrated codebase
npm run build

# Expected: Clean TypeScript compilation
# Validate: All type definitions resolve
# Check: No compilation errors across streams
```

**Success Criteria:**
- [ ] TypeScript compilation succeeds without errors
- [ ] All type imports resolve correctly across streams
- [ ] Generated JavaScript output is complete and valid

### 1.3 Architecture Validation
```bash
# Run architectural validation
./verify-rebranding.sh

# Expected: Zero vazamento verification
# Validate: No forbidden claude/anthropic references
# Check: Rebranding consistency across all files
```

**Success Criteria:**
- [ ] Zero vazamiento score: 100% compliance
- [ ] No claude/anthropic leakage (except @anthropic-ai/sdk)
- [ ] All autarch/bike-shop references present and correct

---

## Phase 2: Functional Equivalence Testing

### 2.1 CLI Binary Creation
```bash
# Create the autarch binary
npm run build
npm link

# Expected: autarch command available globally
# Validate: Command resolves and executes
# Check: No runtime initialization errors
```

**Success Criteria:**
- [ ] `autarch` command installs and links successfully
- [ ] Command initializes without errors
- [ ] Version information displays correctly

### 2.2 Core Command Interface
```bash
# Test basic CLI functionality
autarch --help
autarch --version

# Expected: Help and version display correctly
# Validate: Command structure matches claude-code
# Check: All core flags and options present
```

**Success Criteria:**
- [ ] `--help` displays complete command reference
- [ ] `--version` shows correct Autarch version
- [ ] All original claude-code flags preserved and functional

### 2.3 Agent Tool Integration
```bash
# Test agent and tool functionality
autarch init test-project
cd test-project
autarch -w test-session

# Expected: Project initialization and session creation work
# Validate: Agent tools load correctly
# Check: MCP integration functions properly
```

**Success Criteria:**
- [ ] Project initialization completes successfully
- [ ] Worktree isolation functions correctly
- [ ] Agent tools and MCP servers load without errors
- [ ] Interactive session starts and responds appropriately

---

## Phase 3: CLI Command Verification

### 3.1 Essential Commands
Test all critical commands that must work identically:

```bash
# Core functionality
autarch init <project>     # Project initialization
autarch -w <session>       # Worktree session creation
autarch --help             # Help documentation
autarch --version          # Version information
autarch login              # Authentication flow
autarch logout             # Session cleanup
```

**Success Criteria:**
- [ ] All commands execute without errors
- [ ] Output format matches claude-code expectations
- [ ] Authentication and session management work correctly

### 3.2 Advanced Commands
Test sophisticated features and integrations:

```bash
# Advanced functionality
autarch voice              # Voice interaction (if enabled)
autarch update             # Self-update functionality
autarch install-github-app # GitHub integration setup
```

**Success Criteria:**
- [ ] Advanced features load and initialize correctly
- [ ] GitHub integration functions properly
- [ ] Update mechanism works (or gracefully handles absence)
- [ ] Voice features initialize without breaking CLI

### 3.3 Agent and Skill System
```bash
# Test agent and skill functionality within session
# These commands run inside an active autarch session:
/help                      # Skill system help
/commit                    # Git commit functionality
/review-pr                 # Code review workflow
```

**Success Criteria:**
- [ ] Skill system loads and functions correctly
- [ ] Agent spawning and coordination works
- [ ] Git integration and PR workflow functional

---

## Phase 4: Performance and Stability

### 4.1 Startup Performance
```bash
# Measure startup time
time autarch --version
time autarch --help
time autarch init test-perf

# Expected: Similar performance to claude-code
# Validate: No significant startup delays
# Check: Memory usage within reasonable bounds
```

**Performance Baseline:**
- [ ] Startup time < 3 seconds (cold start)
- [ ] Help display < 1 second
- [ ] Memory usage < 200MB at startup
- [ ] No memory leaks during normal operation

### 4.2 Session Stability
```bash
# Test session stability and cleanup
autarch -w stability-test
# ... perform various operations ...
# Exit session and verify cleanup

# Expected: Clean session lifecycle
# Validate: Proper resource cleanup
# Check: No hanging processes or file locks
```

**Stability Metrics:**
- [ ] Sessions start and stop cleanly
- [ ] No file locks or hanging processes
- [ ] Worktree cleanup functions properly
- [ ] Error handling graceful and informative

---

## Phase 5: Integration Validation

### 5.1 External Dependency Testing
```bash
# Test external integrations that must work
npm audit                  # Security audit
npm outdated              # Dependency freshness

# Expected: Clean security and dependency status
# Validate: No critical vulnerabilities
# Check: Dependencies are current and compatible
```

**Integration Checklist:**
- [ ] No critical security vulnerabilities
- [ ] All dependencies compatible and current
- [ ] External API endpoints accessible
- [ ] File system permissions correct

### 5.2 Cross-Platform Validation
If possible, test on multiple platforms:
- [ ] **macOS:** All functionality works correctly
- [ ] **Linux:** Command line interface fully functional
- [ ] **Windows:** (if supported) Basic functionality confirmed

---

## Test Execution Plan

### Timeline
- **Day 1:** Build Integration Testing (Phase 1)
- **Day 2:** Functional Equivalence Testing (Phase 2)
- **Day 3:** CLI Command Verification (Phase 3)
- **Day 4:** Performance and Integration (Phase 4-5)

### Team Assignments
- **Mr. Robot:** Execute Phase 1-2 (Build & Core Functionality)
- **Elliot:** Execute Phase 3 (CLI Commands & Tools)
- **Tech PM (Tyrell):** Coordinate testing, validate results
- **All:** Phase 4-5 (Performance & Integration)

### Reporting
Each phase must produce:
- [ ] **Test Results Summary** - Pass/fail status for all criteria
- [ ] **Issue Log** - Any bugs or regressions discovered
- [ ] **Performance Metrics** - Baseline measurements
- [ ] **Recommendation** - Go/no-go for Phase 2

---

## Success Criteria Summary

### Minimum Viable Homologation
- [x] All three streams merged successfully
- [ ] Build integration completes without errors
- [ ] Core CLI functionality works identically to claude-code
- [ ] No critical regressions or functional breaks
- [ ] Performance within acceptable bounds

### Full Homologation Success
- [ ] All test phases pass completely
- [ ] Zero critical issues discovered
- [ ] Performance equals or exceeds claude-code baseline
- [ ] Documentation updated with test results
- [ ] Team confidence high for Phase 2 transition

---

## Risk Assessment

### High Risk Areas
- **Stream Integration:** Three parallel streams may have integration issues
- **TypeScript Compilation:** Complex type dependencies across streams
- **Agent Tool Loading:** MCP and tool systems are complex and fragile
- **@anthropic-ai/sdk:** Preserved dependencies must work correctly

### Mitigation Strategies
- **Systematic Testing:** Test each integration point thoroughly
- **Rollback Plan:** Maintain ability to revert to last known good state
- **Issue Triage:** Classify issues as blocking vs. non-blocking
- **Performance Baseline:** Establish clear performance expectations

---

## Next Steps After Homologation

### If Homologation Passes ✅
- Proceed to **Phase 2: Multi-Provider LLM Abstraction**
- Create abstraction layer design document
- Begin @anthropic-ai/sdk replacement planning

### If Homologation Fails ❌
- **Critical Issues:** Fix before proceeding to Phase 2
- **Non-Critical Issues:** Document and schedule for future releases
- **Architecture Issues:** May require stream re-integration

---

**Document Owner:** Tech PM (Tyrell Wellick)
**Last Updated:** 2026-04-04
**Next Review:** After Phase 1.5 completion