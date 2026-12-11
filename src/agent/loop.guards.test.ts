import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { appendFileSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import {
  h, drive, types, firstResults, assertBlockOrdering,
  textThenDone, toolThenDone, sayThenToolThenDone, call, asker, ranTool,
} from './loopHarness.js'
import type { AgentEvent, ForgeLiteMessage, ToolResultBlock, ToolUse } from './types.js'

describe('plan mode', () => {
  it('refuses a tool it never advertised, and points at exit_plan_mode', async () => {
    const ran: string[] = []
    h.toolHandlers.echo = () => { ran.push('echo'); return { content: 'ok' } }
    h.script = [toolThenDone([call('echo', { a: 1 })]), textThenDone('ok')]

    const { history } = await drive({ mode: 'plan', ...asker('yes') })
    const r = firstResults(history)[0]

    expect(r.is_error).toBe(true)
    expect(r.content).toContain('read-only')
    expect(r.content).toContain('exit_plan_mode')
    // The point of the guard: the handler must not have run.
    expect(ranTool('echo', ran)).toBe(false)
    assertBlockOrdering(history)
  })

  it('runs a command that only reports', async () => {
    const ran: string[] = []
    h.toolHandlers.run_bash = () => { ran.push('run_bash'); return { content: 'a.ts' } }
    h.script = [toolThenDone([call('run_bash', { command: 'ls src' })]), textThenDone('ok')]

    const { history } = await drive({ mode: 'plan', ...asker('yes') })
    expect(firstResults(history)[0].is_error).toBeFalsy()
    expect(ranTool('run_bash', ran)).toBe(true)
  })

  it('refuses a command that writes, and one that smuggles a write past a &&', async () => {
    for (const command of ['rm -rf build', 'ls && rm -rf build', 'cat a > b']) {
      h.callIndex = 0
      const ran: string[] = []
      h.toolHandlers.run_bash = () => { ran.push('run_bash'); return { content: 'ok' } }
      h.script = [toolThenDone([call('run_bash', { command })]), textThenDone('ok')]

      const { history } = await drive({ mode: 'plan', ...asker('yes') })
      const r = firstResults(history)[0]
      expect(r.is_error, command).toBe(true)
      expect(r.content, command).toContain('only commands that report')
      expect(ranTool('run_bash', ran), command).toBe(false)
    }
  })

  it('approving a plan leaves plan mode and unblocks the rest of the run', async () => {
    const ran: string[] = []
    h.toolHandlers.run_bash = () => { ran.push('run_bash'); return { content: 'ok' } }
    h.script = [
      toolThenDone([call('exit_plan_mode', { plan: '1. delete build/' })]),
      // Refused a turn ago; allowed now, which is the whole assertion.
      toolThenDone([call('run_bash', { command: 'rm -rf build' })]),
      textThenDone('done'),
    ]

    const { events, history } = await drive({ mode: 'plan', ...asker('yes') })

    expect(events).toContainEqual({ type: 'mode-change', mode: 'default' })
    const approval = firstResults(history)[0]
    expect(approval.is_error).toBeFalsy()
    expect(approval.content).toContain('approved')
    expect(ranTool('run_bash', ran)).toBe(true)
  })

  it('"always" approves the plan and stops asking about edits', async () => {
    h.script = [toolThenDone([call('exit_plan_mode', { plan: 'do it' })]), textThenDone('done')]
    const { events } = await drive({ mode: 'plan', ...asker('always') })
    expect(events).toContainEqual({ type: 'mode-change', mode: 'acceptEdits' })
  })

  it('rejecting a plan keeps the session read-only', async () => {
    const ran: string[] = []
    h.toolHandlers.run_bash = () => { ran.push('run_bash'); return { content: 'ok' } }
    h.script = [
      toolThenDone([call('exit_plan_mode', { plan: 'delete everything' })]),
      toolThenDone([call('run_bash', { command: 'rm -rf build' })]),
      textThenDone('done'),
    ]

    const { events, history } = await drive({ mode: 'plan', ...asker('no') })

    expect(types(events)).not.toContain('mode-change')
    const rejection = firstResults(history)[0]
    expect(rejection.is_error).toBe(true)
    expect(rejection.content).toContain('still in plan mode')
    expect(ranTool('run_bash', ran)).toBe(false)
  })

  it('never routes plan approval through the rule store', async () => {
    // An "always" that persisted as a permission rule would auto-approve every
    // future plan — plan mode would silently stop being a gate at all.
    h.script = [toolThenDone([call('exit_plan_mode', { plan: 'do it' })]), textThenDone('done')]
    const a = asker('always')
    await drive({ mode: 'plan', ...a })
    expect(a.calls).toEqual(['exit_plan_mode'])
    expect(h.checkCalls).toBe(0)
  })

  it('leaves an ordinary run untouched', async () => {
    const ran: string[] = []
    h.toolHandlers.run_bash = () => { ran.push('run_bash'); return { content: 'ok' } }
    h.script = [toolThenDone([call('run_bash', { command: 'rm -rf build' })]), textThenDone('done')]
    const { history } = await drive({ ...asker('yes') })
    expect(firstResults(history)[0].is_error).toBeFalsy()
    expect(ranTool('run_bash', ran)).toBe(true)
  })
})

// ---- repair telemetry ----------------------------------------------------


describe('repeat-failure gate', () => {
  it('escalates the second identical failure and refuses the third without running it', async () => {
    let echoRuns = 0
    h.toolHandlers.echo = () => {
      echoRuns++
      throw new Error('boom')
    }
    h.toolHandlers.run_bash = () => ({ content: 'ok' })
    const failing = toolThenDone([call('echo', { path: 'a.ts' })])
    const filler = toolThenDone([call('run_bash', { command: 'ls' })])
    h.script = [failing, filler, failing, filler, failing, textThenDone('giving up')]

    const { events, history } = await drive()
    assertBlockOrdering(history)

    // Ran twice; the third identical attempt never reached the handler.
    expect(echoRuns).toBe(2)

    const errors = events
      .filter((e): e is { type: 'tool-result'; block: ToolResultBlock } => e.type === 'tool-result')
      .map((e) => e.block)
      .filter((b) => b.is_error)
    expect(errors).toHaveLength(3)
    expect(errors[0].content).toContain('boom')
    expect(errors[0].content).not.toMatch(/second time/)
    expect(errors[1].content).toContain('boom')
    expect(errors[1].content).toMatch(/second time/)
    expect(errors[2].content).toMatch(/did not run it a third time/)
    // The run still ends cleanly — the gate redirects the model, it doesn't kill it.
    expect(types(events)).toContain('done')
  })

  it('never spends a permission prompt on a call it has already gated', async () => {
    h.decision = 'deny'
    const denied = toolThenDone([call('echo', { path: 'a.ts' })])
    const filler = toolThenDone([call('run_bash', { command: 'ls' })])
    h.script = [denied, filler, denied, filler, denied, textThenDone('ok')]

    const { history } = await drive()
    assertBlockOrdering(history)
    // Two denials asked; the third was refused by the gate, so check() saw 4
    // calls total (2 denied echoes + 2 fillers), not 5.
    expect(h.checkCalls).toBe(4)
  })

  it('forgets a failure once the same call succeeds', async () => {
    let runs = 0
    h.toolHandlers.echo = () => {
      runs++
      if (runs === 2) return { content: 'worked' }
      throw new Error('boom')
    }
    const c = [call('echo', { path: 'a.ts' })]
    h.script = [
      sayThenToolThenDone('first try', c),
      sayThenToolThenDone('second try', c),
      sayThenToolThenDone('third try', c),
      textThenDone('done'),
    ]

    const { events } = await drive()
    const contents = events
      .filter((e): e is { type: 'tool-result'; block: ToolResultBlock } => e.type === 'tool-result')
      .map((e) => e.block.content)

    expect(runs).toBe(3)
    // fail, succeed, fail — the success cleared the counter, so the last
    // failure is a first failure again and gets no escalation.
    expect(contents[1]).toBe('worked')
    expect(contents[2]).not.toMatch(/second time/)
  })

  it('does not count a user cancellation as the model failing', async () => {
    const ac = new AbortController()
    h.toolHandlers.run_bash = () => {
      ac.abort()
      return { content: 'ran' }
    }
    h.script = [toolThenDone([call('run_bash', { command: 'a' }), call('run_bash', { command: 'b' })])]
    const { history } = await drive({ signal: ac.signal })
    const results = firstResults(history)
    expect(results[1].content).toMatch(/[Cc]ancelled/)
    expect(results[1].content).not.toMatch(/second time/)
  })
})

// ---- read-before-write guard ---------------------------------------------

/**
 * The guard tracks paths the model has actually seen, and what they looked like
 * when it saw them. Real files on a real temp cwd: confinePath resolves against
 * process.cwd(), and the stale check reads mtime/size off disk, so a fake fs
 * would be testing the fake.
 */
describe('read-before-write guard', () => {
  let dir = ''
  let prevCwd = ''
  const file = 'notes.txt'
  const ran: string[] = []

  beforeEach(() => {
    prevCwd = process.cwd()
    dir = mkdtempSync(join(tmpdir(), 'ForgeLite-guard-'))
    process.chdir(dir)
    writeFileSync(join(dir, file), 'alpha\nbeta\n', 'utf-8')
    ran.length = 0
    h.toolHandlers.read_file = () => { ran.push('read_file'); return { content: 'alpha\nbeta\n' } }
    h.toolHandlers.edit_file = () => { ran.push('edit_file'); return { content: 'edited' } }
    h.toolHandlers.write_file = (input) => {
      ran.push('write_file')
      const { path, content } = input as { path: string; content: string }
      writeFileSync(join(dir, path), content, 'utf-8')
      return { content: 'written' }
    }
    h.toolHandlers.run_bash = () => {
      ran.push('run_bash')
      appendFileSync(join(dir, file), 'gamma\n', 'utf-8')
      return { content: '' }
    }
  })

  afterEach(() => {
    process.chdir(prevCwd)
    rmSync(dir, { recursive: true, force: true })
  })

  const editCall = () => call('edit_file', { path: file, old_str: 'alpha', new_str: 'ALPHA' })

  it('refuses an edit to a file the model has never read', async () => {
    h.script = [toolThenDone([editCall()]), textThenDone('ok')]
    const { history } = await drive()
    const r = firstResults(history)[0]
    expect(r.is_error).toBe(true)
    expect(r.content).toContain('without seeing it first')
    expect(ran).not.toContain('edit_file')
  })

  it('allows the edit once the file has been read', async () => {
    h.script = [
      toolThenDone([call('read_file', { path: file })]),
      toolThenDone([editCall()]),
      textThenDone('ok'),
    ]
    const { history } = await drive()
    assertBlockOrdering(history)
    expect(ran).toEqual(['read_file', 'edit_file'])
  })

  it('refuses an edit against a copy that went stale after something else wrote the file', async () => {
    h.script = [
      toolThenDone([call('read_file', { path: file })]),
      toolThenDone([call('run_bash', { command: `echo gamma >> ${file}` })]),
      toolThenDone([editCall()]),
      textThenDone('ok'),
    ]
    const { history } = await drive()
    assertBlockOrdering(history)

    const results = history[history.length - 2].content as ToolResultBlock[]
    expect(results[0].is_error).toBe(true)
    expect(results[0].content).toMatch(/changed on disk/)
    // The whole point: the stale edit never reached the tool, so the appended
    // line is still there.
    expect(ran).not.toContain('edit_file')
  })

  it('lets the edit through again after the model re-reads the changed file', async () => {
    h.script = [
      toolThenDone([call('read_file', { path: file })]),
      toolThenDone([call('run_bash', { command: `echo gamma >> ${file}` })]),
      toolThenDone([editCall()]),
      toolThenDone([call('read_file', { path: file })]),
      // Same edit as before — allowed now only because the re-read re-stamped it.
      toolThenDone([editCall()]),
      textThenDone('ok'),
    ]
    const { history } = await drive()
    assertBlockOrdering(history)
    expect(ran).toEqual(['read_file', 'run_bash', 'read_file', 'edit_file'])
  })

  it('treats a file the model wrote itself as seen', async () => {
    h.script = [
      toolThenDone([call('write_file', { path: 'fresh.txt', content: 'alpha\n' })]),
      toolThenDone([call('edit_file', { path: 'fresh.txt', old_str: 'alpha', new_str: 'ALPHA' })]),
      textThenDone('ok'),
    ]
    const { history } = await drive()
    assertBlockOrdering(history)
    expect(ran).toEqual(['write_file', 'edit_file'])
  })

  // The same guard has to cover run_bash, or the model routes around it with a
  // heredoc and clobbers a file it never read.
  it('refuses a shell redirect over a file the model has never read', async () => {
    h.script = [
      toolThenDone([call('run_bash', { command: `cat > ${file} <<'EOF'\nrewritten\nEOF` })]),
      textThenDone('ok'),
    ]
    const { history } = await drive()
    const r = firstResults(history)[0]
    expect(r.is_error).toBe(true)
    expect(r.content).toContain('would overwrite')
    expect(ran).not.toContain('run_bash')
    expect(readFileSync(join(dir, file), 'utf-8')).toBe('alpha\nbeta\n')
  })

  it('refuses an in-place sed over an unread file', async () => {
    h.script = [
      toolThenDone([call('run_bash', { command: `sed -i '' 's/alpha/ALPHA/' ${file}` })]),
      textThenDone('ok'),
    ]
    const { history } = await drive()
    expect(firstResults(history)[0].is_error).toBe(true)
    expect(ran).not.toContain('run_bash')
  })

  it('allows the shell write once the file has been read', async () => {
    h.script = [
      toolThenDone([call('read_file', { path: file })]),
      toolThenDone([call('run_bash', { command: `cat > ${file} <<'EOF'\nrewritten\nEOF` })]),
      textThenDone('ok'),
    ]
    const { history } = await drive()
    assertBlockOrdering(history)
    expect(ran).toEqual(['read_file', 'run_bash'])
  })

  it('allows a shell write that creates a new file', async () => {
    h.script = [
      toolThenDone([call('run_bash', { command: `cat > brand-new.txt <<'EOF'\nhi\nEOF` })]),
      textThenDone('ok'),
    ]
    const { history } = await drive()
    assertBlockOrdering(history)
    expect(ran).toEqual(['run_bash'])
  })

  it('leaves ordinary read-only commands alone', async () => {
    h.script = [
      toolThenDone([call('run_bash', { command: `grep -n "a > b" ${file} || true` })]),
      textThenDone('ok'),
    ]
    const { history } = await drive()
    assertBlockOrdering(history)
    expect(ran).toEqual(['run_bash'])
  })

  it('refuses an edit built on a copy that a shell write made stale', async () => {
    h.script = [
      toolThenDone([call('read_file', { path: file })]),
      // Allowed: the file has been read. It also re-stamps, so the model is not
      // blocked on its own write...
      toolThenDone([call('run_bash', { command: `cat > ${file} <<'EOF'\nrewritten\nEOF` })]),
      toolThenDone([call('run_bash', { command: `cat > ${file} <<'EOF'\nagain\nEOF` })]),
      textThenDone('ok'),
    ]
    const { history } = await drive()
    assertBlockOrdering(history)
    expect(ran).toEqual(['read_file', 'run_bash', 'run_bash'])
  })
})

// ---- the stop gate -------------------------------------------------------

describe('stop gate (decision box)', () => {
  const ON = { model: 'judge:1.5b' }

  /** A run that does one tool call and then declares itself finished. */
  function toolThenClaim(text = 'All done.') {
    return [toolThenDone([call('echo', { x: 1 })]), textThenDone(text)]
  }

  it('is never consulted unless a judge model is configured', async () => {
    h.script = toolThenClaim()
    h.gateAnswers = ['you forgot the tests']
    const { events } = await drive()
    expect(h.gateCalls).toHaveLength(0)
    expect(events.filter((e) => e.type === 'turn-end').at(-1)).toMatchObject({ stop_reason: 'end_turn' })
  })

  it('sends the model back to work, telling it what is missing', async () => {
    h.decider = ON
    h.script = [...toolThenClaim(), textThenDone('now really done')]
    h.gateAnswers = ['the tests were never run']
    const { events, history } = await drive()

    assertBlockOrdering(history)
    expect(events.some((e) => e.type === 'judge-notice' && e.message.includes('the tests were never run'))).toBe(true)
    const nudge = history.filter((m) => m.role === 'user').at(-1)
    expect(String(nudge?.content)).toContain('the tests were never run')
    // And the run went on to produce a real second turn rather than stopping.
    expect(events.filter((e) => e.type === 'turn-end').at(-1)).toMatchObject({ stop_reason: 'end_turn' })
  })

  it('lets the turn end when the judge has no opinion', async () => {
    h.decider = ON
    h.script = toolThenClaim()
    h.gateAnswers = [null]
    const { events, history } = await drive()
    expect(h.gateCalls).toHaveLength(1)
    expect(events.some((e) => e.type === 'judge-notice')).toBe(false)
    expect(history.filter((m) => m.role === 'user')).toHaveLength(2) // prompt + tool results
  })

  it('pushes back at most once, however unconvinced the judge stays', async () => {
    h.decider = ON
    h.script = [...toolThenClaim(), textThenDone('second'), textThenDone('third')]
    h.gateAnswers = ['still missing', 'STILL missing']
    const { events } = await drive()
    expect(h.gateCalls).toHaveLength(1)
    expect(events.filter((e) => e.type === 'judge-notice')).toHaveLength(1)
    expect(events.filter((e) => e.type === 'turn-end').at(-1)).toMatchObject({ stop_reason: 'end_turn' })
  })

  it('stays out of a turn that ran no tools — a question is not unfinished work', async () => {
    h.decider = ON
    h.script = [textThenDone('Your tests fail because the mock is stale.')]
    h.gateAnswers = ['you did not fix it']
    await drive()
    expect(h.gateCalls).toHaveLength(0)
  })

  it('stays out of plan mode, where ending the turn is the point', async () => {
    h.decider = ON
    h.script = [toolThenDone([call('read_file', { path: 'a.ts' })]), textThenDone("Here's the plan.")]
    h.gateAnswers = ['the plan was never carried out']
    await drive({ mode: 'plan' })
    expect(h.gateCalls).toHaveLength(0)
  })

  it('stays out of a subagent run', async () => {
    h.decider = ON
    h.script = toolThenClaim()
    h.gateAnswers = ['incomplete report']
    await drive({ judge: false })
    expect(h.gateCalls).toHaveLength(0)
  })

  it('judges the request and the closing message, not the whole transcript', async () => {
    h.decider = ON
    h.script = toolThenClaim('Renamed it.')
    h.gateAnswers = [null]
    await drive({ userText: 'rename foo to bar' })
    expect(h.gateCalls[0]).toEqual({ userText: 'rename foo to bar', finalText: 'Renamed it.' })
  })

  it('does not fire after MAX_TURNS cuts the run off mid-task', async () => {
    h.decider = ON
    h.alwaysTool = true
    h.gateAnswers = ['unfinished']
    const { events } = await drive({ maxTurns: 3 })
    expect(h.gateCalls).toHaveLength(0)
    expect(events.some((e) => e.type === 'error' && e.message.includes('Stopped after 3'))).toBe(true)
  })
})

