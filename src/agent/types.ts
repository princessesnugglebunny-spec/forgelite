import type { FileDiff } from '../diff.js'
import type { PermissionMode, PermissionContext } from '../permissions/policy.js'
import type { HookBus } from '../hooks/bus.js'
import type { Tool } from '../tools/types.js'

export interface TextBlock {
  type: 'text'
  text: string
}

export interface ToolUse {
  type: 'tool_use'
  id: string
  name: string
  input: Record<string, unknown>
}

export interface ToolResultBlock {
  type: 'tool_result'
  tool_use_id: string
  content: string
  is_error?: boolean
  /** Base64 images produced by the tool; surfaced to the model as a user message. */
  images?: string[]
  /** File change to render. Display-only; the provider adapters ignore it. */
  diff?: FileDiff
}

export type ContentBlock = TextBlock | ToolUse | ToolResultBlock

export interface ForgeLiteMessage {
  role: 'user' | 'assistant' | 'system'
  content: string | ContentBlock[]
  /** Base64-encoded images attached to a user message (vision models). */
  images?: string[]
}

export type StopReason = 'end_turn' | 'tool_use'

/**
 * What the harness had to fix about one tool call before it could run — a name
 * resolved, keys renamed onto declared fields, values coerced, an envelope
 * peeled. Emitted as telemetry rather than acted on: the repair tables in
 * normalize.ts are guesswork until something counts which of them actually fire,
 * for which model, on which tool.
 */
export interface ToolRepair {
  tool_use_id: string
  name: string
  repairs: string[]
}

export type AgentEvent =
  | { type: 'text-delta'; text: string }
  | { type: 'thinking-delta'; text: string }
  | { type: 'tool-use'; block: ToolUse }
  | { type: 'tool-result'; block: ToolResultBlock }
  /** A malformed call was repaired before it ran. Pure telemetry — see ToolRepair. */
  | ({ type: 'tool-repair' } & ToolRepair)
  | { type: 'permission-denied'; toolName: string; tool_use_id: string }
  /**
   * A configured hook had something to say to the USER — it failed, or it
   * refused a call. Never routed to the model: the model gets the refusal as a
   * tool_result, and a broken hook is not its problem to solve.
   */
  | { type: 'hook-notice'; message: string }
  /**
   * The decision box overruled the model's "I'm done" and sent it back to work.
   * Shown to the user because a turn that keeps going after it looked finished
   * is otherwise indistinguishable from a bug — and because it is how they
   * notice a judge model that is wrong more often than it is useful.
   */
  | { type: 'judge-notice'; message: string }
  /**
   * The permission mode changed mid-run — the user approved a plan. The UI
   * mirrors it so the indicator and the next turn agree with the loop.
   */
  | { type: 'mode-change'; mode: PermissionMode }
  /** A message the user sent mid-run was handed to the model with the last results. */
  | { type: 'steer'; text: string }
  | { type: 'turn-end'; stop_reason: StopReason }
  /**
   * prompt/eval are summed over every step (the turn's cost); context_tokens is
   * the last step's prompt + output (how full the window is). 0 = not reported.
   */
  | { type: 'done'; prompt_tokens: number; eval_tokens: number; context_tokens: number }
  | { type: 'aborted'; prompt_tokens: number; eval_tokens: number; context_tokens: number; duration_ms: number }
  | { type: 'error'; message: string }

// the user's own rule and is right by definition; the judge is a second model's
// opinion and is sometimes wrong. One push-back catches the "edited one of
// three call sites and declared victory" case; a second mostly means the judge
// will never be satisfied, and arguing with it costs the user the run.
const MAX_JUDGE_NUDGES = 1
// Prompt share we try to stay under, leaving room for the reply. Over it,
// Ollama silently cuts the front of the prompt and the model returns nothing.
const CTX_FILL_LIMIT = 0.85

/**
 * Everything one agent run needs. Lives here with the other agent types so
 * loop.ts stays turn orchestration only.
 */
export interface RunAgentOpts {
  model: string
  cwd: string
  history: ForgeLiteMessage[]
  userText: string
  /** Base64-encoded images attached to this turn's user message. */
  images?: string[]
  permissions: PermissionContext
  /** Permission mode at the start of the run; approving a plan changes it. */
  mode?: PermissionMode
  hooks?: HookBus
  signal?: AbortSignal
  num_ctx?: number
  /**
   * Narrow the advertised tools further than the mode already does. Used by
   * subagents, which get a task-shaped subset rather than everything.
   */
  toolFilter?: (name: string) => boolean
  /**
   * Replace the system prompt. The tools for the turn are passed in because the
   * prompt lists them and the set can change mid-run (approving a plan).
   */
  buildSystem?: (tools: Tool[], mode: PermissionMode) => string
  /** Tool-use turns before the run is cut off. Defaults to MAX_TURNS. */
  maxTurns?: number
  /**
   * Whether the decision box may veto "I'm done" (config permitting). Subagents
   * pass false: their caller already judges the report, and a judge per
   * subagent multiplies the cost of the one feature meant to be cheap.
   */
  judge?: boolean
  /**
   * Messages the user typed while the run was working, drained after each
   * round of tool calls. They ride on that round's last tool_result rather than
   * as a message of their own: a user message may not interleave between an
   * assistant tool call and its results, and every provider accepts extra text
   * inside a result.
   */
  takeSteering?: () => string[]
}
