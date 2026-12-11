/**
 * Permission policy: a persistent rule store plus the mode that decides how
 * much gets asked at all.
 *
 * Rules live in two files, both `{ rules: [{ tool, pattern }] }`:
 *   <cwd>/.forgelite/permissions.json   project scope — where "always" writes
 *   ~/.forgelite/permissions.json       user scope — applies in every project
 * Both are read on every call; the project file is written by default because a
 * rule's subject is usually project-relative. A path pattern like "src/index.ts"
 * saved globally would auto-allow that path in *every* repo you ever open, which
 * is not what anyone means by "don't ask again".
 *
 * `pattern` is a glob matched against a per-tool "subject" string:
 *   run_bash                 → the command
 *   read/write/edit_file     → the path
 *   grep/glob                → the search root path
 *
 * On a tool call we first consult stored rules; a match auto-allows without
 * prompting. Otherwise we ask the user. If they answer 'always' we persist both
 * the exact subject and a generalized glob, so neither the same call nor a close
 * variant is asked again. This makes the "persists as a Tool(pattern) rule"
 * promise in the system prompt true. Globs (e.g. "npm test *") can also be added
 * by hand-editing the JSON file.
 *
 * A wildcard rule never spans a command boundary ("npm test && rm -rf ~"): see
 * ruleAllows(). A compound command is instead split into its parts, and runs
 * only when every part is allowed on its own — by a rule, or because it only
 * reads inside the project (see commandAllowed()). "Always" persists one rule
 * per part, so approving `cd x && npm test | tail` remembers `npm test *`, not
 * the whole line.
 *
 * On top of the rules sits the permission MODE (shift+tab in the UI), which can
 * widen or narrow the whole gate: `plan` makes the session read-only, `default`
 * consults the rules, `acceptEdits` stops asking about file writes, and `bypass`
 * stops asking about anything.
 */
import { readFileSync, writeFileSync, mkdirSync, existsSync, renameSync } from 'fs'
import { join, resolve, relative, isAbsolute } from 'path'
import { homedir } from 'os'
import { settingsAllowRules, settingsDenyRules } from '../settings.js'
import { isProjectTrusted, trustProject } from '../trust.js'
import {
  commandAllowed,
  generalizeCommand,
  globToRegExp,
  isReadOnlyCommand,
  partsToRemember,
  ruleAllows,
} from './commandSafety.js'

// Re-exported so `permissions/policy.js` remains the single import site for
// callers (agent loop, tests) after the command-safety split.
export {
  hasUnquotedShellOperator,
  splitCommand,
  commandAllowed,
  generalizeCommand,
  isReadOnlyCommand,
  globToRegExp,
  ruleAllows,
} from './commandSafety.js'


export type Decision = 'allow' | 'deny'
export type AskAnswer = 'yes' | 'no' | 'always'

export interface Rule {
  tool: string
  pattern: string
}

export type AskFn = (toolName: string, input: unknown) => Promise<AskAnswer>

export interface PermissionContext {
  ask: AskFn
  /**
   * The mode in force for this call. Passed per-call rather than stored,
   * because approving a plan changes it mid-run: the loop rebuilds the context
   * each time so a call is never judged against a stale mode.
   */
  mode?: PermissionMode
}

/**
 * How much the harness asks before acting.
 *
 * - `default`    — stored rules auto-allow; anything else prompts.
 * - `plan`       — read-only. Nothing may be written or run outside the
 *                  read-only command set; the agent researches and proposes a
 *                  plan via exit_plan_mode, which the user approves to leave.
 * - `acceptEdits`— file writes inside the workspace stop prompting; commands
 *                  still do, because a command can reach outside it.
 * - `bypass`     — nothing prompts. For a sandbox or a throwaway tree.
 */
export type PermissionMode = 'default' | 'plan' | 'acceptEdits' | 'bypass'

/** Cycle order for shift+tab. `default` is first so the cycle returns to it. */
export const PERMISSION_MODES: PermissionMode[] = ['default', 'plan', 'acceptEdits', 'bypass']

export const MODE_LABEL: Record<PermissionMode, string> = {
  default: 'normal',
  plan: 'plan mode',
  acceptEdits: 'auto-accept edits',
  bypass: 'bypass permissions',
}

/** One-line explanation shown when the mode changes. */
export const MODE_HINT: Record<PermissionMode, string> = {
  default: 'asks before writing files or running commands',
  plan: 'read-only — researches and proposes a plan for you to approve',
  acceptEdits: 'writes files without asking · commands still prompt',
  bypass: 'runs everything without asking — be sure about this tree',
}

export function nextMode(mode: PermissionMode): PermissionMode {
  const i = PERMISSION_MODES.indexOf(mode)
  return PERMISSION_MODES[(i + 1) % PERMISSION_MODES.length]
}

/** Where an "always" answer is persisted. */
export type RuleScope = 'project' | 'user'

const USER_RULES_DIR = join(homedir(), '.forgelite')

