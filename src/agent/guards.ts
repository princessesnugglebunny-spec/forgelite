/**
 * Agent-loop guards — shed/read/plan guards, tool-call repair, repeat gates.
 *
 * Extracted from loop.ts (which keeps only runAgent + its options) so each
 * file stays reviewable. Behaviour is unchanged: same functions, same
 * messages, now imported by the loop. shedOldToolResults is re-exported
 * from loop.ts for existing callers/tests.
 */
import { existsSync, statSync } from 'fs'
import { confinePath } from '../tools/paths.js'
import { getTool, toolsForMode } from '../tools/registry.js'
import { isReadOnlyCommand, type PermissionMode } from '../permissions/policy.js'
import { bashWriteTargets } from './bashWrites.js'
import { estimateHistoryTokens, estimateTokens } from './compact.js'
import { resolveToolName, normalizeToolInput } from './normalize.js'
import type { ForgeLiteMessage, ToolRepair, ToolUse } from './types.js'

const ELIDED_RESULT =
  '[Output removed to free up context. Re-run the tool (e.g. read_file with offset/limit) if you still need it.]'

/**
 * Drop the bodies of the oldest tool results until the prompt fits `limit`
 * tokens. Auto-compact only runs between user turns, so a run that reads
 * several big files would otherwise overflow mid-turn. The newest message is
 * never touched — it is what the model is answering right now. Returns how
 * many results were elided.
 */
export function shedOldToolResults(history: ForgeLiteMessage[], systemTokens: number, limit: number): number {
  let est = systemTokens + estimateHistoryTokens(history)
  let shed = 0
  for (let i = 0; i < history.length - 1 && est > limit; i++) {
    const m = history[i]
    if (m.role !== 'user' || !Array.isArray(m.content)) continue
    for (const b of m.content) {
      if (b.type !== 'tool_result' || b.content === ELIDED_RESULT || b.content.length <= ELIDED_RESULT.length * 2) continue
      est -= estimateTokens(b.content) - estimateTokens(ELIDED_RESULT)
      b.content = ELIDED_RESULT
      shed++
      if (est <= limit) break
    }
  }
  return shed
}

/**
 * Fingerprint of a file's state on disk — mtime and size. Cheap enough to take
 * on every read and every guard check, and precise enough for the one question
 * being asked: is this still the file the model looked at? Null means gone or
 * unreadable, which never compares equal to a real stamp.
 */
export function fileStamp(abs: string): string | null {
  try {
    const st = statSync(abs)
    return `${st.mtimeMs}:${st.size}`
  } catch {
    return null
  }
}

/**
 * Harness-enforced read-before-write. The system prompt asks the model to read
 * a file before editing it, but weak local models ignore prose invariants — so
 * we enforce it mechanically. `seen` maps canonical paths the model has read
 * (or written) this run to the file's stamp at that moment. Returns an
 * actionable error string to block the call, or null to allow it.
 *
 * - edit_file always targets an existing file → requires a prior read.
 * - write_file creating a NEW file is allowed (nothing to read); overwriting an
 *   existing file requires a prior read.
 * - A path the model HAS read, whose stamp has since moved, is stale: a command
 *   it ran, a formatter, or the user rewrote the file after it looked. Editing
 *   from a stale copy silently reverts whatever landed in between, so the call
 *   is blocked and the model is sent back to re-read. This is the case the
 *   path-only version of this guard used to wave straight through.
 * Path/confinement problems are left to the tool handler to report.
 */
export function readGuard(name: string, input: unknown, seen: Map<string, string>): string | null {
  if (name === 'run_bash') return bashGuard(input, seen)
  if (name !== 'edit_file' && name !== 'write_file' && name !== 'patch') return null
  const p = (input as { path?: unknown }).path
  if (typeof p !== 'string' || !p) return null
  let abs: string
  try { abs = confinePath(p) } catch { return null }
  const verb = name === 'write_file' ? 'overwrite' : 'edit'

  const stamp = seen.get(abs)
  if (stamp === undefined) {
    if (name === 'write_file' && !existsSync(abs)) return null
    return `I won't ${verb} ${p} without seeing it first — I don't want to clobber something. Read it with read_file, then retry the ${name}.`
  }

  const now = fileStamp(abs)
  // Vanished since the read — that's the handler's error to report, not ours.
  if (now === null || now === stamp) return null
  return (
    `${p} changed on disk after you read it — a command you ran, a formatter, or the user ` +
    `rewrote it — so the copy you're working from is stale and this ${name} would revert ` +
    `whatever landed in between. Nothing was written. Read it again, then redo the ${verb} ` +
    `against what's actually there now.`
  )
}

