/**
 * Read-only tool-call deduplication — identical pure calls answer from cache.
 *
 * Ported from smallcode's `src/tools/dedup.js`. Small models re-issue the
 * same `read_file`/`grep` call repeatedly, re-spending context and latency
 * each time. Within one run, a pure (side-effect-free) call with identical
 * arguments returns the cached result instead of executing again. Anything
 * with side effects (`run_bash`, writes, `task`) is never cached.
 */
import { createHash } from 'crypto'

/** Tools with no side effects — safe to answer from cache. */
export const PURE_TOOLS = new Set([
  'read_file',
  'grep',
  'glob',
  'hybrid_search',
  'contract_status',
])

/** Stable cache key for one call: tool name + hash of its arguments. */
export function dedupKey(toolName: string, input: unknown): string {
  const s = `${toolName}:${JSON.stringify(input ?? {})}`
  return `${toolName}#${createHash('sha256').update(s).digest('hex').slice(0, 16)}`
}

/** Bounded in-run cache for pure tool results. */
export class DedupCache {
  private readonly entries = new Map<string, string>()
  private readonly maxEntries: number

  constructor(maxEntries = 256) {
    this.maxEntries = maxEntries > 0 ? maxEntries : 256
  }

  /** Cached content for this exact call, or undefined on a miss. */
  get(toolName: string, input: unknown): string | undefined {
    if (!PURE_TOOLS.has(toolName)) return undefined
    return this.entries.get(dedupKey(toolName, input))
  }

  /** Store a pure call's result. No-op for tools with side effects. */
  set(toolName: string, input: unknown, content: string): void {
    if (!PURE_TOOLS.has(toolName)) return
    if (this.entries.size >= this.maxEntries) {
      const oldest = this.entries.keys().next().value
      if (oldest !== undefined) this.entries.delete(oldest)
    }
    this.entries.set(dedupKey(toolName, input), content)
  }

  /** Drop every cached entry (e.g. after a write invalidates file reads). */
  clear(): void {
    this.entries.clear()
  }

  /** Number of cached entries. */
  get size(): number {
    return this.entries.size
  }
}