/**
 * Resolved lazily rather than at module load: the project scope follows the
 * working directory, and reading it once at import would pin it to whatever
 * directory the process happened to start in.
 */
function rulesDir(scope: RuleScope): string {
  return scope === 'user' ? USER_RULES_DIR : join(process.cwd(), '.forgelite')
}

function rulesPath(scope: RuleScope): string {
  return join(rulesDir(scope), 'permissions.json')
}

function readRulesFile(path: string): Rule[] {
  if (!existsSync(path)) return []
  try {
    const data = JSON.parse(readFileSync(path, 'utf-8')) as { rules?: Rule[] }
    return Array.isArray(data.rules) ? data.rules.filter((r) => r && r.tool && r.pattern) : []
  } catch {
    return []
  }
}

/**
 * "Always" answers given in a folder that is not trusted, keyed by cwd. They
 * cannot go in the project file — an untrusted project file is never read, so
 * the approval would vanish — and they must not go user-wide either.
 */
const sessionRules = new Map<string, Rule[]>()

/**
 * Rules stored in one scope. The project file is checked in like settings.json,
 * so it only counts once the folder is trusted (see trust.ts).
 */
export function loadScopedRules(scope: RuleScope): Rule[] {
  if (scope === 'project' && !isProjectTrusted()) return sessionRules.get(process.cwd()) ?? []
  return readRulesFile(rulesPath(scope))
}

/**
 * Every rule in force here: the project's own, then the user-wide ones, then
 * whatever `permissions.allow` in the settings files declares. Order is
 * presentation-only — a call is allowed if any rule matches.
 *
 * Settings rules are read-only from the store's point of view: "always" never
 * writes into settings.json, because that file is checked in and an approval is
 * a record of what *you* agreed to on *this* machine.
 */
export function loadRules(): Rule[] {
  return [...loadScopedRules('project'), ...loadScopedRules('user'), ...settingsAllowRules()]
}

function saveRules(scope: RuleScope, rules: Rule[]): void {
  const dir = rulesDir(scope)
  mkdirSync(dir, { recursive: true })
  // Write to a temp file then rename — atomic swap so a crash mid-write can't
  // corrupt the rule file.
  const path = rulesPath(scope)
  const tmp = path + '.tmp'
  writeFileSync(tmp, JSON.stringify({ rules }, null, 2), 'utf-8')
  renameSync(tmp, path)
}

export function addRule(tool: string, pattern: string, scope: RuleScope = 'project'): void {
  addRules(tool, [pattern], scope)
}

/**
 * Persist several patterns for one tool in a single load/save cycle.
 *
 * Deduplication is against the target scope only. A pattern already granted
 * user-wide is not re-written into the project file, so the check below also
 * consults the merged view.
 */
export function addRules(tool: string, patterns: string[], scope: RuleScope = 'project'): void {
  const existing = loadRules()
  const rules = loadScopedRules(scope)
  let changed = false
  for (const pattern of patterns) {
    if (existing.some((r) => r.tool === tool && r.pattern === pattern)) continue
    if (rules.some((r) => r.tool === tool && r.pattern === pattern)) continue
    rules.push({ tool, pattern })
    changed = true
  }
  if (!changed) return
  if (scope === 'project' && !isProjectTrusted()) {
    sessionRules.set(process.cwd(), rules)
    return
  }
  saveRules(scope, rules)
  // Our own write changes the hash trust is pinned to; re-pin it, or the next
  // start would ask whether to trust the rule you just approved.
  if (scope === 'project') trustProject()
}

/** Extract the string a rule pattern matches against for a given tool call. */
export function subjectFor(toolName: string, input: unknown): string {
  const obj = (input ?? {}) as Record<string, unknown>
  if (toolName === 'run_bash') return typeof obj.command === 'string' ? obj.command : ''
  if (typeof obj.path === 'string') return obj.path
  return ''
}

export function patternsToPersist(toolName: string, subject: string, rules: Rule[] = []): string[] {
  if (toolName !== 'run_bash') return [subject]
  return partsToRemember(subject, rules).flatMap((part: string) => {
    const glob = generalizeCommand(part)
    return glob === part ? [part] : [part, glob]
  })
}

export function widestPatterns(toolName: string, subject: string, rules: Rule[] = loadRules()): string[] {
  if (toolName !== 'run_bash') return subject ? [subject] : []
  return partsToRemember(subject, rules).map(generalizeCommand)
}

/** The prompt's wording for those rules, kept short enough for one line. */
export function describePatterns(patterns: string[]): string {
  const short = patterns.map((p) => (p.length > 48 ? p.slice(0, 47) + '…' : p))
  return short.length > 3 ? `${short.slice(0, 3).join(', ')} +${short.length - 3} more` : short.join(', ')
}

/** Single-pattern form, kept for callers that show one rule. */
export function widestPattern(toolName: string, subject: string): string {
  return describePatterns(widestPatterns(toolName, subject, []))
}

export function deniedBySettings(toolName: string, input: unknown): boolean {
  const subject = subjectFor(toolName, input)
  return settingsDenyRules().some((r) => ruleAllows(r, toolName, subject))
}

