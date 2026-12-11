/**
 * Intent pre-compiler — vague-verb gate, macro expansion, Task IR.
 *
 * Runs locally (zero LLM tokens) before the first model call:
 *  1. expands shorthand macros (`!strict`, `@scope:auth`, `/no-deps`) from
 *     `macros.json` or the built-in defaults into explicit constraints,
 *  2. flags unanchored vague verbs ("fix", "improve", "clean up") that lack a
 *     target file, symbol, metric or failure symptom,
 *  3. grounds domain terms through the offline lexicon,
 *  4. compiles the validated intent into a terse Task IR and a 3–5 line
 *     Intent & Acceptance Contract for the human.
 *
 * It never writes files and never calls a model. `preflightIntent` is total:
 * a missing lexicon/macros file or an unreadable repo degrades to a plain IR.
 */
import { existsSync, readFileSync } from 'fs'
import { join } from 'path'
import { detectBootstrap } from './bootstrap.js'
import { loadLexicon, matchLexicon, type LexiconMatch } from './lexicon.js'
import type { TaskIR } from './schemas.js'

/** Verbs that drift without a concrete anchor. */
export const VAGUE_VERBS = [
  'fix', 'improve', 'optimize', 'clean up', 'cleanup', 'update', 'enhance',
  'make it better', 'refactor', 'polish', 'tweak',
] as const

