import { describe, it, expect, afterEach, beforeEach, vi } from 'vitest'
import { appendFileSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import type { AgentEvent, ForgeLiteMessage, ToolResultBlock, ToolUse } from './types.js'

// Shared mutable state for the mocked modules. Declared via vi.hoisted so the
// vi.mock factories (which are hoisted above imports) can reference it.
const hoistedState = vi.hoisted(() => ({
  // script[i] = the chunk sequence chat() yields on its i-th call this test.
  script: [] as Array<Array<Record<string, unknown>>>,
  callIndex: 0,
  // When a script slot is missing, emit a tool call (unique input per turn so
  // the identical-output guard never fires) instead of ending. Drives MAX_TURNS.
  alwaysTool: false,
  // name -> handler; falls back to `${name} ok`.
  toolHandlers: {} as Record<string, (input: unknown) => unknown>,
  // permission decision for every call.
  decision: 'allow' as 'allow' | 'deny',
  // How many times check() was consulted — proves we stop asking after a cancel.
  checkCalls: 0,
  // Runs inside check(); lets a test cancel the turn mid-permission-prompt.
  onCheck: undefined as undefined | (() => void),
  // validateInput result: null = valid.
  validateResult: null as string | null,
  // config.decider for the run. Unset = the stop gate is off, which is the
  // default every other test in this file relies on.
  decider: undefined as undefined | { model?: string },
  // What stopGate returns each time it is consulted; shift()ed, and a missing
  // entry means "no opinion". Calls are recorded for the tests that pin what
  // the gate is shown.
  gateAnswers: [] as Array<string | null>,
  gateCalls: [] as Array<{ userText: string; finalText: string }>,
  // config.maxTurns for the run, typed loosely so a test can feed it the junk
  // a hand-edited config.json might hold. Unset = not in config.
  cfgMaxTurns: undefined as unknown,
}))

/** Shared mutable state for the mocked modules (exported for test files). */
export const h = hoistedState

vi.mock('../llm/client.js', () => ({
  chat: async function* (
    _model: string,
    _messages: unknown,
    _tools: unknown,
    opts?: { signal?: AbortSignal },
  ) {
    const i = h.callIndex++
    if (opts?.signal?.aborted) return
    let chunks = h.script[i]
    if (!chunks) {
      chunks = h.alwaysTool
        ? [
            { content: '', done: false, tool_calls: [{ function: { name: 'echo', arguments: { n: i } } }] },
            { content: '', done: true, prompt_eval_count: 1, eval_count: 1 },
          ]
        : [{ content: '', done: true, prompt_eval_count: 1, eval_count: 1 }]
    }
    for (const c of chunks) {
      if (opts?.signal?.aborted) return
      yield c
    }
  },
}))

const KNOWN = ['echo', 'run_bash', 'read_file', 'edit_file', 'write_file', 'exit_plan_mode']
// What the real registry advertises while planning — mirrored here so the
// loop's plan enforcement is exercised against the same set it ships with.
const PLAN_TOOLS = ['read_file', 'run_bash', 'exit_plan_mode']
function makeTool(name: string) {
  return {
    name,
    description: '',
    input_schema: { type: 'object', properties: {} },
    handler: async (input: unknown) => {
      const fn = h.toolHandlers[name]
      return fn ? fn(input) : { content: `${name} ok` }
    },
  }
}
vi.mock('../tools/registry.js', () => ({
  TOOLS: [makeTool('echo'), makeTool('run_bash')],
  getTool: (name: string) => (KNOWN.includes(name) ? makeTool(name) : undefined),
  toOllamaTools: () => [],
  toolsForMode: (mode: string) =>
    (mode === 'plan' ? PLAN_TOOLS : ['echo', 'run_bash']).map(makeTool),
}))

vi.mock('../tools/validate.js', () => ({
  validateInput: () => h.validateResult,
  exampleInput: () => '{}',
}))

vi.mock('../prompt/system.js', () => ({ buildSystemPrompt: () => 'SYS' }))
vi.mock('../prompt/context.js', () => ({ loadProjectContext: () => '' }))
// Only check() is faked. isReadOnlyCommand is a pure classifier with no I/O,
// and plan mode's whole boundary rests on it — a stub here would test the stub.
vi.mock('../permissions/policy.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../permissions/policy.js')>()),
  check: async () => {
    h.checkCalls++
    h.onCheck?.()
    return h.decision
  },
}))
vi.mock('./decide.js', () => ({
  deciderEnabled: (cfg: { model?: string } | undefined) => !!cfg?.model,
  stopGate: async (input: { userText: string; finalText: string }) => {
    h.gateCalls.push({ userText: input.userText, finalText: input.finalText })
    return h.gateAnswers.shift() ?? null
  },
}))
vi.mock('../config.js', () => ({
  loadConfig: () => ({
    effort: 'medium',
    ...(h.decider ? { decider: h.decider } : {}),
    ...(h.cfgMaxTurns !== undefined ? { maxTurns: h.cfgMaxTurns } : {}),
  }),
  EFFORT_OPTIONS: { medium: { num_predict: -1, temperature: 0.5 } },
  DEFAULT_NUM_CTX_CAP: 8192,
}))

