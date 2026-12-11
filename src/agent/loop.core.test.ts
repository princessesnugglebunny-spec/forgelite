import { describe, it, expect, vi } from 'vitest'
import { appendFileSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import {
  h, drive, types, firstResults, assertBlockOrdering,
  textThenDone, toolThenDone, sayThenToolThenDone, call, asker, ranTool,
} from './loopHarness.js'
import type { AgentEvent, ForgeLiteMessage, ToolResultBlock, ToolUse } from './types.js'

describe('runAgent block-ordering invariant', () => {
  it('emits exactly one tool_result per tool_use, in order, right after the assistant', async () => {
    h.toolHandlers.echo = () => ({ content: 'A' })
    h.toolHandlers.run_bash = () => ({ content: 'B' })
    h.script = [toolThenDone([call('echo', { x: 1 }), call('run_bash', { cmd: 'ls' })]), textThenDone('done')]

    const { events, history } = await drive()
    assertBlockOrdering(history)

    const asst = history.find(
      (m) => m.role === 'assistant' && Array.isArray(m.content) && m.content.some((b) => b.type === 'tool_use'),
    )!
    const uses = (asst.content as ToolUse[]).filter((b) => b.type === 'tool_use')
    expect(uses.map((u) => u.name)).toEqual(['echo', 'run_bash'])

    const resultMsg = history[history.indexOf(asst) + 1]
    const results = resultMsg.content as ToolResultBlock[]
    expect(results.map((r) => r.content)).toEqual(['A', 'B'])
    expect(results.every((r) => !r.is_error)).toBe(true)

    // one tool-use event and one tool-result event per call, uses before results
    expect(types(events).filter((t) => t === 'tool-use')).toHaveLength(2)
    expect(types(events).filter((t) => t === 'tool-result')).toHaveLength(2)
  })

  it('keeps ordering when a tool handler throws (result is an error, loop continues)', async () => {
    h.toolHandlers.echo = () => {
      throw new Error('boom')
    }
    h.script = [toolThenDone([call('echo')]), textThenDone('recovered')]

    const { events, history } = await drive()
    assertBlockOrdering(history)
    const result = firstResults(history)[0]
    expect(result.is_error).toBe(true)
    expect(result.content).toContain('boom')
    expect(types(events)).toContain('done')
  })

  it('a throwing hook never breaks the tool_use -> tool_result pairing', async () => {
    h.toolHandlers.echo = () => ({ content: 'ok' })
    h.script = [toolThenDone([call('echo')]), textThenDone('bye')]
    const hooks = {
      firePre: async () => {
        throw new Error('pre hook died')
      },
      firePost: async () => {
        throw new Error('post hook died')
      },
    }
    const { history } = await drive({ hooks: hooks as never })
    assertBlockOrdering(history)
    const result = firstResults(history)[0]
    expect(result.is_error).toBeFalsy()
    expect(result.content).toBe('ok')
  })
})

describe('runAgent steering', () => {
  it('hands mid-run messages to the model on the last tool result, keeping the pairing', async () => {
    h.toolHandlers.echo = () => ({ content: 'A' })
    const inbox = [['use tabs, not spaces']]
    h.script = [toolThenDone([call('echo', { x: 1 }), call('echo', { x: 2 })]), textThenDone('done')]

    const { events, history } = await drive({ takeSteering: () => inbox.shift() ?? [] })
    assertBlockOrdering(history)

    const results = firstResults(history)
    expect(results[0].content).toBe('A')
    expect(results[1].content).toContain('the user sent: use tabs, not spaces')
    // Reported after the step it rode on, where the UI shows it.
    const t = types(events)
    expect(t.indexOf('steer')).toBe(t.indexOf('turn-end') + 1)
    expect(events.find((e) => e.type === 'steer')).toEqual({ type: 'steer', text: 'use tabs, not spaces' })
  })

  it('leaves results alone when nothing was sent', async () => {
    h.toolHandlers.echo = () => ({ content: 'A' })
    h.script = [toolThenDone([call('echo', { x: 1 })]), textThenDone('done')]
    const { events, history } = await drive({ takeSteering: () => [] })
    expect(firstResults(history)[0].content).toBe('A')
    expect(types(events)).not.toContain('steer')
  })
})

describe('runAgent stop_reason / termination', () => {
  it('flips endedCleanly on a natural finish: end_turn then done, no error', async () => {
    h.script = [textThenDone('here is the answer')]
    const { events } = await drive()
    const t = types(events)
    expect(events).toContainEqual({ type: 'turn-end', stop_reason: 'end_turn' })
    expect(t).toContain('done')
    expect(t).not.toContain('error')
    expect(t[t.length - 1]).toBe('done')
  })

  it('surfaces a MAX_TURNS error (never a bare success) when the model never stops', async () => {
    h.alwaysTool = true // 25 tool turns, unique input each → no repeat-kill
    h.toolHandlers.echo = () => ({ content: 'again' })
    const { events } = await drive()
    const errors = events.filter((e) => e.type === 'error')
    expect(errors).toHaveLength(1)
    expect((errors[0] as { message: string }).message).toContain('Stopped after')
    // MAX_TURNS is NOT a clean end_turn, but a done event still closes the stream
    expect(events).not.toContainEqual({ type: 'turn-end', stop_reason: 'end_turn' })
    expect(types(events)[types(events).length - 1]).toBe('done')
  })
})

describe('runAgent token accounting', () => {
  it('sums every step for cost, but sizes the context from the last step alone', async () => {
    h.script = [
      [
        { content: '', done: false, tool_calls: [call('echo', { n: 1 })] },
        { content: '', done: true, prompt_eval_count: 100, eval_count: 10 },
      ],
      [
        { content: 'ok', done: false },
        { content: '', done: true, prompt_eval_count: 130, eval_count: 20 },
      ],
    ]
    const { events } = await drive()
    expect(events.find((e) => e.type === 'done')).toEqual({
      type: 'done', prompt_tokens: 230, eval_tokens: 30, context_tokens: 150,
    })
  })

  it('keeps the last reported size when a later step reports nothing', async () => {
    h.script = [
      [
        { content: '', done: false, tool_calls: [call('echo', { n: 1 })] },
        { content: '', done: true, prompt_eval_count: 100, eval_count: 10 },
      ],
      [{ content: 'ok', done: false }, { content: '', done: true }],
    ]
    const { events } = await drive()
    expect(events.find((e) => e.type === 'done')).toMatchObject({ context_tokens: 110 })
  })
})

describe('runAgent abort', () => {
  it('yields {type:aborted} and never {type:done} when the signal is aborted', async () => {
    const { events } = await drive({ signal: AbortSignal.abort() })
    const t = types(events)
    expect(t).toContain('aborted')
    expect(t).not.toContain('done')
    const aborted = events.find((e) => e.type === 'aborted')!
    expect(aborted).toMatchObject({ type: 'aborted' })
    expect(typeof (aborted as { duration_ms: number }).duration_ms).toBe('number')
  })

  // Esc at a permission prompt cancels the turn. The remaining tools in that
  // turn must not be prompted for or run — but each still needs a tool_result,
  // or the persisted history ends on an unmatched tool_use and the next request
  // breaks when the session resumes.
  describe('cancelled at a permission prompt', () => {
    const ac = { current: null as AbortController | null }

    async function driveCancelledMidTurn() {
      ac.current = new AbortController()
      h.script = [toolThenDone([call('run_bash', { command: 'a' }), call('run_bash', { command: 'b' })])]
      // The user hits Esc while the first prompt is up: the pending prompt
      // resolves 'no' and the run is aborted.
      h.decision = 'deny'
      h.onCheck = () => ac.current!.abort()
      return drive({ signal: ac.current.signal })
    }

    it('stops asking for permission once the turn is cancelled', async () => {
      await driveCancelledMidTurn()
      expect(h.checkCalls).toBe(1)
    })

    it('still emits one tool_result per tool_use', async () => {
      const { history } = await driveCancelledMidTurn()
      assertBlockOrdering(history)
      const results = firstResults(history)
      expect(results).toHaveLength(2)
      expect(results.every((r) => r.is_error)).toBe(true)
      expect(results[1].content).toMatch(/[Cc]ancelled/)
    })

    it('ends the run as aborted, not as a completed turn', async () => {
      const { events } = await driveCancelledMidTurn()
      const t = types(events)
      expect(t).toContain('aborted')
      expect(t).not.toContain('done')
    })

    // The other order: the cancel lands after the first tool was already
    // approved and run. That one keeps its real result; the rest are skipped.
    it('does not run the tools left after the cancel', async () => {
      let ran = 0
      ac.current = new AbortController()
      h.script = [
        toolThenDone([
          call('run_bash', { command: 'a' }),
          call('run_bash', { command: 'b' }),
          call('run_bash', { command: 'c' }),
        ]),
      ]
      h.decision = 'allow'
      h.toolHandlers = { run_bash: () => { ran++; ac.current!.abort(); return { content: 'ran' } } }
      const { history } = await drive({ signal: ac.current.signal })

      expect(ran).toBe(1)
      assertBlockOrdering(history)
      const results = firstResults(history)
      expect(results).toHaveLength(3)
      expect(results[0]).toMatchObject({ content: 'ran' })
      expect(results[0].is_error).toBeFalsy()
      expect(results[1].content).toMatch(/[Cc]ancelled/)
      expect(results[2].content).toMatch(/[Cc]ancelled/)
    })
  })
})


describe('near-miss tool calls', () => {
  it('runs a call whose tool name is mis-spelled, under the real name', async () => {
    h.script = [toolThenDone([call('runBash', { command: 'ls' })]), textThenDone('done')]
    const { events, history } = await drive()
    const use = events.find((e) => e.type === 'tool-use') as { block: ToolUse }
    expect(use.block.name).toBe('run_bash')
    expect(firstResults(history)[0].is_error).toBeFalsy()
  })

  it('unwraps a call envelope before the tool sees it', async () => {
    let seen: unknown
    h.toolHandlers.run_bash = (input) => { seen = input; return { content: 'ok' } }
    h.script = [
      toolThenDone([call('run_bash', { name: 'run_bash', arguments: { command: 'ls' } })]),
      textThenDone('done'),
    ]
    await drive()
    expect(seen).toEqual({ command: 'ls' })
  })

  it('still reports a name that resolves to nothing', async () => {
    h.script = [toolThenDone([call('frobnicate', {})]), textThenDone('done')]
    const { history } = await drive()
    const r = firstResults(history)[0]
    expect(r.is_error).toBe(true)
    expect(r.content).toContain('Unknown tool')
  })
})

// ---- plan mode -----------------------------------------------------------

describe('runAgent maxTurns from config', () => {
  function stoppedAfter(events: AgentEvent[]): string | undefined {
    const e = events.find((e) => e.type === 'error' && e.message.includes('Stopped after'))
    return e && e.type === 'error' ? e.message : undefined
  }

  it('uses a valid config value, floored', async () => {
    h.alwaysTool = true
    h.cfgMaxTurns = 3.7
    const { events } = await drive()
    expect(h.callIndex).toBe(3)
    expect(stoppedAfter(events)).toContain('Stopped after 3 ')
  })

  it.each([true, '3', 0.5, 0, -2, Number.NaN])('ignores an invalid config value (%s) and uses the default', async (v) => {
    h.alwaysTool = true
    h.cfgMaxTurns = v
    const { events } = await drive()
    expect(h.callIndex).toBe(100)
    expect(stoppedAfter(events)).toContain('Stopped after 100 ')
  })

  it('lets the maxTurns option win over config', async () => {
    h.alwaysTool = true
    h.cfgMaxTurns = 50
    await drive({ maxTurns: 2 })
    expect(h.callIndex).toBe(2)
  })
})
