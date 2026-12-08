/**
 * Tool-result budget — cap what one tool call may inline into history.
 *
 * Ported from smallcode's context budget engine (4k-char tool-result cap).
 * The loop already sheds the OLDEST tool results when the window fills;
 * this is the complementary first line: a single huge result (a verbose
 * test run, a build log) is truncated at creation, head+tail preserved so
 * both the failure context and the summary line survive. Images are never
 * capped here — the caller applies this to text content only.
 */

/** Default cap when no profile/config overrides it (smallcode's 16k ceiling). */
export const DEFAULT_TOOL_RESULT_CAP_CHARS = 16000

/**
 * Truncate `content` to `capChars`, keeping a head (60%) and tail (40%)
 * split on a line boundary, with an explicit elision marker naming how
 * many characters were dropped and how to get them back. Content at or
 * under the cap returns unchanged — byte-identical, so existing tests and
 * transcripts are unaffected.
 */
export function capToolResult(content: string, capChars: number, toolName = 'tool'): string {
  if (!Number.isFinite(capChars) || capChars <= 0 || content.length <= capChars) return content
  const marker = (dropped: number) =>
    `\n[${toolName} output truncated by the context budget: ${dropped} chars elided. ` +
    `Re-run with a narrower command/query if you need the middle.]\n`
  const allowance = capChars - marker(content.length).length
  if (allowance <= 0) return content.slice(0, capChars)
  const headLen = Math.floor(allowance * 0.6)
  const tailLen = allowance - headLen
  const head = sliceOnLineBoundary(content, 0, headLen)
  const tail = sliceOnLineBoundary(content, content.length - tailLen, content.length)
  const dropped = content.length - head.length - tail.length
  return `${head}${marker(dropped)}${tail}`
}

/** Slice [from, to) then trim back to the nearest line boundary inside the slice. */
function sliceOnLineBoundary(text: string, from: number, to: number): string {
  let s = text.slice(from, to)
  if (from > 0) {
    const nl = s.indexOf('\n')
    if (nl !== -1 && nl < s.length - 1) s = s.slice(nl + 1)
  }
  if (to < text.length) {
    const nl = s.lastIndexOf('\n')
    if (nl !== -1) s = s.slice(0, nl)
  }
  return s
}

/** Env/config override for the cap, in chars. Undefined when unset. */
export function capOverride(env: Record<string, string | undefined> = process.env): number | undefined {
  const raw = env.FORGELITE_TOOL_RESULT_CAP_CHARS ?? env.SMALLCODE_TOOL_RESULT_CAP
  if (!raw) return undefined
  const n = Number(raw)
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : undefined
}
