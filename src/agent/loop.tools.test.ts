import { describe, it, expect, vi } from 'vitest'
import { appendFileSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import {
  h, drive, types, firstResults, assertBlockOrdering,
  textThenDone, toolThenDone, sayThenToolThenDone, call, asker, ranTool,
} from './loopHarness.js'
import type { AgentEvent, ForgeLiteMessage, ToolResultBlock, ToolUse } from './types.js'

describe('runAgent guards', () => {
  it('aborts with a repetition error when the stream loops on the same tail', async () => {
    const tail = 'x'.repeat(120)
    h.script = [[
      { content: tail, done: false },
      { content: tail, done: false },
      { content: tail, done: false },
      { content: tail, done: false },
      { content: tail, done: false },
      { content: '', done: true },
    ]]
    const { events } = await drive()
    const errors = events.filter((e) => e.type === 'error')
    expect(errors).toHaveLength(1)
    expect((errors[0] as { message: string }).message).toMatch(/repetition/i)
    expect(types(events)).not.toContain('done')
  })

  it('aborts with a loop-detected error on 3 identical assistant turns', async () => {
    h.toolHandlers.echo = () => ({ content: 'same' })
    const one = toolThenDone([call('echo', { fixed: true })])
    h.script = [one, one, one]
    const { events, history } = await drive()
    const errors = events.filter((e) => e.type === 'error')
    expect(errors).toHaveLength(1)
    expect((errors[0] as { message: string }).message).toMatch(/loop detected/i)
    expect(types(events)).not.toContain('done')
    // returned history must not dangle: the repeat-detected assistant turn is
    // never committed, so every assistant tool_use still has matching results.
    assertBlockOrdering(history)
    const last = history[history.length - 1]
    const lastBlocks = Array.isArray(last.content) ? last.content : []
    expect(lastBlocks.some((b) => b.type === 'tool_use')).toBe(false)
  })

  it('refuses a truncated (done_reason=length) tool call and steers to splitting, without running it', async () => {
    const echo = vi.fn(() => ({ content: 'RAN' }))
    h.toolHandlers.echo = echo
    h.script = [
      toolThenDone([call('echo', { path: 'big.ts', content: 'half' })], { done_reason: 'length' }),
      textThenDone('ok'),
    ]
    const { history } = await drive()
    assertBlockOrdering(history)
    expect(echo).not.toHaveBeenCalled()
    const result = firstResults(history)[0]
    expect(result.is_error).toBe(true)
    expect(result.content).toMatch(/cut off|split|smaller/i)
  })

  it('returns an error result for an unknown tool but keeps the pairing', async () => {
    h.script = [toolThenDone([call('nope')]), textThenDone('ok')]
    const { history } = await drive()
    assertBlockOrdering(history)
    const result = firstResults(history)[0]
    expect(result.is_error).toBe(true)
    expect(result.content).toContain('Unknown tool: nope')
  })

  it('denied permission emits permission-denied + one error result per use', async () => {
    h.decision = 'deny'
    h.script = [toolThenDone([call('echo'), call('run_bash')]), textThenDone('ok')]
    const { events, history } = await drive()
    assertBlockOrdering(history)
    expect(events.filter((e) => e.type === 'permission-denied')).toHaveLength(2)
    const results = firstResults(history)
    expect(results).toHaveLength(2)
    expect(results.every((r) => r.is_error && r.content.includes('Permission denied'))).toBe(true)
  })

  it('an invalid tool call yields an error result and does not run the tool', async () => {
    h.validateResult = 'path Required'
    const echo = vi.fn(() => ({ content: 'RAN' }))
    h.toolHandlers.echo = echo
    h.script = [toolThenDone([call('echo', {})]), textThenDone('ok')]
    const { history } = await drive()
    assertBlockOrdering(history)
    expect(echo).not.toHaveBeenCalled()
    expect(firstResults(history)[0].is_error).toBe(true)
  })
})

describe('runAgent output-cap nudge', () => {
  // A turn that spent the whole output cap thinking: no text, no tool call.
  const thoughtOut = [
    { content: '', thinking: 'hmm', done: false },
    { content: '', done: true, done_reason: 'length', prompt_eval_count: 1, eval_count: 1 },
  ]
  // A leaked text tool call, plain or also cut off by the cap.
  const leak = textThenDone('content:<|"|>ls -la<|"|>')
  const cutLeak = [
    { content: 'content:<|"|>ls -la', done: false },
    { content: '', done: true, done_reason: 'length', prompt_eval_count: 1, eval_count: 1 },
  ]

  /** Every user-side string the model sees: prompts, nudges and tool results. */
  function userTexts(history: ForgeLiteMessage[]): string[] {
    return history
      .filter((m) => m.role === 'user')
      .flatMap((m) =>
        typeof m.content === 'string'
          ? [m.content]
          : m.content.map((b) => (b.type === 'tool_result' ? b.content : b.type === 'text' ? b.text : '')),
      )
  }
  function count(history: ForgeLiteMessage[], needle: string): number {
    return userTexts(history).reduce((n, t) => n + t.split(needle).length - 1, 0)
  }
  function emptyAssistants(history: ForgeLiteMessage[]): ForgeLiteMessage[] {
    return history.filter(
      (m) =>
        m.role === 'assistant' &&
        (typeof m.content === 'string'
          ? m.content.trim() === ''
          : m.content.every((b) => b.type === 'text' && b.text.trim() === '')),
    )
  }
  /** No two messages in a row share a role — what strict chat templates demand. */
  function assertAlternates(history: ForgeLiteMessage[]): void {
    for (let i = 1; i < history.length; i++) expect(history[i].role).not.toBe(history[i - 1].role)
  }

  it('sends the model back when thinking used up the output cap, instead of erroring', async () => {
    h.script = [thoughtOut, textThenDone('answer')]
    const { events, history } = await drive()
    expect(count(history, 'output limit ran out')).toBe(1)
    expect(events).toContainEqual({ type: 'turn-end', stop_reason: 'end_turn' })
    expect(types(events)).not.toContain('error')
  })

  it('stops nudging after MAX_TRUNCATION_NUDGES and surfaces the empty response', async () => {
    h.script = [thoughtOut, thoughtOut, thoughtOut]
    const { events, history } = await drive()
    expect(h.callIndex).toBe(3)
    expect(types(events)).toContain('error')
    // The last empty turn is dropped too, or the saved session 400s next time.
    expect(emptyAssistants(history)).toHaveLength(0)
  })

  it('folds the nudge into the prompt instead of leaving an empty assistant message', async () => {
    h.script = [thoughtOut, textThenDone('answer')]
    const { history } = await drive()
    expect(emptyAssistants(history)).toHaveLength(0)
    expect(history.map((m) => m.role)).toEqual(['user', 'assistant'])
    expect(history[0].content).toMatch(/^hi\n\nYour output limit ran out/)
  })

  it('folds the nudge into the last tool result after a tool turn, keeping roles alternating', async () => {
    h.script = [toolThenDone([call('echo')]), thoughtOut, textThenDone('answer')]
    const { history } = await drive()
    assertAlternates(history)
    assertBlockOrdering(history)
    const result = firstResults(history)[0]
    expect(result.content).toMatch(/^echo ok\n\nYour output limit ran out/)
  })

  it('restates the user request instead of pushing the model to act', async () => {
    h.script = [thoughtOut, textThenDone('answer')]
    const { history } = await drive({ userText: 'explain what Navigation.tsx does' })
    const nudge = history[0].content as string
    expect(nudge).toContain(`The user's request is still: "explain what Navigation.tsx does"`)
    expect(nudge).toContain('Do not start work the user did not ask for')
    expect(nudge).not.toMatch(/next concrete step/)
  })

  it('tells a cut-off reply to continue the reply, not to call a tool', async () => {
    h.script = [
      [
        { content: 'Navigation.tsx renders the top bar and', done: false },
        { content: '', done: true, done_reason: 'length', prompt_eval_count: 1, eval_count: 1 },
      ],
      textThenDone(' the search box.'),
    ]
    const { history } = await drive()
    expect(count(history, 'Continue it from where it stopped')).toBe(1)
    expect(count(history, 'call a tool')).toBe(0)
  })

  it('does not mutate the history the caller passed in', async () => {
    const prior: ForgeLiteMessage[] = [
      { role: 'user', content: 'earlier' },
      { role: 'assistant', content: [{ type: 'text', text: 'ok' }] },
    ]
    h.script = [thoughtOut, textThenDone('answer')]
    await drive({ history: prior })
    expect(prior).toEqual([
      { role: 'user', content: 'earlier' },
      { role: 'assistant', content: [{ type: 'text', text: 'ok' }] },
    ])
  })

  it('a turn that ran a tool resets the budget', async () => {
    // Two cut-offs on either side of a tool turn: without the reset the third
    // would exceed MAX_TRUNCATION_NUDGES and end in the empty-response error.
    h.script = [thoughtOut, toolThenDone([call('echo')]), thoughtOut, thoughtOut, textThenDone('answer')]
    const { events, history } = await drive()
    expect(count(history, 'output limit ran out')).toBe(3)
    expect(types(events)).not.toContain('error')
    expect(events).toContainEqual({ type: 'turn-end', stop_reason: 'end_turn' })
  })

  it('a leak turn does not reset the budget', async () => {
    // Otherwise alternating leaks and cut-offs would refill it until maxTurns.
    h.script = [thoughtOut, leak, thoughtOut, leak, thoughtOut]
    const { events, history } = await drive()
    expect(count(history, 'output limit ran out')).toBe(2)
    expect(types(events)).toContain('error')
  })

  it('treats a cut-off leaked tool call as a leak, not prose to continue', async () => {
    h.script = [cutLeak, textThenDone('answer')]
    const { history } = await drive()
    expect(count(history, 'function-calling interface')).toBe(1)
    expect(count(history, 'Continue exactly where you stopped')).toBe(0)
  })

  it('still does not continue a cut-off leak once the leak nudges are spent', async () => {
    h.script = [cutLeak, cutLeak, cutLeak, textThenDone('unreached')]
    const { events, history } = await drive()
    expect(h.callIndex).toBe(3)
    expect(count(history, 'function-calling interface')).toBe(2)
    expect(count(history, 'Continue exactly where you stopped')).toBe(0)
    expect(events).toContainEqual({ type: 'turn-end', stop_reason: 'end_turn' })
  })
})

describe('runAgent leaked-tool-call nudge', () => {
  it('nudges a leaked text call, bounded by MAX_LEAK_NUDGES, then ends cleanly', async () => {
    // Every turn the model leaks a call in a syntax the parser can't extract
    // (the <|"|> sentinel, no call:NAME wrapper) → tool_uses stays empty, so the
    // leak-detector fires instead of a real tool call being run.
    const leak = textThenDone('content:<|"|>ls -la<|"|>')
    h.script = [leak, leak, leak]
    const { events, history } = await drive()

    // exactly two nudge messages pushed into history (bounded)
    const nudges = history.filter(
      (m) => m.role === 'user' && typeof m.content === 'string' && m.content.includes('function-calling interface'),
    )
    expect(nudges).toHaveLength(2)

    const t = types(events)
    expect(events).toContainEqual({ type: 'turn-end', stop_reason: 'end_turn' })
    expect(t).toContain('done')
    expect(t).not.toContain('error')
  })
})


describe('repair telemetry', () => {
  it('reports the tool name it had to resolve', async () => {
    h.script = [toolThenDone([call('runBash', { command: 'ls' })]), textThenDone('done')]
    const { events } = await drive()
    const repairs = events.filter((e) => e.type === 'tool-repair')
    expect(repairs).toHaveLength(1)
    expect((repairs[0] as { name: string }).name).toBe('run_bash')
    expect((repairs[0] as { repairs: string[] }).repairs).toContain('name: runBash → run_bash')
  })

  it('reports an unwrapped envelope, keyed to the call it repaired', async () => {
    h.script = [
      toolThenDone([call('run_bash', { name: 'run_bash', arguments: { command: 'ls' } })]),
      textThenDone('done'),
    ]
    const { events } = await drive()
    const repair = events.find((e) => e.type === 'tool-repair') as
      | { tool_use_id: string; repairs: string[] }
      | undefined
    const use = events.find((e) => e.type === 'tool-use') as { block: ToolUse }
    expect(repair?.repairs).toContain('unwrapped call envelope')
    expect(repair?.tool_use_id).toBe(use.block.id)
  })

  it('stays silent on a call that arrived clean', async () => {
    h.script = [toolThenDone([call('run_bash', { command: 'ls' })]), textThenDone('done')]
    const { events } = await drive()
    expect(types(events)).not.toContain('tool-repair')
  })
})

// ---- repeat-failure gate -------------------------------------------------

/**
 * The failure the other guards miss. Stream repetition and the identical-turn
 * check both need consecutive repeats; the run-killing shape alternates —
 * edit fails, read, the SAME edit fails, read — so no two turns in a row match
 * and the model happily burns every remaining turn on it.
 */
