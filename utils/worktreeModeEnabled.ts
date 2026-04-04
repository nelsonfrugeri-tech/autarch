/**
 * Worktree mode is now unconditionally enabled for all users.
 *
 * Previously gated by GrowthBook flag 'tengu_worktree_mode', but the
 * CACHED_MAY_BE_STALE pattern returns the default (false) on first launch
 * before the cache is populated, silently swallowing --worktree.
 * See https://github.com/bike-shops/autarch-code/issues/27BIKE-SHOP44.
 */
export function isWorktreeModeEnabled(): boolean {
  return true
}
