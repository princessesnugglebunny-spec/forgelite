import { chat } from '../llm/client.js'
import { confinePath } from '../tools/paths.js'
import { getTool, toOllamaTools, toolsForMode } from '../tools/registry.js'
import { validateInput, exampleInput } from '../tools/validate.js'
import { buildSystemPrompt } from '../prompt/system.js'
import { loadProjectContext } from '../prompt/context.js'
import { check, deniedBySettings, type PermissionContext, type PermissionMode } from '../permissions/policy.js'
import { loadConfig, EFFORT_OPTIONS, DEFAULT_NUM_CTX_CAP } from '../config.js'
import { HookBus } from '../hooks/bus.js'
import {
  toOllamaMessages,
  blocksFromOllama,
  looksLikeLeakedToolCall,
  parseTextToolCalls,
} from './adapter.js'
import { deciderEnabled, stopGate } from './decide.js'
import { estimateHistoryTokens, estimateTokens } from './compact.js'
import {
  shedOldToolResults, readGuard, planGuard, repairToolUses, callKey,
  escalation, refusal, splitWriteHint, looksTruncatedWrite, markSeen,
  requestExcerpt, appendToLastUser,
} from './guards.js'
export { shedOldToolResults } from './guards.js'
import { detectProfile } from '../smallmodel/profiles.js'
import { classifyTask, routingEnabled, toolsForCategory } from '../smallmodel/routing.js'
import { capToolResult, capOverride } from '../smallmodel/budget.js'
import { thinkingChatOptions } from '../smallmodel/thinking.js'
import { ToolTrustTracker } from '../smallmodel/trust.js'
import { DedupCache, PURE_TOOLS } from '../smallmodel/dedup.js'
import { QualityMonitor } from '../smallmodel/quality.js'
import { EarlyStopDetector } from '../smallmodel/earlyStop.js'
import { adaptTemperature } from '../smallmodel/adaptiveTemp.js'
import { buildSmallModelContext, hasSmallModelContext } from '../smallmodel/context.js'
import { relevantEvidenceContext, recordEvidence, summarizeTrace, type TraceStep } from '../smallmodel/evidence.js'
import { ContractStore, blockers, formatContractStatus } from '../smallmodel/contract.js'
import type { Tool } from '../tools/types.js'
import type {
  ForgeLiteMessage,
  AgentEvent,
  ToolRepair,
  ToolUse,
  ToolResultBlock,
  ContentBlock,
} from './types.js'

// Real tasks (read, edit, run tests, fix, re-run) routinely need more than a few
// dozen tool calls; 25 cut ordinary multi-file work off mid-task. Override with
// `maxTurns` in config.json, or --max-turns in headless mode.
const MAX_TURNS = 100
const REPEAT_TAIL = 120
const REPEAT_KILL = 4
// Max times to ask the model to re-emit a leaked text tool call via the native
// interface before giving up and ending the turn.
const MAX_LEAK_NUDGES = 2
// Times to send the model back when its output cap ran out before it produced
// an answer or a tool call — typically a reasoning model spending the whole
// budget on thinking. Bounded so a model that always over-thinks still exits.
const MAX_TRUNCATION_NUDGES = 2
// How many times one byte-identical call may fail before the harness stops
// running it. 1st failure: the plain error. 2nd: the error plus an escalation
// that names a different action. 3rd: refused without ever reaching the tool.
const MAX_IDENTICAL_FAILURES = 2
// How many times a Stop hook may send the model back to work before the turn
// ends anyway. A gate the model cannot satisfy must not cost the whole run.
const MAX_STOP_NUDGES = 2
// The same ceiling for the decision box, and deliberately lower. A Stop hook is
// the user's own rule and is right by definition; the judge is a second model's
// opinion and is sometimes wrong. One push-back catches the "edited one of
// three call sites and declared victory" case; a second mostly means the judge
// will never be satisfied, and arguing with it costs the user the run.
const MAX_JUDGE_NUDGES = 1
// Prompt share we try to stay under, leaving room for the reply. Over it,
// Ollama silently cuts the front of the prompt and the model returns nothing.
const CTX_FILL_LIMIT = 0.85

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
/**
 * Canonical agent loop. Keyed on Ollama's analogue of stop_reason=="tool_use":
 * presence of tool_calls on the assistant message. Each iteration:
 *   1. assistant message accumulated (text + tool_use blocks)
 *   2. if zero tool_use → end_turn, break
 *   3. else run each tool (perm + hooks), emit ONE user message with
 *      tool_result blocks in same order, immediately following the assistant
 *      message. No other messages may interleave.
 *
 * Returns the updated history (caller persists).
 */