/**
 * The same guard for run_bash. A heredoc or `sed -i` writes the file just as
 * edit_file would, but names no `path` argument, so without this the model can
 * clobber a file it never read by routing around the tool that checks.
 *
 * Only paths the command plainly truncates are considered, and only when they
 * already exist inside the project — creating a file is allowed here exactly as
 * it is for write_file. Anything unparseable is waved through: this narrows the
 * hole, it does not seal it, and blocking a legitimate command would cost more
 * than the writes it still misses.
 */
export function bashGuard(input: unknown, seen: Map<string, string>): string | null {
  const cmd = (input as { command?: unknown }).command
  if (typeof cmd !== 'string' || !cmd) return null
  for (const raw of bashWriteTargets(cmd)) {
    let abs: string
    try {
      abs = confinePath(raw)
    } catch {
      continue // outside the project, or not a path at all — not this guard's business
    }
    if (!existsSync(abs)) continue

    const stamp = seen.get(abs)
    if (stamp === undefined) {
      return (
        `This command would overwrite ${raw}, and you haven't read it — I don't want to clobber ` +
        `something unseen. Nothing ran. Read it with read_file first, or make the change with ` +
        `edit_file, which matches on the existing text instead of replacing the whole file.`
      )
    }
    const now = fileStamp(abs)
    if (now !== null && now !== stamp) {
      return (
        `${raw} changed on disk after you read it, so this command would overwrite it from a ` +
        `stale copy and revert whatever landed in between. Nothing ran. Read it again, then redo ` +
        `the change against what's actually there now.`
      )
    }
  }
  return null
}

/**
 * The tools plan mode advertises — the set planGuard holds the model to.
 *
 * Computed per call rather than once at import: MCP servers connect after this
 * module loads, so a set frozen here would refuse every server tool in plan
 * mode, including the ones whose server declared itself read-only.
 */
export function planTools(): Set<string> {
  return new Set(toolsForMode('plan').map((t) => t.name))
}

/**
 * Harness-enforced plan mode, the mechanical twin of the prompt's "READ-ONLY".
 *
 * Withholding the write tools from the schema stops most of this, but a small
 * model that has seen `edit_file` earlier in the transcript will call it anyway,
 * and a model asked not to write will still reach for `run_bash` to do it. So
 * the boundary is enforced here rather than trusted to the prompt: a mutating
 * call in plan mode never reaches the tool handler, and the model is told what
 * to do instead of being left to guess from a bare refusal.
 *
 * Returns an actionable error string to block the call, or null to allow it.
 */
export function planGuard(name: string, input: unknown, mode: PermissionMode): string | null {
  if (mode !== 'plan') return null
  if (!planTools().has(name)) {
    return (
      `You're in plan mode, which is read-only, so ${name} did not run and nothing changed. ` +
      `Finish researching with read_file, grep, glob and read-only run_bash commands, then ` +
      `call exit_plan_mode with your plan. The user approves it before any of it happens.`
    )
  }
  if (name === 'run_bash') {
    const command = (input as { command?: unknown }).command
    if (typeof command === 'string' && !isReadOnlyCommand(command)) {
      return (
        `You're in plan mode, so only commands that report can run — this one was refused ` +
        `and nothing happened. Use ls, cat, grep, git status/log/diff and the like (one ` +
        `command at a time, no pipes or &&). Anything that builds, installs, writes or ` +
        `deletes belongs in the plan you hand to exit_plan_mode, not in this turn.`
      )
    }
  }
  return null
}

/**
 * Repair a turn's tool calls in place, before anything else looks at them.
 *
 * A small model usually gets the intent right and the spelling wrong: it calls
 * `readFile`, passes `file_path`, sends `"20"` where a number is declared, or
 * wraps the arguments in a `{name, arguments}` envelope. Left alone each of
 * those burns a full round trip — a rejected call, an error, a retry — which on
 * a small context window is the difference between finishing and running out of
 * room. Repairing here means the corrected call is what the UI shows, what
 * loop-detection compares, and what gets persisted to history, so the model
 * never re-reads its own mistake and learns it back.
 *
 * Returns what it had to fix, per call. The loop emits that as telemetry: the
 * repair tables in normalize.ts are guesswork until something counts which
 * repairs actually fire, for which model, on which tool.
 */