/** Words that anchor a vague verb to a symptom even without a path. */
const SYMPTOM_RE = /\b(error|errors|fail|fails|failing|failed|crash(?:es|ed)?|exception|traceback|timeout|bug|broken|regression|slow|leak|wrong|incorrect)\b/i
/** A concrete target: a path, a backticked token, a symbol call, or a line. */
const TARGET_RE = /(`[^`]+`|\b[\w.-]+\/[\w./-]+|\b[\w-]+\.(?:ts|tsx|js|jsx|py|go|rs|rb|java|c|h|cpp|cs|php|md|json|toml|yaml|yml)\b|\b[A-Za-z_]\w*\(\)|\bline \d+)/

/** Built-in macro defaults; `macros.json` entries override them. */
const DEFAULT_MACROS: Record<string, string> = {
  '!strict': 'Strict mode: verify with tests and typecheck before claiming done.',
  '!plan-only': 'Plan only: do not edit files; propose the plan and wait for approval.',
  '!no-deps': 'Do not add or change dependencies.',
  '/no-deps': 'Do not add or change dependencies.',
}
const SCOPE_MACRO_RE = /@scope:([\w./-]+)/g

export interface IntentPreflight {
  ir: TaskIR
  /** 3–5 line contract to show the human, when the task is non-trivial. */
  contract: string | null
  /** Bounded questions: non-empty when clarification should precede execution. */
  questions: string[]
}

/** Load `macros.json` for `cwd`, merged over the built-in defaults. */
export function loadMacros(cwd: string): Record<string, string> {
  const path = join(cwd, 'macros.json')
  if (!existsSync(path)) return { ...DEFAULT_MACROS }
  try {
    const raw = JSON.parse(readFileSync(path, 'utf-8')) as unknown
    if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
      const out: Record<string, string> = { ...DEFAULT_MACROS }
      for (const [k, v] of Object.entries(raw)) if (typeof v === 'string') out[k] = v
      return out
    }
  } catch { /* malformed macros file: defaults still work */ }
  return { ...DEFAULT_MACROS }
}

/** Expand shorthand tags in `text`. Returns the cleaned text + constraints. */
export function expandMacros(
  text: string,
  macros: Record<string, string>,
): { text: string; constraints: string[]; scopes: string[] } {
  let out = text
  const constraints: string[] = []
  const scopes: string[] = []
  for (const [tag, expansion] of Object.entries(macros)) {
    if (!out.includes(tag)) continue
    out = out.split(tag).join(' ')
    constraints.push(expansion)
  }
  out = out.replace(SCOPE_MACRO_RE, (_m, scope: string) => {
    scopes.push(scope)
    return ' '
  })
  return { text: out.replace(/\s+/g, ' ').trim(), constraints, scopes }
}

/** Vague verbs present in `text`. */
export function vagueVerbs(text: string): string[] {
  const lower = text.toLowerCase()
  return VAGUE_VERBS.filter((v) => lower.includes(v))
}

/** True when `text` carries a concrete target or failure symptom. */
export function hasAnchor(text: string): boolean {
  return TARGET_RE.test(text) || SYMPTOM_RE.test(text)
}

/** Paths mentioned in the text that exist under `cwd`. */
function existingPaths(text: string, cwd: string): string[] {
  const candidates = text.match(/[\w./-]+\.[\w]+/g) ?? []
  return candidates.filter((p) => existsSync(join(cwd, p)))
}

/** Words that make a task high-risk regardless of vagueness. */
const HIGH_RISK_RE = /\b(delete|drop|migrat\w*|reset --hard|deploy|publish|push|release|rm -rf|truncate|rotate)\b/i

/**
 * Compile the request into a Task IR + contract + bounded questions.
 * Pure with respect to the repo (reads lexicon/macros/project markers only).
 */
export function preflightIntent(request: string, cwd: string = process.cwd()): IntentPreflight {
  const macros = loadMacros(cwd)
  const { text, constraints, scopes } = expandMacros(request, macros)

  let lexiconMatches: LexiconMatch[] = []
  let ambiguous: Array<{ term: string; options: string[] }> = []
  try {
    const terms = loadLexicon(cwd)
    const paths = existingPaths(text, cwd)
    const result = matchLexicon(terms, text, [...paths, ...scopes])
    lexiconMatches = result.matched
    ambiguous = result.ambiguous
  } catch { /* malformed lexicon: grounding skipped, task still runs */ }

  const vague = vagueVerbs(text)
  const anchored = hasAnchor(text)
  const needsClarification = ambiguous.length > 0 || (vague.length > 0 && !anchored)

  const boot = detectBootstrap(cwd)
  const verification: string[] = []
  if (boot.testCommand) verification.push(boot.testCommand)
  if (existsSync(join(cwd, 'tsconfig.json'))) verification.push('npx tsc --noEmit')

  const scope = scopes.length > 0 ? scopes : existingPaths(text, cwd)
  const outOfScope = constraints.some((c) => /dependenc/i.test(c)) ? ['dependency manifest changes'] : []
  const risk: TaskIR['risk'] = needsClarification
    ? 'high'
    : HIGH_RISK_RE.test(text) || vague.length > 0
      ? 'medium'
      : 'low'

  const ir: TaskIR = {
    objective: text.split('\n')[0].slice(0, 200),
    scope: scope.length > 0 ? scope : ['.'],
    out_of_scope: outOfScope,
    lexicon: lexiconMatches.map((m) => ({ term: m.term, means: m.means, does_not_mean: m.doesNotMean })),
    verification,
    risk,
  }

  const questions: string[] = []
  if (ambiguous.length > 0) {
    const a = ambiguous[0]
    questions.push(
      `"${a.term}" has ${a.options.length} possible meanings here: ${a.options.map((o, i) => `${i + 1}) ${o}`).join('  ')}. Which one?`,
    )
  }
  if (vague.length > 0 && !anchored) {
    questions.push(
      `"${vague[0]}" has no target yet. Point me at one: 1) the file or symbol, 2) the failing output or test, 3) the desired behaviour in one line.`,
    )
  }

  const contract = risk === 'low'
    ? null
    : [
        `Objective: ${ir.objective}`,
        `Scope: ${ir.scope.join(', ')}${ir.out_of_scope.length ? ` (not: ${ir.out_of_scope.join(', ')})` : ''}`,
        `Assumptions: ${lexiconMatches.length ? lexiconMatches.map((m) => `${m.term} = ${m.means}`).join('; ') : 'none beyond the request text'}`,
        `Verify: ${verification.length ? verification.join(' && ') : 'manual review'}`,
      ].join('\n')

  return { ir, contract, questions }
}
