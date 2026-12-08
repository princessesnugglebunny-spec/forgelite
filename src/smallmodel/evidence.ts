/**
 * Evidence store — "what was tried, what worked, what failed", searchable.
 *
 * Ported from smallcode's `src/memory/evidence.js`. At the end of a run the
 * tool trace folds into one compact evidence object (task, files, failed
 * and successful steps, validations) appended to `.forgelite/evidence.jsonl`.
 * Later runs inject the most relevant past evidence (keyword overlap with
 * the new request) into the system prompt, so the model does not re-learn
 * that `npm test` hangs without `--run` the hard way — every session.
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'fs'
import { join } from 'path'

export interface TraceStep {
  tool: string
  args?: Record<string, unknown>
  result?: string
  isError?: boolean
}

export interface EvidenceEntry {
  at: string
  task: string
  files: string[]
  failed: string[]
  succeeded: string[]
  validations: string
  summary: string
}

const INTERESTING_TOOLS = new Set(['run_bash', 'write_file', 'edit_file', 'patch', 'grep', 'hybrid_search'])
const FAILURE_RE = /\b(error|failed|failure|exception|traceback|fatal|panic|cannot find|not found|segfault|syntaxerror)\b/i

/** True when a tool result reads as a failure. */
export function stepFailed(step: TraceStep): boolean {
  if (step.isError) return true
  const r = step.result ?? ''
  if (!r) return false
  if (/error:\s/i.test(r)) return true
  if (/exit code/i.test(r) && !/exit code 0\b/.test(r)) return true
  return FAILURE_RE.test(r)
}

/** One-line step summary: tool + target, failure tail when failed. */
export function summarizeStep(step: TraceStep): string {
  const args = step.args ?? {}
  const target =
    (typeof args.command === 'string' ? `\`${args.command.slice(0, 80)}\`` : null) ??
    (typeof args.path === 'string' ? args.path : null) ??
    (typeof args.query === 'string' ? `\`${args.query.slice(0, 50)}\`` : null) ??
    (typeof args.pattern === 'string' ? `\`${args.pattern.slice(0, 50)}\`` : null) ??
    ''
  let line = target ? `${step.tool} ${target}` : step.tool
  if (stepFailed(step) && step.result) {
    const tail = step.result.split('\n').filter((l) => l.trim()).pop() ?? ''
    line += ` → ${tail.slice(0, 120)}`
  }
  return line.slice(0, 200)
}

/** Collapse adjacent duplicate step summaries with (×N) counts. */
function collapseDuplicates(lines: string[]): string[] {
  const out: string[] = []
  for (const line of lines) {
    const last = out[out.length - 1]
    if (last === line) {
      out[out.length - 1] = `${line} (×2)`
    } else if (last && last.replace(/ \(×\d+\)$/, '') === line) {
      const n = Number(last.match(/\(×(\d+)\)$/)?.[1] ?? 1) + 1
      out[out.length - 1] = `${line} (×${n})`
    } else {
      out.push(line)
    }
  }
  return out
}

/**
 * Fold one run's trace into an evidence entry, or null when nothing
 * interesting happened (pure reads, empty trace).
 */
export function summarizeTrace(
  task: string,
  steps: TraceStep[],
  durationMs = 0,
): EvidenceEntry | null {
  if (steps.length === 0) return null
  const files = new Set<string>()
  const failed: string[] = []
  const succeeded: string[] = []
  let validations = 0
  let validationPasses = 0
  for (const step of steps) {
    if (step.tool === 'run_bash' && typeof step.args?.command === 'string') {
      validations++
      if (!stepFailed(step)) validationPasses++
    }
    if (!INTERESTING_TOOLS.has(step.tool)) continue
    if ((step.tool === 'write_file' || step.tool === 'edit_file' || step.tool === 'patch') && typeof step.args?.path === 'string') {
      files.add(step.args.path)
    }
    const line = summarizeStep(step)
    if (stepFailed(step)) failed.push(line)
    else succeeded.push(line)
  }
  if (failed.length === 0 && succeeded.length === 0 && files.size === 0) return null

  const failedCollapsed = collapseDuplicates(failed).slice(0, 5)
  const succeededCollapsed = collapseDuplicates(succeeded).slice(0, 5)
  const fileList = [...files].slice(0, 10)
  const parts = [
    `Task: ${task.slice(0, 200)}`,
    fileList.length ? `Files: ${fileList.join(', ')}` : '',
    failedCollapsed.length ? `Failed steps:\n${failedCollapsed.map((l) => `- ${l}`).join('\n')}` : '',
    succeededCollapsed.length ? `Successful steps:\n${succeededCollapsed.map((l) => `- ${l}`).join('\n')}` : '',
    validations ? `Validations: ${validationPasses}/${validations} passed` : '',
    durationMs ? `Duration: ${Math.round(durationMs / 1000)}s` : '',
  ].filter(Boolean)
  return {
    at: new Date().toISOString(),
    task: task.slice(0, 200),
    files: [...files].slice(0, 20),
    failed: failedCollapsed,
    succeeded: succeededCollapsed,
    validations: validations ? `${validationPasses}/${validations} passed` : 'none',
    summary: parts.join('\n').slice(0, 1500),
  }
}

/** Evidence log path for `cwd`. */
export function evidencePath(cwd: string): string {
  return join(cwd, '.forgelite', 'evidence.jsonl')
}

/** Append one entry to the evidence log. Best-effort; never throws. */
export function recordEvidence(cwd: string, entry: EvidenceEntry): void {
  try {
    const dir = join(cwd, '.forgelite')
    mkdirSync(dir, { recursive: true })
    writeFileSync(evidencePath(cwd), `${JSON.stringify(entry)}\n`, { flag: 'a' })
  } catch { /* evidence is an enhancement, never a blocker */ }
}

/** Load recent evidence entries (newest last), [] when none/unreadable. */
export function loadEvidence(cwd: string, limit = 20): EvidenceEntry[] {
  const p = evidencePath(cwd)
  if (!existsSync(p)) return []
  try {
    const lines = readFileSync(p, 'utf-8').split('\n').filter(Boolean)
    return lines.slice(-limit).map((l) => JSON.parse(l) as EvidenceEntry)
  } catch {
    return []
  }
}

/** Rank past evidence by keyword overlap with `request`; returns prompt text. */
export function relevantEvidenceContext(cwd: string, request: string, maxChars = 3000): string {
  const entries = loadEvidence(cwd)
  if (entries.length === 0) return ''
  const reqTokens = new Set(request.toLowerCase().match(/[a-z0-9_]{3,}/g) ?? [])
  const scored = entries
    .map((e) => {
      const hay = `${e.task} ${e.summary}`.toLowerCase()
      let score = 0
      for (const t of reqTokens) if (hay.includes(t)) score++
      return { e, score }
    })
    .filter((s) => s.score > 0)
    .sort((a, b) => b.score - a.score)
    .slice(0, 3)
  if (scored.length === 0) return ''
  let used = 0
  const parts: string[] = []
  for (const { e } of scored) {
    if (used >= maxChars) break
    const chunk = e.summary.slice(0, maxChars - used)
    parts.push(chunk)
    used += chunk.length
  }
  return `# Past session evidence (may save you re-learning failures)\n${parts.join('\n\n')}`
}