export function repairToolUses(tool_uses: ToolUse[], toolNames: string[]): ToolRepair[] {
  const out: ToolRepair[] = []
  for (const use of tool_uses) {
    const repairs: string[] = []
    const resolved = resolveToolName(use.name, toolNames)
    if (resolved && resolved !== use.name) repairs.push(`name: ${use.name} → ${resolved}`)
    if (resolved) use.name = resolved
    const tool = getTool(use.name)
    if (tool) {
      const normalized = normalizeToolInput(tool.input_schema, use.input)
      use.input = normalized.input
      repairs.push(...normalized.repairs)
    }
    if (repairs.length > 0) out.push({ tool_use_id: use.id, name: use.name, repairs })
  }
  return out
}

/**
 * Stable, bounded identity for "this exact call" — the tool plus its arguments,
 * hashed so a call carrying a whole file body doesn't sit in a Map key.
 */
export function callKey(name: string, input: unknown): string {
  const s = `${name}:${JSON.stringify(input ?? {})}`
  let hash = 2166136261
  for (let i = 0; i < s.length; i++) {
    hash ^= s.charCodeAt(i)
    hash = Math.imul(hash, 16777619)
  }
  return `${name}#${(hash >>> 0).toString(36)}`
}

/**
 * Appended to the SECOND identical failure of a call.
 *
 * The stream-repetition and identical-turn guards only catch a model repeating
 * itself back to back. The failure that actually eats a run alternates:
 * edit_file fails → read_file → the same edit_file fails → read_file, forever,
 * with no two consecutive turns alike. Handing back the same error string each
 * time is what sustains it — the model has already demonstrated it doesn't know
 * what to do with those words. So the wording changes and names a different
 * action.
 */
export function escalation(name: string): string {
  return (
    `\n\nThis is the second time this exact ${name} call has failed with this same error. ` +
    `Sending it again will fail the same way. Change something: re-read the file to see what ` +
    `is actually there now, match on different text, use a different tool, or tell the user ` +
    `what is blocking you.`
  )
}

/** Handed back instead of running a call that has already failed twice. */
export function refusal(name: string): string {
  return (
    `This exact ${name} call has already failed twice, so I did not run it a third time — ` +
    `nothing happened. Repeating it will not start working. Do something different: gather ` +
    `the information you're missing with read_file or grep, take another approach, or stop ` +
    `and tell the user what you're stuck on.`
  )
}

// Tools whose payload carries a large free-text field (file body / edit text).
// These are the ones a weak local model mangles or gets cut off mid-write.
const BIG_WRITE_TOOLS = new Set(['write_file', 'edit_file'])

/**
 * Guidance handed back when a big-write call can't run because its response was
 * cut off (token cap) or mangled mid-write. Steers the model to split the work
 * instead of re-emitting the same oversized call — which it otherwise loops on.
 */
export function splitWriteHint(name: string, cause: 'truncated' | 'garbled'): string {
  const lead =
    cause === 'truncated'
      ? `Your response was cut off at the output token limit, so this ${name} call is incomplete and was NOT run.`
      : `Your ${name} call arrived with missing or garbled arguments — usually the response was cut off or mangled while writing a large value. It was NOT run.`
  return (
    `${lead} Do not resend the whole file in one call. Instead create the file ` +
    `with write_file containing only the first portion, then append the rest ` +
    `with successive edit_file calls. Keep each call small.`
  )
}

/**
 * After envelope-unwrapping, a big-write call that is still missing its key
 * fields (no `path`, or write_file with no string `content`) is almost never a
 * genuine shape mistake — it's a truncated/mangled write. Detect it so we can
 * steer the model to split the work rather than emit a bare "path Required",
 * which just makes it retry the same oversized call.
 */
export function looksTruncatedWrite(name: string, input: Record<string, unknown>): boolean {
  if (!BIG_WRITE_TOOLS.has(name)) return false
  if (typeof input.path !== 'string' || !input.path) return true
  if (name === 'write_file' && typeof input.content !== 'string') return true
  return false
}

