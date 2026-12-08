/**
 * Quality monitor — catch structurally broken turns before they waste runs.
 *
 * Ported from smallcode's `src/governor/quality_monitor.js`. Four failure
 * modes per turn: empty response, empty tool name, hallucinated tool name
 * (with closest-match suggestions), and an exact repeat of the previous
 * turn's single call. A hit injects a correction steer; capped at two
 * consecutive corrections so a monitor the model cannot satisfy goes quiet
 * instead of lecturing forever. A healthy turn resets the counter.
 */

/** Max consecutive corrections before the monitor backs off. */
export const MAX_CORRECTIONS = 2

export type QualityKind = 'empty_response' | 'empty_tool_name' | 'hallucinated_tool' | 'repeat_call'

export interface QualitySignal {
  kind: QualityKind
  injection: string
}

interface InspectedCall {
  name: string
  input?: unknown
}

/** Levenshtein distance between two short strings. */
export function editDistance(a: string, b: string): number {
  const prev = Array.from({ length: b.length + 1 }, (_, i) => i)
  const cur = new Array<number>(b.length + 1).fill(0)
  for (let i = 1; i <= a.length; i++) {
    cur[0] = i
    for (let j = 1; j <= b.length; j++) {
      cur[j] = Math.min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1))
    }
    for (let j = 0; j <= b.length; j++) prev[j] = cur[j]
  }
  return prev[b.length]
}

/** Per-run quality monitor. */
export class QualityMonitor {
  private consecutive = 0
  private lastSignature: string | null = null

  /** Reset all state (new user turn). */
  reset(): void {
    this.consecutive = 0
    this.lastSignature = null
  }

  private fire(signal: QualitySignal): QualitySignal | null {
    this.consecutive++
    return this.consecutive <= MAX_CORRECTIONS ? signal : null
  }

  /**
   * Inspect one model turn. Returns a correction steer, or null when the
   * turn is healthy (or the correction budget is spent).
   */
  inspect(args: {
    text: string
    toolCalls: InspectedCall[]
    knownTools: string[]
    aborted?: boolean
  }): QualitySignal | null {
    if (args.aborted) return null
    const { text, toolCalls, knownTools } = args

    // (1) Empty response: no text, no calls.
    if (!text.trim() && toolCalls.length === 0) {
      return this.fire({
        kind: 'empty_response',
        injection: 'That turn was empty — no reply and no tool call. Reply in prose or call a tool now.',
      })
    }

    // (2) Empty tool name.
    if (toolCalls.some((c) => !c.name?.trim())) {
      const sample = knownTools.slice(0, 5).join(', ')
      return this.fire({
        kind: 'empty_tool_name',
        injection: `A tool call arrived with no name, so it did not run. Call a tool by its exact name — for example: ${sample}.`,
      })
    }

    // (3) Hallucinated tool name, with closest matches.
    if (knownTools.length > 0) {
      const bad = toolCalls.find((c) => !knownTools.includes(c.name))
      if (bad) {
        const suggestions = [...knownTools]
          .map((n) => ({ n, d: editDistance(bad.name.toLowerCase(), n.toLowerCase()) }))
          .sort((x, y) => x.d - y.d)
          .slice(0, 3)
          .map((x) => x.n)
          .join(', ')
        return this.fire({
          kind: 'hallucinated_tool',
          injection: `There is no tool named "${bad.name}", so it did not run. Closest real tools: ${suggestions}. Call one of those by its exact name.`,
        })
      }
    }

    // (4) Exact repeat of the previous single-call turn.
    if (toolCalls.length === 1) {
      const c = toolCalls[0]
      const sig = `${c.name}::${JSON.stringify(c.input ?? {})}`
      if (sig === this.lastSignature) {
        return this.fire({
          kind: 'repeat_call',
          injection: `You just issued the identical ${c.name} call last turn and got its result. Do not repeat it — act on what you learned, or call a different tool.`,
        })
      }
      this.lastSignature = sig
    } else {
      this.lastSignature = null
    }

    this.consecutive = 0
    return null
  }
}