export async function* runAgent(opts: RunAgentOpts): AsyncGenerator<AgentEvent, ForgeLiteMessage[]> {
  const { model, cwd, permissions, hooks, signal, num_ctx } = opts
  const startTime = Date.now()
  const cfg = loadConfig()
  // Same rule as --max-turns in headless.ts: a finite number >= 1, floored.
  // Anything else in config.json (a string, `true`, 0.5) falls back to the default.
  const cfgMaxTurns =
    typeof cfg.maxTurns === 'number' && Number.isFinite(cfg.maxTurns) && cfg.maxTurns >= 1
      ? Math.floor(cfg.maxTurns)
      : undefined
  const maxTurns = opts.maxTurns ?? cfgMaxTurns ?? MAX_TURNS
  /**
   * Live for the whole run: approving a plan flips it mid-run, and everything
   * derived from it — the advertised tools, the system prompt, what the
   * permission gate allows — is rebuilt per turn so nothing trails a turn behind.
   */
  let mode: PermissionMode = opts.mode ?? 'default'
  // Effort drives temperature + output cap. high → num_predict -1 (unlimited),
  // which ollama.chat omits so the model runs to its own stop.
  const effort = EFFORT_OPTIONS[cfg.effort ?? 'medium']
  // Cap the requested context window so a model advertising a huge training
  // window (e.g. 131072) doesn't make Ollama allocate a KV cache that OOMs the
  // machine. Override with numCtxCap in config.json. Never raises a small window.
  const ctxCap = cfg.numCtxCap && cfg.numCtxCap > 0 ? cfg.numCtxCap : DEFAULT_NUM_CTX_CAP
  const cappedCtx =
    typeof num_ctx === 'number' && num_ctx > 0 ? Math.min(num_ctx, ctxCap) : undefined
  // Read once: FORGELITE.md is the same file all run, and re-reading it per turn
  // would let an edit land mid-task and silently change the rules underfoot.
  const projectContext = loadProjectContext(cwd)

  // Small-model hardening (src/smallmodel/). The
  // profile is detected once per run from the model + negotiated window;
  // every behaviour below is profile/config gated and a no-op for large
  // frontier models on roomy windows.
  const profile = detectProfile(model, cappedCtx)
  const smallCfg = cfg.smallmodel ?? {}
  // Budget cap applies to small models by default; frontier models keep the
  // pre-merge behaviour (uncapped results, shedding handles overflow)
  // unless the user sets an explicit cap in config/env.
  const explicitCap = capOverride() ?? smallCfg.toolResultCapChars
  const toolResultCap = explicitCap ?? (profile.smallModel ? profile.toolResultCapChars : 0)
  const trust = new ToolTrustTracker()
  const dedup = new DedupCache()
  const quality = new QualityMonitor()
  const earlyStop = new EarlyStopDetector()
  const traceSteps: TraceStep[] = []
  let contractNudges = 0
  let greetingNudges = 0
  let failedTurnStreak = 0
  let evidenceRecorded = false
  let pendingQualitySteer = ''
  const recordRunEvidence = () => {
    if (evidenceRecorded) return
    evidenceRecorded = true
    try {
      const entry = summarizeTrace(opts.userText, traceSteps, Date.now() - startTime)
      if (entry) recordEvidence(cwd, entry)
    } catch { /* evidence never blocks a run */ }
  }
  // Bootstrap/knowledge/skills/evidence context, built once per run (the
  // request is fixed for the run). Empty for plain projects.
  const smallModelContext = (() => {
    try {
      const parts: string[] = []
      if (hasSmallModelContext(cwd) || process.env.FORGELITE_BOOTSTRAP !== 'false') {
        const built = buildSmallModelContext(cwd, opts.userText)
        if (built) parts.push(built)
      }
      const past = relevantEvidenceContext(cwd, opts.userText)
      if (past) parts.push(past)
      return parts.join('\n\n')
    } catch {
      return ''
    }
  })()

  // UserPromptSubmit sees the message before the model does. A block drops the
  // turn entirely — nothing is appended to history, so a refused prompt leaves
  // no trace for the next turn to be confused by. stdout from a hook that
  // allowed it rides along as extra context, which is how a project injects
  // "current sprint is X" or a ticket number without the user retyping it.
  let promptContext = ''
  if (hooks) {
    try {
      const gate = await hooks.firePrompt(opts.userText)
      for (const w of gate.warnings) yield { type: 'hook-notice', message: w }
      if (gate.blocked) {
        yield { type: 'error', message: `Prompt blocked by a UserPromptSubmit hook: ${gate.reason}` }
        yield { type: 'done', prompt_tokens: 0, eval_tokens: 0, context_tokens: 0 }
        return opts.history
      }
      if (gate.context) promptContext = gate.context
    } catch { /* hook machinery failure never blocks a turn */ }
  }

  const history: ForgeLiteMessage[] = [
    ...opts.history,
    {
      role: 'user',
      content: promptContext ? `${opts.userText}\n\n<hook-context>\n${promptContext}\n</hook-context>` : opts.userText,
      ...(opts.images && opts.images.length > 0 ? { images: opts.images } : {}),
    },
  ]

  // Summed across steps: what the turn cost.
  let promptTokens = 0
  let evalTokens = 0
  // The last step's prompt + output: how full the context window is now.
  // Summing prompts would count the shared history once per step.
  let contextTokens = 0
  let lastAssistantSig = ''
  let repeatCount = 0
  // How many times we've asked the model to re-emit a leaked text tool call via
  // the native interface this run. Bounded so a model that can't comply ends the
  // turn instead of looping forever.
  let leakNudges = 0
  // Same, for a turn whose output cap was spent before any answer or tool call.
  // Reset by a turn that ran a tool — real progress — so two early truncations
  // in a long run don't exhaust it. Leak or prose turns don't reset it, or a
  // model alternating them with cut-offs would refill it until maxTurns.
  let truncationNudges = 0
  // How many times a Stop hook has sent the model back to work this run.
  let stopNudges = 0
  // Same, for the decision box.
  let judgeNudges = 0
  // Tool calls actually issued this run. The stop gate reads it to stay out of
  // the way of a question answered in prose — nothing was done, so there is no
  // half-done work to catch, and every judgment there is a false positive
  // waiting to happen.
  let toolCallCount = 0
  // Canonical path -> file stamp when the model last saw it. Gates edit/write,
  // and catches a file that moved underneath the model between read and edit.
  const seenPaths = new Map<string, string>()
  // callKey -> how many times that identical call has failed this run. Cleared
  // when the same call finally succeeds, so a transient failure costs nothing.
  const failures = new Map<string, number>()

  // Set when the model finishes on its own (end_turn). If we fall out of the
  // loop with this still false, we hit MAX_TURNS mid-task — surface it instead
  // of yielding a bare `done`, which reads as "completed successfully".
  let endedCleanly = false

  for (let turn = 0; turn < maxTurns; turn++) {
    // Derived from `mode`, which the user can change mid-run by approving a
    // plan. The model must see the tools it actually has this turn, and a
    // near-miss name must only ever resolve to one of them.
    let activeTools = opts.toolFilter
      ? toolsForMode(mode).filter((t) => opts.toolFilter!(t.name))
      : toolsForMode(mode)
    // Two-stage routing (smallmodel): narrow to the request's category on
    // small windows. exit_plan_mode is restored in plan mode — a plan the
    // model cannot present is a dead end, whatever the category said.
    if (profile.useTwoStageRouting && smallCfg.routing !== false && routingEnabled()) {
      const narrowed = toolsForCategory(classifyTask(opts.userText), activeTools, {
        smallWindow: cappedCtx !== undefined && cappedCtx <= 8192,
      })
      activeTools = narrowed
      if (mode === 'plan' && !activeTools.some((t) => t.name === 'exit_plan_mode')) {
        const exitTool = toolsForMode('plan').find((t) => t.name === 'exit_plan_mode')
        if (exitTool) activeTools = [...activeTools, exitTool]
      }
    }
    // Trust decay: tools that keep failing this run leave the schema.
    activeTools = activeTools.filter((t) => !trust.isDropped(t.name))
    const ollamaTools = toOllamaTools(activeTools)
    const toolNames = activeTools.map((t) => t.name)
    // Built after cappedCtx: the prompt sizes itself to the window we actually
    // negotiated, dropping its optional layer when there is no room to spare.
    const baseSystem = opts.buildSystem
      ? opts.buildSystem(activeTools, mode)
      : buildSystemPrompt(activeTools, cwd, projectContext, cappedCtx, mode)
    const system = smallModelContext ? `${baseSystem}\n\n${smallModelContext}` : baseSystem
    const windowTokens = cappedCtx ?? DEFAULT_NUM_CTX_CAP
    shedOldToolResults(history, estimateTokens(system), Math.floor(windowTokens * CTX_FILL_LIMIT))
    const promptEstimate = estimateTokens(system) + estimateHistoryTokens(history)

    let text = ''
    let thinkingText = ''
    let tool_calls: Array<{ function: { name: string; arguments: Record<string, unknown> } }> | undefined
    // Reasoning models think THEN answer. Some providers still trickle a few
    // thinking tokens after visible text has begun; surfacing them flips the UI
    // back into "thinking" and wedges the spinner above the streaming answer
    // (between the prior tool result and this turn's text). Once we emit visible
    // text, drop the rest of this turn's thinking.
    let emittedText = false

    let lastTail = ''
    let tailRepeats = 0
    let streamLooped = false
    let truncated = false
    const ac = new AbortController()
    const composedSignal = signal
      ? (AbortSignal.any ? AbortSignal.any([signal, ac.signal]) : ac.signal)
      : ac.signal
    if (signal) signal.addEventListener('abort', () => ac.abort(), { once: true })

    try {
      const thinkingOpts =
        smallCfg.thinkingBudget !== undefined
          ? thinkingChatOptions({ ...profile, thinkingBudget: smallCfg.thinkingBudget })
          : thinkingChatOptions(profile)
      const turnTemperature = adaptTemperature(effort.temperature, failedTurnStreak, {
        isRepair: failedTurnStreak > 0,
      })
      for await (const chunk of chat(model, toOllamaMessages(history, system), ollamaTools, { signal: composedSignal, num_ctx: cappedCtx, num_predict: effort.num_predict, temperature: turnTemperature, ...thinkingOpts })) {
        if (signal?.aborted) break
        if (chunk.content) {
          text += chunk.content
          emittedText = true
          yield { type: 'text-delta', text: chunk.content }
          if (text.length >= REPEAT_TAIL) {
            const tail = text.slice(-REPEAT_TAIL)
            if (tail === lastTail) {
              tailRepeats++
              if (tailRepeats >= REPEAT_KILL) {
                streamLooped = true
                ac.abort()
                break
              }
            } else {
              tailRepeats = 0
              lastTail = tail
            }
          }
        }
        if (chunk.thinking && !emittedText) {
          thinkingText += chunk.thinking
          yield { type: 'thinking-delta', text: chunk.thinking }
        }
        if (chunk.tool_calls && chunk.tool_calls.length > 0) {
          tool_calls = chunk.tool_calls
        }
        if (chunk.done) {
          promptTokens += chunk.prompt_eval_count ?? 0
          evalTokens += chunk.eval_count ?? 0
          const stepTokens = (chunk.prompt_eval_count ?? 0) + (chunk.eval_count ?? 0)
          if (stepTokens > 0) contextTokens = stepTokens
          if (chunk.done_reason === 'length') truncated = true
        }
      }
    } catch (err) {
      if (streamLooped) {
        yield { type: 'error', message: 'Model stuck in repetition. Aborted stream. Try a different model or shorten context.' }
        return history
      }
      yield { type: 'error', message: err instanceof Error ? err.message : String(err) }
      return history
    }

    if (streamLooped) {
      yield { type: 'error', message: 'Model stuck in repetition. Aborted stream. Try a different model or shorten context.' }
      return history
    }

    if (signal?.aborted) {
      yield {
        type: 'aborted',
        prompt_tokens: promptTokens,
        eval_tokens: evalTokens,
        context_tokens: contextTokens,
        duration_ms: Date.now() - startTime,
      }
      return history
    }

    // Reasoning fallback (smallmodel): some local servers return the tool
    // call inside reasoning content while visible content stays empty.
    // Only substitute when the reasoning text actually parses to calls —
    // plain thinking must never become assistant prose in history.
    const reasoningCalls =
      !text && tool_calls === undefined && thinkingText
        ? parseTextToolCalls(thinkingText, toolNames)
        : null
    const blocks: ContentBlock[] = blocksFromOllama(
      reasoningCalls && reasoningCalls.calls.length > 0 ? thinkingText : text,
      tool_calls,
      toolNames,
    )
    const tool_uses = blocks.filter((b): b is ToolUse => b.type === 'tool_use')

    // Repair names/arguments before anything downstream reads them — the blocks
    // are mutated in place, so history, the UI and loop-detection all see the
    // corrected call rather than the model's near-miss.
    for (const repair of repairToolUses(tool_uses, toolNames)) {
      yield { type: 'tool-repair', ...repair }
    }

    // Quality monitor (smallmodel): advisory steer, NOT a block. The
    // loop's own guards (unknown-tool errors, identical-call repetition,
    // loop detection) already handle these paths with better messages and
    // history pairing; the monitor's signal rides on the first tool result
    // so the model hears it without changing execution semantics.
    if (tool_uses.length > 0 && !truncated && profile.smallModel) {
      const qualitySignal = quality.inspect({
        text,
        toolCalls: tool_uses.map((u) => ({ name: u.name, input: u.input })),
        knownTools: toolNames,
        aborted: signal?.aborted,
      })
      if (qualitySignal) pendingQualitySteer = qualitySignal.injection
    }

    // Loop detection runs BEFORE the assistant message is committed to history.
    // If we push first and then bail on a detected repeat, the persisted history
    // ends on an assistant tool_use with no matching tool_result — which breaks
    // the next request when the session resumes. Only genuine tool-use turns can
    // loop here: a truncated call is handled below, and a no-tool turn produces no
    // tool_use to leave dangling.
    if (tool_uses.length > 0 && !truncated) {
      const sig = JSON.stringify(
        blocks.map((b) =>
          b.type === 'tool_use'
            ? { t: 'u', n: b.name, i: b.input }
            : b.type === 'text'
              ? { t: 't', x: b.text.trim() }
              : b,
        ),
      )
      if (sig === lastAssistantSig) {
        repeatCount++
        if (repeatCount >= 2) {
          yield { type: 'error', message: 'Agent loop detected: assistant produced identical output 3 turns in a row' }
          return history
        }
      } else {
        repeatCount = 0
        lastAssistantSig = sig
      }
    }

    history.push({ role: 'assistant', content: blocks })
    if (!truncated && tool_uses.length > 0) truncationNudges = 0

    // Output hit the token cap mid-stream. Any tool call here has truncated
    // arguments (e.g. a half-written file `content`); executing it would write a
    // corrupt file, and the partial args usually fail validation so the model
    // just re-emits the same oversized call forever. Refuse to run it and tell
    // the model to split the work into smaller writes instead of looping.
    if (truncated && tool_uses.length > 0) {
      const results: ToolResultBlock[] = tool_uses.map((use) => ({
        type: 'tool_result' as const,
        tool_use_id: use.id,
        content: splitWriteHint(use.name, 'truncated'),
        is_error: true,
      }))
      for (const u of tool_uses) yield { type: 'tool-use', block: u }
      for (const r of results) yield { type: 'tool-result', block: r }
      history.push({ role: 'user', content: results as ContentBlock[] })
      yield { type: 'turn-end', stop_reason: 'tool_use' }
      continue
    }

    if (tool_uses.length === 0) {
      // The model produced no structured tool call, but its text looks like it
      // tried to call a tool in some prose syntax we couldn't parse (so it leaked
      // verbatim to the user and no file was actually written). Nudge it to
      // re-emit via the native function-calling interface rather than ending the
      // turn on a silent no-op. Bounded so a model that can't comply still exits.
      const assistantText = blocks
        .filter((b): b is { type: 'text'; text: string } => b.type === 'text')
        .map((b) => b.text)
        .join('')
      const empty = assistantText.trim() === ''
      // A turn with no text and no tool call left an empty assistant message.
      // Some OpenAI-compatible servers 400 on empty assistant content, and it
      // would be saved into the session — so it never stays in history.
      if (empty) history.pop()
      const leaked = !empty && looksLikeLeakedToolCall(assistantText, toolNames)
      // Checked before truncation: a leaked call that also hit the cap must be
      // re-issued natively, not "continued" as more prose.
      if (leakNudges < MAX_LEAK_NUDGES && leaked) {
        leakNudges++
        history.push({
          role: 'user',
          content:
            'That tool call was written as plain text, so it did not run and nothing happened. ' +
            'Re-issue it using the function-calling interface only — do not print the call as ' +
            'text, JSON, or any custom syntax. If you did not mean to call a tool, answer in prose.',
        })
        yield { type: 'turn-end', stop_reason: 'tool_use' }
        continue
      }
      // The output cap ran out before the model reached an answer or a tool call
      // — a reasoning model that spent the whole budget thinking, or prose cut
      // off mid-sentence. Thinking isn't kept in history, so the next turn starts
      // from scratch unless told to act; ending here reads as the app quitting.
      // A leak whose nudges are spent is not prose to continue — let it end below.
      // The wording matters: "call a tool or answer" with the plan forgotten
      // read as licence to start editing after a read-only request. Restate
      // the request and keep the model on it instead.
      if (truncated && !leaked && truncationNudges < MAX_TRUNCATION_NUDGES) {
        truncationNudges++
        if (empty) {
          // The empty assistant message is gone, so the last message is a user
          // one. Fold the nudge into it rather than pushing a second user turn:
          // strict chat templates (Gemma, Mistral) reject roles that don't alternate.
          appendToLastUser(
            history,
            'Your output limit ran out while you were thinking, before you replied, and that thinking is lost. ' +
              `The user's request is still: "${requestExcerpt(opts.userText)}"\n` +
              'Keep your thinking short and carry on with exactly that request — answer it, or call a tool ' +
              'only if the request needs one. Do not start work the user did not ask for.',
          )
        } else {
          history.push({
            role: 'user',
            content:
              'Your reply was cut off by the output limit. Continue it from where it stopped, without ' +
              'repeating what you already wrote. Do not start work the user did not ask for.',
          })
        }
        yield { type: 'turn-end', stop_reason: 'tool_use' }
        continue
      }
      // Turn produced literally nothing — no visible text and no tool call. This
      // is not a clean end: it usually means the model returned an empty response
      // (stream dropped mid-request, or the output cap was spent entirely on
      // hidden thinking tokens). Ending silently here looks to the user like the
      // run just aborted with no reason. Surface it instead of a bare end_turn.
      if (empty) {
        // Name the overflow when it is the likely cause — "retry" never fixes it.
        const overflow = promptEstimate >= windowTokens * CTX_FILL_LIMIT
        yield {
          type: 'error',
          message: overflow
            ? `The model returned an empty response — the prompt (~${promptEstimate} tokens) filled the ` +
              `${windowTokens}-token context window, so the start of it was cut off. Run /compact or /clear, ` +
              'ask about a smaller part of the file, or raise numCtxCap in ~/.forgelite/config.json if you have the memory.'
            : 'The model returned an empty response — likely unloaded/OOM mid-stream or the ' +
              'output cap was consumed by thinking before any answer. Retry, switch models, or ' +
              'lower the context/effort.',
        }
        yield { type: 'done', prompt_tokens: promptTokens, eval_tokens: evalTokens, context_tokens: contextTokens }
        return history
      }
      // A Stop hook gets a veto on "I'm done". The use is a completion gate —
      // "the tests have to pass before you stop" — so a block sends the model
      // back to work with the reason. Bounded: a gate the model cannot satisfy
      // must end the turn rather than loop until MAX_TURNS.
      if (hooks && stopNudges < MAX_STOP_NUDGES) {
        let stopReason: string | null = null
        try {
          const gate = await hooks.fireStop()
          for (const w of gate.warnings) yield { type: 'hook-notice', message: w }
          if (gate.blocked) stopReason = gate.reason ?? 'A Stop hook is not satisfied yet.'
        } catch { /* see firePre */ }
        if (stopReason) {
          stopNudges++
          history.push({
            role: 'user',
            content:
              `You're not done yet — this project's Stop hook refused the turn: ${stopReason}\n\n` +
              `Address that and continue. If you genuinely cannot, say so plainly and stop.`,
          })
          yield { type: 'turn-end', stop_reason: 'tool_use' }
          continue
        }
      }
      // Then the decision box, for the failure a hook cannot express: the model
      // says "done" having done half of it. Off unless the user names a judge
      // model (see DeciderConfig). Skipped in plan mode, where ending the turn
      // to present a plan IS the finish, and on a turn that ran no tools.
      if (
        opts.judge !== false &&
        mode !== 'plan' &&
        toolCallCount > 0 &&
        judgeNudges < MAX_JUDGE_NUDGES &&
        deciderEnabled(cfg.decider)
      ) {
        let missing: string | null = null
        try {
          missing = await stopGate({
            userText: opts.userText,
            finalText: assistantText,
            history,
            cfg: cfg.decider,
            ...(signal ? { signal } : {}),
          })
        } catch { /* a judge that throws has no opinion — see decide.ts */ }
        if (missing && !signal?.aborted) {
          judgeNudges++
          // Surfaced to the user, unlike the hook path: this is a second model
          // overruling the one they are watching, and a turn that silently
          // keeps going after it looked finished is indistinguishable from a
          // bug. It also tells them when to turn the thing off.
          yield { type: 'judge-notice', message: `not done yet — ${missing}` }
          history.push({
            role: 'user',
            content:
              `Before you stop: a check on this turn says the request is not finished — ${missing}\n\n` +
              `If that's right, finish it. If it's wrong, say plainly why you are done and stop.`,
          })
          yield { type: 'turn-end', stop_reason: 'tool_use' }
          continue
        }
      }
      // Greeting regression (smallmodel early-stop): the model lost the
      // task and offered to help after doing tool work. One nudge back.
      if (greetingNudges < 1 && toolCallCount > 0) {
        const greet = earlyStop.checkGreeting(assistantText, true)
        if (greet) {
          greetingNudges++
          history.push({ role: 'user', content: greet.injection })
          yield { type: 'turn-end', stop_reason: 'tool_use' }
          continue
        }
      }
      // Definition-of-Done contract gate (smallmodel): an active contract
      // with pending/failed assertions is not done, whatever the model
      // claims. Bounded like the judge: two pushes, then the turn ends.
      if (smallCfg.contractGate !== false && mode !== 'plan' && toolCallCount > 0 && contractNudges < 2) {
        try {
          const store = new ContractStore(cwd)
          const active = store.active()
          if (active) {
            const pending = blockers(active)
            if (pending.length > 0) {
              contractNudges++
              yield {
                type: 'judge-notice',
                message: `contract "${active.title}" still has ${pending.length} unresolved assertion(s): ${pending.map((a) => a.id).join(', ')}`,
              }
              history.push({
                role: 'user',
                content:
                  `You are not done yet — the active Definition-of-Done contract "${active.title}" still has unresolved assertions:\n` +
                  `${formatContractStatus(active)}\n\n` +
                  'Verify each remaining assertion, record evidence with contract_assert_pass (or contract_assert_fail if it truly fails), then finish. If an assertion cannot be met, say so plainly instead of claiming done.',
              })
              yield { type: 'turn-end', stop_reason: 'tool_use' }
              continue
            }
          }
        } catch { /* contract machinery failure never traps a turn */ }
      }
      recordRunEvidence()
      endedCleanly = true
      yield { type: 'turn-end', stop_reason: 'end_turn' }
      break
    }

    for (const u of tool_uses) yield { type: 'tool-use', block: u }
    toolCallCount += tool_uses.length

    const results: ToolResultBlock[] = []
    for (const use of tool_uses) {
      // Identity of this exact call — tool plus arguments — for the repeat gate.
      const key = callKey(use.name, use.input)
      /**
       * Every result for this call funnels through here so the repeat gate sees
       * it: success clears the counter (a transient failure costs nothing),
       * failure increments it, and the second identical failure gets wording
       * that differs from the first and names another way out.
       */
      const note = (r: ToolResultBlock): ToolResultBlock => {
        // Smallmodel bookkeeping on every funnelled result: evidence trace,
        // trust decay counters. Cheap and side-effect-free for the result.
        traceSteps.push({ tool: use.name, args: use.input, result: r.content, isError: r.is_error })
        if (!r.is_error) {
          trust.recordSuccess(use.name)
          failures.delete(key)
          return r
        }
        trust.recordFailure(use.name)
        const n = (failures.get(key) ?? 0) + 1
        failures.set(key, n)
        if (n === MAX_IDENTICAL_FAILURES) r.content += escalation(use.name)
        return r
      }

      // Already failed its budget of identical attempts — refuse without
      // running it, and without spending a permission prompt on it either.
      if ((failures.get(key) ?? 0) >= MAX_IDENTICAL_FAILURES) {
        const r: ToolResultBlock = {
          type: 'tool_result',
          tool_use_id: use.id,
          content: refusal(use.name),
          is_error: true,
        }
        results.push(r)
        yield { type: 'tool-result', block: r }
        continue
      }

      const tool = getTool(use.name)
      if (!tool) {
        const r: ToolResultBlock = {
          type: 'tool_result',
          tool_use_id: use.id,
          content: `Unknown tool: ${use.name}. There's no tool by that name. Available tools: ${toolNames.join(', ')}. Pick the one that does what you meant and call it by its exact name.`,
          is_error: true,
        }
        results.push(note(r))
        yield { type: 'tool-result', block: r }
        continue
      }

      // Cancelled mid-turn (Esc). Don't prompt for or run what's left — but do
      // emit a tool_result for every tool_use, or the persisted history ends on
      // an unmatched tool_use and breaks the next request when the session
      // resumes. Same invariant the truncation path above protects.
      if (signal?.aborted) {
        const r: ToolResultBlock = {
          type: 'tool_result',
          tool_use_id: use.id,
          content: `Cancelled — the user stopped the turn before ${use.name} ran.`,
          is_error: true,
        }
        results.push(r)
        yield { type: 'tool-result', block: r }
        continue
      }

      const invalid = validateInput(tool.input_schema, use.input)
      if (invalid) {
        // Empty/garbled args on a big-write tool almost always means a
        // truncated or mangled write, not a shape mistake — steer to splitting
        // the work rather than retrying the same oversized call.
        const content = looksTruncatedWrite(use.name, use.input)
          ? splitWriteHint(use.name, 'garbled')
          : `${invalid} for ${use.name}. Pass the arguments directly as the tool input — do NOT wrap them in {"name":...,"arguments":...}. Correct shape: ${exampleInput(tool.input_schema)}. Retry with all required fields.`
        const r: ToolResultBlock = {
          type: 'tool_result',
          tool_use_id: use.id,
          content,
          is_error: true,
        }
        results.push(note(r))
        yield { type: 'tool-result', block: r }
        continue
      }

      const blocked = planGuard(use.name, use.input, mode)
      if (blocked) {
        const r: ToolResultBlock = {
          type: 'tool_result',
          tool_use_id: use.id,
          content: blocked,
          is_error: true,
        }
        results.push(note(r))
        yield { type: 'tool-result', block: r }
        continue
      }

      // The one call that changes the rules rather than the project. It is put
      // to the user directly instead of through check(): the answer decides how
      // the rest of the run behaves, and an "always" here must never be
      // persisted as a permission rule — a saved "stop asking me to approve
      // plans" would make plan mode a no-op forever after.
      if (use.name === 'exit_plan_mode' && mode === 'plan') {
        const answer = await permissions.ask('exit_plan_mode', use.input)
        if (answer === 'no') {
          const r: ToolResultBlock = {
            type: 'tool_result',
            tool_use_id: use.id,
            content:
              'The user did not approve this plan, so you are still in plan mode and nothing ' +
              'has changed. Ask what they want different, or go read more, then propose a ' +
              'revised plan with exit_plan_mode. Do not try to make changes.',
            is_error: true,
          }
          results.push(note(r))
          yield { type: 'tool-result', block: r }
          continue
        }
        // "Always" is the second yes: approve the plan AND stop prompting for
        // the edits carrying it out, which is what a user who just read the
        // whole plan is actually agreeing to.
        mode = answer === 'always' ? 'acceptEdits' : 'default'
        yield { type: 'mode-change', mode }
        const r: ToolResultBlock = {
          type: 'tool_result',
          tool_use_id: use.id,
          content:
            'The user approved the plan. You are out of plan mode and the write tools are ' +
            'available again' +
            (mode === 'acceptEdits' ? ', and file edits will no longer be prompted' : '') +
            '. Carry it out now, starting with the first step. Do not restate the plan — the ' +
            'user has read it.',
        }
        results.push(note(r))
        yield { type: 'tool-result', block: r }
        continue
      }

      const decision = await check(use.name, use.input, { ...permissions, mode })
      if (decision === 'deny') {
        // A standing deny rule and a user pressing "no" are both refusals, but
        // they call for different next moves: one is a rule that will refuse
        // every identical call forever, the other is a person who might say yes
        // to something else. Saying which is which saves a wasted retry.
        const r: ToolResultBlock = {
          type: 'tool_result',
          tool_use_id: use.id,
          content: deniedBySettings(use.name, use.input)
            ? `This project's permission settings forbid ${use.name} here, so it did not run. That rule is not going to change mid-run — find another way, or tell the user what it's blocking.`
            : `Permission denied — the user chose not to run ${use.name}. Try a different approach, or ask them what they'd prefer.`,
          is_error: true,
        }
        results.push(note(r))
        yield { type: 'permission-denied', toolName: use.name, tool_use_id: use.id }
        yield { type: 'tool-result', block: r }
        continue
      }

      const guard = readGuard(use.name, use.input, seenPaths)
      if (guard) {
        const r: ToolResultBlock = {
          type: 'tool_result',
          tool_use_id: use.id,
          content: guard,
          is_error: true,
        }
        results.push(note(r))
        yield { type: 'tool-result', block: r }
        continue
      }

      // A PreToolUse hook that exits 2 refuses the call. That refusal reaches
      // the model as an ordinary failed tool_result, so it can adapt, and the
      // block invariant (one result per use) is preserved either way — an
      // exception in the hook machinery is swallowed rather than allowed to
      // strand a tool_use.
      let preBlocked: string | null = null
      try {
        const pre = await hooks?.firePre(use)
        for (const w of pre?.warnings ?? []) yield { type: 'hook-notice', message: w }
        if (pre?.blocked) preBlocked = pre.reason ?? 'A PreToolUse hook refused this call.'
      } catch { /* hook machinery failure is never the turn's problem */ }
      if (preBlocked) {
        const r: ToolResultBlock = {
          type: 'tool_result',
          tool_use_id: use.id,
          content:
            `Blocked by this project's ${use.name} hook, so it did not run and nothing changed: ` +
            `${preBlocked}\n\nThis is a rule the project enforces, not a transient failure — ` +
            `retrying the same call will be refused again. Work within it, or tell the user why you can't.`,
          is_error: true,
        }
        results.push(note(r))
        yield { type: 'tool-result', block: r }
        continue
      }

      // Dedup (smallmodel): an identical pure call this run answers from
      // cache instead of re-executing and re-spending the context.
      const cached = dedup.get(use.name, use.input)
      if (cached !== undefined) {
        const r: ToolResultBlock = {
          type: 'tool_result',
          tool_use_id: use.id,
          content: `[cached — identical ${use.name} call already executed this run]\n${cached}`,
        }
        results.push(note(r))
        yield { type: 'tool-result', block: r }
        continue
      }

      let r: ToolResultBlock
      try {
        const out = await tool.handler(use.input, {
          ...(signal ? { signal } : {}),
          // The run environment, for the one tool that starts another agent.
          run: {
            model,
            cwd,
            permissions: { ...permissions, mode },
            mode,
            ...(hooks ? { hooks } : {}),
            ...(cappedCtx !== undefined ? { num_ctx: cappedCtx } : {}),
          },
        })
        r = {
          type: 'tool_result',
          tool_use_id: use.id,
          content: out.content,
          is_error: out.is_error,
          ...(out.images && out.images.length > 0 ? { images: out.images } : {}),
          ...(out.diff ? { diff: out.diff } : {}),
        }
      } catch (err) {
        r = {
          type: 'tool_result',
          tool_use_id: use.id,
          content: err instanceof Error ? err.message : String(err),
          is_error: true,
        }
      }
      if (!r.is_error) markSeen(use.name, use.input, seenPaths)
      // Budget cap (smallmodel): one result may not eat the window. Applied
      // before hooks/evidence so every downstream consumer sees the capped
      // text the model will actually read next turn.
      if (toolResultCap > 0) r.content = capToolResult(r.content, toolResultCap, use.name)
      // Dedup bookkeeping: cache pure successes; any successful side-effect
      // call invalidates the cache (files may have changed under the reads).
      if (!r.is_error && PURE_TOOLS.has(use.name)) dedup.set(use.name, use.input, r.content)
      else if (!r.is_error) dedup.clear()
      // Patch-spiral tracking for edit-shaped tools (early-stop).
      if (profile.smallModel && (use.name === 'edit_file' || use.name === 'patch')) {
        const p = (use.input as { path?: unknown }).path
        if (typeof p === 'string') {
          const spiral = earlyStop.recordPatch(
            p,
            !r.is_error,
            (use.input as { old_str?: string }).old_str,
            (use.input as { new_str?: string }).new_str,
          )
          if (spiral) r.content += `\n\n[${spiral.injection}]`
        }
      }
      // PostToolUse runs after the call has already landed, so a block here
      // cannot undo it — what it can do is tell the model the result is not
      // acceptable (a formatter rewrote the file, a test gate failed) before it
      // moves on believing the step is done.
      try {
        const post = await hooks?.firePost(use, r)
        for (const w of post?.warnings ?? []) yield { type: 'hook-notice', message: w }
        if (post?.blocked) {
          r.content += `\n\n[This project's post-${use.name} hook rejected the result: ${post.reason}]`
          r.is_error = true
        } else if (post?.context) {
          r.content += `\n\n[post-${use.name} hook: ${post.context}]`
        }
      } catch { /* see firePre */ }
      results.push(note(r))
      yield { type: 'tool-result', block: r }
    }

    // Adaptive-temp streak + read-loop detection (smallmodel). A turn with
    // any tool error feeds the next call's temperature; a run of read-only
    // turns with no writes gets one early-stop steer appended.
    failedTurnStreak = results.some((r) => r.is_error) ? failedTurnStreak + 1 : 0
    {
      const wroteAnything = results.some((r, i) => {
        const u = tool_uses[i]
        return u && !r.is_error && ['edit_file', 'write_file', 'patch'].includes(u.name)
      })
      let readSignal: ReturnType<EarlyStopDetector['recordTool']> = null
      for (const u of tool_uses) {
        const s = earlyStop.recordTool(u.name, wroteAnything)
        if (s) readSignal = s
      }
      if (readSignal && results.length > 0) {
        results[results.length - 1].content += `\n\n[${readSignal.injection}]`
      }
    }

    if (pendingQualitySteer && results.length > 0) {
      results[results.length - 1].content += `\n\n[Quality monitor: ${pendingQualitySteer}]`
      pendingQualitySteer = ''
    }

    const steering = results.length ? (opts.takeSteering?.() ?? []) : []
    if (steering.length) {
      const last = results[results.length - 1]
      last.content +=
        `\n\n[While you were working, the user sent: ${steering.join('\n\n')}]\n` +
        `Take this into account from here on — it may change what you do next.`
    }
    history.push({ role: 'user', content: results as ContentBlock[] })
    yield { type: 'turn-end', stop_reason: 'tool_use' }
    for (const text of steering) yield { type: 'steer', text }
  }

  if (!endedCleanly) {
    recordRunEvidence()
    yield {
      type: 'error',
      message: `Stopped after ${maxTurns} tool-use turns — the task may be incomplete. Send another message to continue where it left off.`,
    }
  }
  yield { type: 'done', prompt_tokens: promptTokens, eval_tokens: evalTokens, context_tokens: contextTokens }
  return history
}