/**
 * Record a path the model now knows the current state of (read or wrote), along
 * with the stamp it had at that moment — which is what later makes a stale edit
 * detectable. Called only after a successful call, so a failed read never counts
 * as having seen the file.
 */
export function markSeen(name: string, input: unknown, seen: Map<string, string>): void {
  // A shell write the guard let through leaves the model knowing that file's
  // contents, and moves its stamp — without recording it, the next write to the
  // same file reads as stale and blocks on work the model itself just did.
  if (name === 'run_bash') {
    const cmd = (input as { command?: unknown }).command
    if (typeof cmd !== 'string' || !cmd) return
    for (const raw of bashWriteTargets(cmd)) {
      try {
        const abs = confinePath(raw)
        const stamp = fileStamp(abs)
        if (stamp !== null) seen.set(abs, stamp)
      } catch { /* not a path we can resolve; nothing to record */ }
    }
    return
  }
  if (name !== 'read_file' && name !== 'edit_file' && name !== 'write_file' && name !== 'patch') return
  const p = (input as { path?: unknown }).path
  if (typeof p !== 'string' || !p) return
  try {
    const abs = confinePath(p)
    const stamp = fileStamp(abs)
    if (stamp !== null) seen.set(abs, stamp)
  } catch { /* confinement error surfaced by tool */ }
}



/** The user's request, cut to a size that can be quoted back in a nudge. */
export function requestExcerpt(text: string, max = 600): string {
  const t = text.trim()
  return t.length <= max ? t : `${t.slice(0, max)}…`
}

/**
 * Append `text` to the last message, which must be a user one, as a new
 * message object — earlier entries may be shared with the caller's history.
 * A string prompt gets it as a new paragraph; a tool_result list gets it on
 * the last result, the same way steering rides along (see takeSteering).
 */
export function appendToLastUser(history: ForgeLiteMessage[], text: string): void {
  const i = history.length - 1
  const last = history[i]
  if (typeof last.content === 'string') {
    history[i] = { ...last, content: `${last.content}\n\n${text}` }
    return
  }
  const blocks = [...last.content]
  for (let j = blocks.length - 1; j >= 0; j--) {
    const b = blocks[j]
    if (b.type === 'tool_result') {
      blocks[j] = { ...b, content: `${b.content}\n\n${text}` }
      history[i] = { ...last, content: blocks }
      return
    }
  }
  history[i] = { ...last, content: [...blocks, { type: 'text', text }] }
}

// Loop limits, shared with loop.ts (single source of truth).
// Real tasks (read, edit, run tests, fix, re-run) routinely need more than a few
// dozen tool calls; 25 cut ordinary multi-file work off mid-task. Override with
// `maxTurns` in config.json, or --max-turns in headless mode.
export const MAX_TURNS = 100
export const REPEAT_TAIL = 120
export const REPEAT_KILL = 4
// Max times to ask the model to re-emit a leaked text tool call via the native
// interface before giving up and ending the turn.
export const MAX_LEAK_NUDGES = 2
// Times to send the model back when its output cap ran out before it produced
// an answer or a tool call — typically a reasoning model spending the whole
// budget on thinking. Bounded so a model that always over-thinks still exits.
export const MAX_TRUNCATION_NUDGES = 2
// How many times one byte-identical call may fail before the harness stops
// running it. 1st failure: the plain error. 2nd: the error plus an escalation
// that names a different action. 3rd: refused without ever reaching the tool.
export const MAX_IDENTICAL_FAILURES = 2
// How many times a Stop hook may send the model back to work before the turn
// ends anyway. A gate the model cannot satisfy must not cost the whole run.
export const MAX_STOP_NUDGES = 2
// The same ceiling for the decision box, and deliberately lower. A Stop hook is
// the user's own rule and is right by definition; the judge is a second model's
// opinion and is sometimes wrong. One push-back catches the "edited one of
// three call sites and declared victory" case; a second mostly means the judge
// will never be satisfied, and arguing with it costs the user the run.
export const MAX_JUDGE_NUDGES = 1
// Prompt share we try to stay under, leaving room for the reply. Over it,
// Ollama silently cuts the front of the prompt and the model returns nothing.
export const CTX_FILL_LIMIT = 0.85
