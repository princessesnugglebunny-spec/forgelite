/**
 * Thinking-budget control — cap hidden reasoning per call.
 *
 * Ported from smallcode's `src/model/thinking_budget.js`. Reasoning models
 * (Qwen3, DeepSeek-R1, GPT-5-class) can spend thousands of tokens thinking
 * about a trivial edit, and on a small local window that thinking is paid
 * for twice: once in latency, once in the output cap that then truncates
 * the actual tool call. The budget maps onto each wire protocol:
 * Anthropic `budget_tokens`, Ollama `think` off at zero, OpenAI-compatible
 * `reasoning_effort` low at small budgets. Oversize thinking blocks are
 * also truncated before they would enter history (ForgeLite already keeps
 * thinking out of history; this bounds what streams).
 */
import type { ModelProfile } from './profiles.js'

/** Env override for the thinking budget (tokens). Undefined when unset. */
export function thinkingBudgetOverride(
  env: Record<string, string | undefined> = process.env,
): number | undefined {
  if (env.FORGELITE_THINKING_DISABLE === 'true' || env.SMALLCODE_THINKING_DISABLE === 'true') return 0
  const raw = env.FORGELITE_THINKING_BUDGET ?? env.SMALLCODE_THINKING_BUDGET
  if (!raw) return undefined
  const n = Number(raw)
  return Number.isFinite(n) && n >= 0 ? Math.floor(n) : undefined
}

/**
 * Resolve the effective thinking budget for a profile: env override wins,
 * then the profile's own budget (-1 = uncapped for large models).
 */
export function resolveThinkingBudget(profile: ModelProfile): number {
  return thinkingBudgetOverride() ?? profile.thinkingBudget
}

/**
 * Map a token budget onto provider chat options. Returns fields to merge
 * into the existing ChatOptions: `think: false` disables Ollama thinking
 * entirely (budget 0); positive budgets ride the adapters' native knobs
 * via the extra `thinkingBudget` field, which each adapter translates.
 */
export function thinkingChatOptions(
  profile: ModelProfile,
): { think?: boolean; thinkingBudget?: number } {
  const budget = resolveThinkingBudget(profile)
  if (budget === 0) return { think: false }
  if (budget > 0) return { thinkingBudget: budget }
  return {}
}

/** Reasoning-model families whose wire knobs accept a thinking budget. */
export const REASONING_MODEL_RE = /(^|[/\-_])(o1|o3|o4|qwen3|qwq|deepseek-r|deepseek-v3-reason|claude-3-7|claude-4)/i

export interface ThinkingBudgetRequest {
  tokens: number
  baseUrl?: string
  model?: string
}

/**
 * Map a token budget onto a request body, provider by provider (ported from
 * smallcode): Anthropic `thinking.budget_tokens`, OpenAI/OpenRouter
 * `reasoning_effort` tiers, local llama.cpp/LM Studio
 * `chat_template_kwargs.enable_thinking`. Deliberately no-ops for
 * non-reasoning models and for Ollama/cloud shapes that would 400.
 * Mutates and returns `body`.
 */
export function applyThinkingBudget<T extends Record<string, unknown>>(
  body: T,
  req: ThinkingBudgetRequest,
): T {
  const model = req.model ?? ''
  if (!REASONING_MODEL_RE.test(model)) return body
  const tokens = req.tokens
  const baseUrl = req.baseUrl ?? ''
  const isAnthropic = /anthropic/i.test(baseUrl)
  const isLocal = /localhost|127\.0\.0\.1|0\.0\.0\.0|:8080|:1234|:11434|:9931/.test(baseUrl)
  const out = body as Record<string, unknown>
  if (isAnthropic) {
    out.thinking = tokens > 0
      ? { type: 'enabled', budget_tokens: tokens }
      : { type: 'disabled' }
    return body
  }
  if (tokens <= 0) {
    out.reasoning_effort = 'low'
    if (isLocal) out.chat_template_kwargs = { enable_thinking: false }
    return body
  }
  out.reasoning_effort = tokens <= 500 ? 'low' : tokens <= 3000 ? 'medium' : 'high'
  if (isLocal) {
    out.chat_template_kwargs = { enable_thinking: true, thinking_budget: tokens }
  }
  return body
}

/** Truncate an oversize thinking block before it is shown or stored. */
export function capThinking(text: string, budgetTokens: number): string {
  if (budgetTokens <= 0) return ''
  const maxChars = budgetTokens * 4
  return text.length <= maxChars ? text : `${text.slice(0, maxChars)}…`
}
