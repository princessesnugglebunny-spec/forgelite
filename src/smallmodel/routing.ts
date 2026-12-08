/**
 * Two-stage tool routing — category first, schemas second.
 *
 * Ported from smallcode's `src/tools/two_stage_router.js`. Advertising every
 * tool on every turn costs prompt tokens a small window cannot spare, and
 * invites a weak model to grab a write tool for a read-only question. Stage
 * one classifies the request into a category; stage two narrows the
 * advertised tools to that category (plus the category's always-on tools).
 *
 * The classifier is heuristic and deliberately conservative: anything
 * unrecognised is `general` (all tools), and callers may disable routing
 * entirely (`FORGELITE_NO_ROUTING=1` / config). `task` (subagents) is
 * always offered — delegating a search is how a small model sheds context.
 */
import type { Tool } from '../tools/types.js'

export type TaskCategory =
  | 'read'
  | 'write'
  | 'search'
  | 'run'
  | 'plan'
  | 'code_intel'
  | 'general'

const CATEGORY_TOOLS: Record<TaskCategory, string[]> = {
  read: ['read_file', 'glob', 'grep'],
  write: ['read_file', 'edit_file', 'write_file', 'patch', 'grep', 'glob'],
  search: ['grep', 'glob', 'hybrid_search', 'read_file'],
  run: ['run_bash', 'read_file', 'grep', 'glob'],
  plan: ['read_file', 'grep', 'glob', 'hybrid_search', 'run_bash', 'exit_plan_mode'],
  code_intel: ['grep', 'glob', 'read_file', 'hybrid_search'],
  general: [],
}

/** Tools offered in every category regardless of classification. */
const ALWAYS_TOOLS = new Set(['task'])

/**
 * Core set advertised on very small windows (≤8k) even for `general`
 * requests: the tools a coding turn almost always needs, nothing else.
 * Contract/bone/hybrid tools stay reachable via their categories on
 * larger windows — at 4k context their schemas would eat the window.
 */
export const CORE_TOOL_NAMES = new Set([
  'read_file', 'edit_file', 'write_file', 'patch', 'run_bash', 'grep', 'glob', 'task', 'exit_plan_mode',
])

const CODE_INTEL_RE = /\b(how does|how do|where is|where are|who calls|what calls|callers? of|inherit\w*|explain|definition of|meaning of)\b/i
const PLAN_RE = /\b(plan|design|approach|strategy|break (?:this|it) down|steps? to|roadmap)\b/i
const RUN_RE = /\b(run|execute|test|build|compile|install|start the|launch)\b/i
const SEARCH_RE = /\b(search|find|locate|grep|look for|where.*defined)\b/i
const WRITE_RE = /\b(fix|edit|change|update|refactor|rewrite|add|create|implement|modify|rename|delete|remove)\b/i
const READ_RE = /\b(read|show|open|cat|view|print|display|list)\b/i

/** Classify a user request into a routing category. Pure and total. */
export function classifyTask(text: string): TaskCategory {
  const t = text.trim()
  if (!t) return 'general'
  // Code-intel before search/read: "how does X work" wants symbols, not writes.
  if (CODE_INTEL_RE.test(t)) return 'code_intel'
  if (PLAN_RE.test(t) && !WRITE_RE.test(t)) return 'plan'
  if (RUN_RE.test(t) && !WRITE_RE.test(t)) return 'run'
  if (SEARCH_RE.test(t) && !WRITE_RE.test(t)) return 'search'
  if (WRITE_RE.test(t)) return 'write'
  if (READ_RE.test(t)) return 'read'
  return 'general'
}

/**
 * Narrow `tools` to `category`. `general` returns the input untouched, as
 * does any category whose tool list would empty the set (an unrecognised
 * tool universe must never leave the model tool-less mid-task).
 */
export function toolsForCategory(
  category: TaskCategory,
  tools: Tool[],
  opts: { smallWindow?: boolean } = {},
): Tool[] {
  if (category === 'general') {
    if (opts.smallWindow) {
      const core = tools.filter((t) => CORE_TOOL_NAMES.has(t.name))
      return core.length > 0 ? core : tools
    }
    return tools
  }
  const wanted = new Set([...(CATEGORY_TOOLS[category] ?? []), ...ALWAYS_TOOLS])
  const narrowed = tools.filter((t) => wanted.has(t.name))
  return narrowed.length > 0 ? narrowed : tools
}

/** True when routing is enabled for this environment (default on). */
export function routingEnabled(): boolean {
  return process.env.FORGELITE_NO_ROUTING !== '1' && process.env.FORGELITE_ROUTING !== 'false'
}