// Imported after the mocks are registered. adapter.js is intentionally NOT
// mocked — the real block assembly is part of what we're pinning.
const { runAgent } = await import('./loop.js')

// ---- helpers -------------------------------------------------------------

export function textThenDone(text: string): Array<Record<string, unknown>> {
  return [
    { content: text, done: false },
    { content: '', done: true, prompt_eval_count: 3, eval_count: 5 },
  ]
}
export function toolThenDone(
  calls: Array<{ function: { name: string; arguments: Record<string, unknown> } }>,
  doneExtra: Record<string, unknown> = {},
): Array<Record<string, unknown>> {
  return [
    { content: '', done: false, tool_calls: calls },
    { content: '', done: true, prompt_eval_count: 3, eval_count: 5, ...doneExtra },
  ]
}
/**
 * Same tool call, different surrounding text — so the turn signature differs and
 * the identical-turn guard stays out of the way. That is what lets a test
 * exercise a call repeating across NON-consecutive turns, which is the shape the
 * repeat-failure gate exists for.
 */
export function sayThenToolThenDone(
  text: string,
  calls: Array<{ function: { name: string; arguments: Record<string, unknown> } }>,
): Array<Record<string, unknown>> {
  return [
    { content: text, done: false },
    { content: '', done: false, tool_calls: calls },
    { content: '', done: true, prompt_eval_count: 3, eval_count: 5 },
  ]
}
export function call(name: string, args: Record<string, unknown> = {}) {
  return { function: { name, arguments: args } }
}

export interface DriveResult {
  events: AgentEvent[]
  history: ForgeLiteMessage[]
}
export async function drive(overrides: Partial<Parameters<typeof runAgent>[0]> = {}): Promise<DriveResult> {
  const gen = runAgent({
    model: 'm',
    cwd: '/tmp',
    history: [],
    userText: 'hi',
    permissions: {} as never,
    ...overrides,
  })
  const events: AgentEvent[] = []
  let res = await gen.next()
  while (!res.done) {
    events.push(res.value)
    res = await gen.next()
  }
  return { events, history: res.value }
}

export function types(events: AgentEvent[]): string[] {
  return events.map((e) => e.type)
}

/** tool_result blocks of the message following the first assistant tool_use. */
export function firstResults(history: ForgeLiteMessage[]): ToolResultBlock[] {
  const i = history.findIndex(
    (m) => m.role === 'assistant' && Array.isArray(m.content) && m.content.some((b) => b.type === 'tool_use'),
  )
  return history[i + 1].content as ToolResultBlock[]
}

/**
 * Core block-ordering invariant the model contract depends on: every assistant
 * message carrying tool_use blocks is immediately followed by a user message
 * whose tool_result blocks are one-per-use, in the same order, with matching ids.
 */
export function assertBlockOrdering(history: ForgeLiteMessage[]): void {
  for (let i = 0; i < history.length; i++) {
    const m = history[i]
    if (m.role !== 'assistant' || !Array.isArray(m.content)) continue
    const uses = m.content.filter((b): b is ToolUse => b.type === 'tool_use')
    if (uses.length === 0) continue
    const next = history[i + 1]
    expect(next, 'assistant tool_use must be followed by a message').toBeDefined()
    expect(next.role).toBe('user')
    expect(Array.isArray(next.content)).toBe(true)
    const results = (next.content as ToolResultBlock[]).filter((b) => b.type === 'tool_result')
    expect(results).toHaveLength(uses.length)
    results.forEach((r, idx) => expect(r.tool_use_id).toBe(uses[idx].id))
  }
}

beforeEach(() => {
  h.script = []
  h.callIndex = 0
  h.alwaysTool = false
  h.toolHandlers = {}
  h.decision = 'allow'
  h.checkCalls = 0
  h.onCheck = undefined
  h.validateResult = null
  h.decider = undefined
  h.gateAnswers = []
  h.gateCalls = []
  h.cfgMaxTurns = undefined
})

// ---- invariants ----------------------------------------------------------

/**
 * A permissions context whose `ask` always answers the same way, recording how
 * many times it was consulted. Plan approval goes through `ask` directly rather
 * than through check(), so these two counters distinguish the paths.
 */
export function asker(answer: 'yes' | 'no' | 'always') {
  const calls: string[] = []
  return {
    calls,
    permissions: {
      ask: async (toolName: string) => {
        calls.push(toolName)
        return answer
      },
    } as never,
  }
}

/** Did the run execute this tool's handler? */
export function ranTool(name: string, ran: string[]): boolean {
  return ran.includes(name)
}


