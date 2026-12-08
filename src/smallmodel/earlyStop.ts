/**
 * Early-stop detection — repetition loops, read loops, patch spirals.
 *
 * Ported from smallcode's `src/governor/early_stop.js`. ForgeLite's loop
 * already kills identical-turn repeats and stream repetition; this covers
 * the slower failure modes those miss: a model alternating read calls
 * forever without writing, a patch that keeps failing against a corrupted
 * file (answer: read it and rewrite), and greeting regression (the model
 * loses the task and offers to help instead). Signals carry an injection
 * the loop appends to the next tool result.
 */

export interface EarlyStopSignal {
  reason: 'repetition_loop' | 'read_loop' | 'read_loop_warning' | 'patch_spiral' | 'greeting_regression'
  message: string
  injection: string
}

const READ_TOOLS = new Set([
  'read_file', 'glob', 'grep', 'hybrid_search', 'contract_status',
])

const GREETING_PATTERNS = [
  'how can i help',
  'what would you like',
  'what can i do for you',
  'how can i assist',
  "hello! i'm ready",
  'hi there! what',
]

/** Per-run early-stop detector. */
export class EarlyStopDetector {
  private readStreak = 0
  private readonly patchAttempts = new Map<string, number>()
  private readonly patchFailures = new Map<string, number>()

  /** Reset per-turn counters (patch attempts/failures, read streak). */
  newTurn(): void {
    this.readStreak = 0
    this.patchAttempts.clear()
    this.patchFailures.clear()
  }

  /**
   * Record one tool call's outcome class. `hasWritten` ends the read streak
   * immediately (progress was made). Returns a signal at streak 5 (warn)
   * and ≥8 (hard read loop, streak reset).
   */
  recordTool(toolName: string, hasWrittenAnything: boolean): EarlyStopSignal | null {
    if (!READ_TOOLS.has(toolName) || hasWrittenAnything) {
      this.readStreak = hasWrittenAnything ? 0 : this.readStreak
      return null
    }
    this.readStreak++
    if (this.readStreak === 5) {
      return {
        reason: 'read_loop_warning',
        message: 'Five consecutive read-only calls with no writes.',
        injection:
          'You have made several read-only calls in a row without changing anything. ' +
          'If you have enough information, make the edit now; if not, name exactly what is still missing.',
      }
    }
    if (this.readStreak >= 8) {
      this.readStreak = 0
      return {
        reason: 'read_loop',
        message: 'Read loop: eight consecutive read-only calls.',
        injection:
          'Read loop detected: many reads, no writes. Stop gathering and either make the change with what you know, or tell the user what is blocking you.',
      }
    }
    return null
  }

  /**
   * Record a patch/edit outcome for `filePath`. A no-op patch (old==new) on
   * apparent success counts as failure. Fires at ≥4 failures or ≥6 attempts.
   */
  recordPatch(filePath: string, success: boolean, oldStr?: string, newStr?: string): EarlyStopSignal | null {
    const attempts = (this.patchAttempts.get(filePath) ?? 0) + 1
    this.patchAttempts.set(filePath, attempts)
    const noop = success && oldStr !== undefined && oldStr === newStr
    if (success && !noop) {
      this.patchFailures.set(filePath, Math.max(0, (this.patchFailures.get(filePath) ?? 0) - 1))
      return null
    }
    const failures = (this.patchFailures.get(filePath) ?? 0) + 1
    this.patchFailures.set(filePath, failures)
    if (failures >= 4 || attempts >= 6) {
      this.patchAttempts.delete(filePath)
      this.patchFailures.delete(filePath)
      return {
        reason: 'patch_spiral',
        message: `Patch spiral on ${filePath}.`,
        injection:
          `Repeated patching of ${filePath} is failing. Stop patching: read the whole file fresh, then rewrite it with write_file using the corrected content.`,
      }
    }
    return null
  }

  /** Detect greeting regression in a tool-using turn's text. */
  checkGreeting(content: string, hasToolCalls: boolean): EarlyStopSignal | null {
    if (!hasToolCalls || !content) return null
    const lower = content.toLowerCase()
    if (!GREETING_PATTERNS.some((p) => lower.includes(p))) return null
    return {
      reason: 'greeting_regression',
      message: 'Model greeted instead of working.',
      injection:
        "That reply greeted the user instead of continuing the task. Continue the original request now.",
    }
  }
}
