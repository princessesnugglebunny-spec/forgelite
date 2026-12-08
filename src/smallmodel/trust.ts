/**
 * Per-tool trust decay — stop offering tools that keep failing.
 *
 * Ported from smallcode's `src/tools/trust_decay.js`. A tool that has
 * failed three times in a row this session (a dead MCP server, a search
 * that always returns nothing) is demoted; at five consecutive failures it
 * is dropped from the advertised schema entirely, which both saves the
 * prompt tokens and stops the model looping on a broken tool. Any success
 * resets the counter. Session-scoped by design — a tool that recovers
 * earns its place back next run.
 */

export const TRUST_DEMOTE_AFTER = 3
export const TRUST_DROP_AFTER = 5

/** Tracks consecutive failures per tool for one run. */
export class ToolTrustTracker {
  private readonly consecutiveFailures = new Map<string, number>()

  /** Record a failed call. Returns the new consecutive-failure count. */
  recordFailure(toolName: string): number {
    const n = (this.consecutiveFailures.get(toolName) ?? 0) + 1
    this.consecutiveFailures.set(toolName, n)
    return n
  }

  /** Record a successful call — clears the failure streak. */
  recordSuccess(toolName: string): void {
    this.consecutiveFailures.delete(toolName)
  }

  /** Consecutive failures recorded for `toolName` (0 when clean). */
  failures(toolName: string): number {
    return this.consecutiveFailures.get(toolName) ?? 0
  }

  /** Demoted = advertised but deprioritised (≥3 consecutive failures). */
  isDemoted(toolName: string): boolean {
    return this.failures(toolName) >= TRUST_DEMOTE_AFTER
  }

  /** Dropped = removed from the advertised tools this run (≥5 failures). */
  isDropped(toolName: string): boolean {
    return this.failures(toolName) >= TRUST_DROP_AFTER
  }

  /** Filter `names` down to those still offered (dropped tools removed). */
  offeredNames(names: string[]): string[] {
    return names.filter((n) => !this.isDropped(n))
  }

  /** Reset all counters (e.g. between user turns). */
  reset(): void {
    this.consecutiveFailures.clear()
  }
}