/**
 * Never prompt for these.
 *
 * The read-only three are obvious. `task` is here for a different reason: it
 * does nothing itself. Every tool the subagent reaches for passes through this
 * same gate with the same context, so a prompt on the delegation is a prompt for
 * a decision that has not been made yet — and then you get asked again for the
 * call that actually does something. In headless it was worse than noise: it
 * refused delegation outright while leaving the subagent's tools ungated anyway.
 */
const ALWAYS_ALLOW = new Set(['read_file', 'grep', 'glob', 'task'])

/** Tools that write to the workspace — what `acceptEdits` stops asking about. */
export const EDIT_TOOLS = new Set(['write_file', 'edit_file', 'patch'])

/**
 * Blast radius of one call:
 *  0 = reversible, local, read-only (reads, read-only commands, lints) —
 *      safe to auto-run;
 *  1 = reversible local write/state change inside the workspace (edits,
 *      contract bookkeeping) — auto-runnable in acceptEdits;
 *  2 = destructive, external (network), or unbounded (compilers spawning
 *      work, subagents, package installs, deletes, pushes) — always previewed
 *      and confirmed; never auto-approved by a mode short of bypass.
 */
export type BlastRadius = 0 | 1 | 2

/** Commands that destroy or rewrite state irreversibly. */
const DESTRUCTIVE_COMMAND_RE =
  /\b(rm|rmdir|unlink|shred|dd|mkfs\w*|truncate|chmod|chown)\b|git\s+(reset\s+--hard|clean\s+-\w*f|push\s+--force|filter-branch)|\bdrop\s+(table|database)\b/i

/** Commands that reach the network or install code. */
const NETWORK_COMMAND_RE =
  /\b(curl|wget|ssh|scp|sftp|rsync|nc|netcat|telnet)\b|\b(npm|pnpm|yarn|pip|pip3|uv|cargo|go|gem|brew)\s+(install|add|update|upgrade|publish|push)\b|git\s+(push|pull|fetch|clone)|docker\s+(push|pull|run)|kubectl\s+(apply|create|delete)|gh\s+\w+/i

/** Pure read-only tools that never need a prompt (plus the ALWAYS_ALLOW set). */
const READ_ONLY_TOOLS = new Set(['hybrid_search', 'contract_status', 'bone_check'])

/** Tools that only touch ForgeLite's own project state, not source files. */
const STATE_TOOLS = new Set([
  'contract_create', 'contract_assert_pass', 'contract_assert_fail', 'contract_assert_skip',
])

/**
 * Classify one call's blast radius. Total and deterministic: anything
 * unrecognised lands at tier 1 (asks like a normal write), never 0.
 */
export function blastRadius(toolName: string, input: unknown): BlastRadius {
  // A subagent runs arbitrary tools (each re-gated) and a compiler emits a
  // whole project: tier 2 regardless of their permissive defaults.
  if (toolName === 'task' || toolName === 'bone_compile') return 2
  if (ALWAYS_ALLOW.has(toolName) || READ_ONLY_TOOLS.has(toolName)) return 0
  if (toolName === 'run_bash') {
    const command = subjectFor(toolName, input)
    if (!command) return 2
    if (DESTRUCTIVE_COMMAND_RE.test(command)) return 2
    if (NETWORK_COMMAND_RE.test(command)) return 2
    return isReadOnlyCommand(command) ? 0 : 1
  }
  if (EDIT_TOOLS.has(toolName) || STATE_TOOLS.has(toolName)) return 1
  return 1
}

export async function check(
  toolName: string,
  input: unknown,
  ctx: PermissionContext,
): Promise<Decision> {
  const mode = ctx.mode ?? 'default'
  // Deny is checked before everything, bypass included. A project that writes
  // `"deny": ["run_bash(git push *)"]` means it in the sandbox too — otherwise
  // the rule would be one shift+tab away from doing nothing, which is worse
  // than not having it.
  const subject = subjectFor(toolName, input)
  if (deniedBySettings(toolName, input)) return 'deny'
  if (mode === 'bypass') return 'allow'
  if (ALWAYS_ALLOW.has(toolName)) return 'allow'
  // Blast-radius tiers: a mode may auto-approve reversible local reads and
  // in-workspace writes, never tier 2 (destructive/network/unbounded) short
  // of an explicit bypass or a stored rule the user actually approved.
  const radius = blastRadius(toolName, input)
  if (mode === 'acceptEdits' && radius <= 1 && (EDIT_TOOLS.has(toolName) || STATE_TOOLS.has(toolName))) {
    return 'allow'
  }

  const rules = loadRules()
  if (toolName === 'run_bash' ? commandAllowed(subject, rules) : rules.some((r) => ruleAllows(r, toolName, subject))) {
    return 'allow'
  }

  const answer = await ctx.ask(toolName, input)
  if (answer === 'no') return 'deny'
  if (answer === 'always') addRules(toolName, patternsToPersist(toolName, subject, rules))
  return 'allow'
}
