/**
 * Tool-execution stage of the agent loop.
 *
 * Runs one turn's tool calls: repair, guards, permissions, hooks, execution,
 * smallmodel bookkeeping (trust, dedup, budget, early-stop), and emits the
 * corresponding events. Extracted from loop.ts (SRP: turn orchestration vs.
 * per-call execution); behaviour is unchanged.
 */
import { getTool } from '../tools/registry.js'
import { validateInput, exampleInput } from '../tools/validate.js'
import { check, deniedBySettings, type PermissionContext, type PermissionMode } from '../permissions/policy.js'
import type { HookBus } from '../hooks/bus.js'
import { capToolResult } from '../smallmodel/budget.js'
import { PURE_TOOLS, type DedupCache } from '../smallmodel/dedup.js'
import type { EarlyStopDetector } from '../smallmodel/earlyStop.js'
import type { ModelProfile } from '../smallmodel/profiles.js'
import type { ToolTrustTracker } from '../smallmodel/trust.js'
import type { TraceStep } from '../smallmodel/evidence.js'
import {
  callKey, escalation, markSeen, planGuard, readGuard, refusal,
  splitWriteHint, looksTruncatedWrite, MAX_IDENTICAL_FAILURES,
} from './guards.js'
import type { AgentEvent, ToolResultBlock, ToolUse } from './types.js'

export interface ToolExecEnv {
  toolUses: ToolUse[]
  toolNames: string[]
  mode: PermissionMode
  permissions: PermissionContext
  hooks?: HookBus
  signal?: AbortSignal
  seenPaths: Map<string, string>
  failures: Map<string, number>
  traceSteps: TraceStep[]
  trust: ToolTrustTracker
  dedup: DedupCache
  earlyStop: EarlyStopDetector
  profile: ModelProfile
  toolResultCap: number
  cappedCtx?: number
  model: string
  cwd: string
}

export interface ToolRunOutcome {
  results: ToolResultBlock[]
  /** Mode after the turn: approving a plan can change it mid-run. */
  mode: PermissionMode
  /** Any tool result errored this turn (feeds adaptive temperature). */
  hadError: boolean
}

export async function* runToolUses(env: ToolExecEnv): AsyncGenerator<AgentEvent, ToolRunOutcome> {
  const {
    toolUses: tool_uses, toolNames, permissions, hooks, signal,
    seenPaths, failures, traceSteps, trust, dedup, earlyStop, profile,
    toolResultCap, cappedCtx, model, cwd,
  } = env
  let mode = env.mode

    for (const u of tool_uses) yield { type: 'tool-use', block: u }
  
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

  return { results, mode, hadError: results.some((r) => r.is_error) }
}
