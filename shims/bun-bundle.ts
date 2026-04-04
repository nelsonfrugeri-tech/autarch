/**
 * Shim for bun:bundle's feature() function.
 * In the original claude-code, Bun's bundler uses feature() for build-time
 * dead code elimination. For our Node.js build, all internal-only features
 * return false (they're Anthropic-internal), and we export a no-op.
 */
export function feature(_name: string): boolean {
  // All feature flags are Anthropic-internal (ABLATION_BASELINE, DUMP_SYSTEM_PROMPT,
  // CHICAGO_MCP, DAEMON, BRIDGE_MODE, BG_SESSIONS, TEMPLATES, BYOC_ENVIRONMENT_RUNNER,
  // SELF_HOSTED_RUNNER, etc.) — none apply to external/open-source builds.
  return false;
}
