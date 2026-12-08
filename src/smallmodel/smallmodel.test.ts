import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import { mkdtempSync, mkdirSync, rmSync, writeFileSync, existsSync, readFileSync } from 'fs'
import { join } from 'path'
import { tmpdir } from 'os'
import { detectProfile, matchKnownProfile, parseModelSize } from './profiles.js'
import { classifyTask, toolsForCategory, CORE_TOOL_NAMES } from './routing.js'
import { capToolResult } from './budget.js'
import { ToolTrustTracker } from './trust.js'
import { DedupCache, dedupKey } from './dedup.js'
import { parseLiquidToolCalls } from './liquid.js'
import { QualityMonitor } from './quality.js'
import { EarlyStopDetector } from './earlyStop.js'
import { adaptTemperature } from './adaptiveTemp.js'
import { AdaptiveModelRouter, tierFromEnv } from './adaptiveRouter.js'
import { applyThinkingBudget, capThinking } from './thinking.js'
import { compatModel, compatBaseUrl, parseDotEnv, parseModelToml } from './envCompat.js'
import { ContractStore, isDone, parseAssertions, formatContractStatus } from './contract.js'
import { summarizeTrace, summarizeStep } from './evidence.js'
import { hybridSearch, tokenize, compilePattern } from '../tools/hybrid_search.js'
import { extractMarkedFile, isNotFoundResult } from '../tools/patch.js'
import { getBoneScriptGuide, shouldUseBoneScript } from '../tools/bone.js'
import { escapesCwd } from './shellSession.js'

describe('profiles', () => {
  it('parses size tags including MoE active params', () => {
    expect(parseModelSize('qwen3:8b')).toEqual({ paramsB: 8, activeParamsB: null })
    expect(parseModelSize('qwen3.6-35b-a3b')).toEqual({ paramsB: 35, activeParamsB: 3 })
    expect(parseModelSize('some-api-model')).toEqual({ paramsB: null, activeParamsB: null })
  })

  it('marks small local models and leaves frontier models alone', () => {
    expect(detectProfile('qwen3:8b', 16384).smallModel).toBe(true)
    expect(detectProfile('llama.cpp-gemma-4-26b', 65536).smallModel).toBe(true)
    const frontier = detectProfile('claude-opus-5', 200000)
    expect(frontier.smallModel).toBe(false)
    expect(frontier.thinkingBudget).toBe(-1)
  })

  it('matches known families with longest key', () => {
    expect(matchKnownProfile('gemma-4-e4b-it')?.maxOutput).toBe(8192)
    expect(matchKnownProfile('codellama-13b')?.supportsToolCalling).toBe(false)
    expect(matchKnownProfile('unknown-model')).toBeNull()
  })
})

describe('routing', () => {
  it('classifies requests', () => {
    expect(classifyTask('how does the auth flow work')).toBe('code_intel')
    expect(classifyTask('fix the bug in parser.ts')).toBe('write')
    expect(classifyTask('search for TODO comments')).toBe('search')
    expect(classifyTask('run the tests')).toBe('run')
    expect(classifyTask('read the README')).toBe('read')
    expect(classifyTask('make a plan for the migration')).toBe('plan')
    expect(classifyTask('hello there')).toBe('general')
  })

  it('narrows tools but never to empty, and honors the small-window core set', () => {
    const tools = [
      { name: 'read_file' }, { name: 'edit_file' }, { name: 'bone_compile' }, { name: 'task' },
    ] as never[]
    const narrowed = toolsForCategory('read', tools)
    expect(narrowed.map((t) => (t as { name: string }).name)).toContain('read_file')
    const core = toolsForCategory('general', tools, { smallWindow: true })
    expect(core.map((t) => (t as { name: string }).name)).not.toContain('bone_compile')
    expect(CORE_TOOL_NAMES.has('patch')).toBe(true)
  })
})

describe('budget cap', () => {
  it('passes short content through unchanged', () => {
    expect(capToolResult('short', 100)).toBe('short')
  })

  it('keeps head and tail with an elision marker over the cap', () => {
    const big = Array.from({ length: 500 }, (_, i) => `line ${i}`).join('\n')
    const capped = capToolResult(big, 1000, 'run_bash')
    expect(capped.length).toBeLessThanOrEqual(1000)
    expect(capped).toContain('line 0')
    expect(capped).toContain('line 499')
    expect(capped).toContain('truncated by the context budget')
  })
})

describe('trust decay', () => {
  it('demotes at 3 and drops at 5 consecutive failures, resets on success', () => {
    const t = new ToolTrustTracker()
    for (let i = 0; i < 3; i++) t.recordFailure('grep')
    expect(t.isDemoted('grep')).toBe(true)
    expect(t.isDropped('grep')).toBe(false)
    t.recordFailure('grep')
    t.recordFailure('grep')
    expect(t.isDropped('grep')).toBe(true)
    expect(t.offeredNames(['grep', 'read_file'])).toEqual(['read_file'])
    t.recordSuccess('grep')
    expect(t.failures('grep')).toBe(0)
  })
})

describe('dedup', () => {
  it('caches only pure tools, keyed stably', () => {
    const c = new DedupCache()
    c.set('read_file', { path: 'a.ts' }, 'content')
    expect(c.get('read_file', { path: 'a.ts' })).toBe('content')
    c.set('run_bash', { command: 'ls' }, 'out')
    expect(c.get('run_bash', { command: 'ls' })).toBeUndefined()
    expect(dedupKey('grep', { pattern: 'x' })).toBe(dedupKey('grep', { pattern: 'x' }))
    c.clear()
    expect(c.get('read_file', { path: 'a.ts' })).toBeUndefined()
  })
})

describe('liquid parser', () => {
  it('parses single and multi calls with python kwargs', () => {
    const one = parseLiquidToolCalls(
      "<|tool_call_start|>[write_file(path='hello.py', content='def greet():\\n    pass')]<|tool_call_end|>",
    )
    expect(one.calls).toHaveLength(1)
    expect(one.calls[0].name).toBe('write_file')
    expect(one.calls[0].arguments.path).toBe('hello.py')
    expect(String(one.calls[0].arguments.content)).toContain('def greet():')

    const multi = parseLiquidToolCalls(
      "<|tool_call_start|>[read_file(path='a.py'), run_bash(command='ls', timeout=30, verbose=True)]<|tool_call_end|>",
    )
    expect(multi.calls.map((c) => c.name)).toEqual(['read_file', 'run_bash'])
    expect(multi.calls[1].arguments.timeout).toBe(30)
    expect(multi.calls[1].arguments.verbose).toBe(true)
    expect(multi.ranges).toHaveLength(1)
  })

  it('drops malformed calls instead of guessing', () => {
    const bad = parseLiquidToolCalls("<|tool_call_start|>[read_file(path=)]<|tool_call_end|>")
    expect(bad.calls).toHaveLength(0)
  })
})

describe('quality monitor', () => {
  it('flags empty responses, hallucinated tools, and repeats — bounded at 2', () => {
    const q = new QualityMonitor()
    expect(q.inspect({ text: '', toolCalls: [], knownTools: ['read_file'] })?.kind).toBe('empty_response')
    const hall = q.inspect({ text: 'x', toolCalls: [{ name: 'red_file' }], knownTools: ['read_file', 'write_file'] })
    expect(hall?.kind).toBe('hallucinated_tool')
    expect(hall?.injection).toContain('read_file')

    const q2 = new QualityMonitor()
    const call = [{ name: 'grep', input: { pattern: 'x' } }]
    expect(q2.inspect({ text: '', toolCalls: call, knownTools: ['grep'] })).toBeNull()
    expect(q2.inspect({ text: '', toolCalls: call, knownTools: ['grep'] })?.kind).toBe('repeat_call')
    expect(q2.inspect({ text: '', toolCalls: call, knownTools: ['grep'] })?.kind).toBe('repeat_call')
    // fourth identical → correction budget (2) spent, backs off
    expect(q2.inspect({ text: '', toolCalls: call, knownTools: ['grep'] })).toBeNull()
  })
})

describe('early stop', () => {
  it('warns on read streaks, fires hard at 8, and escalates patch spirals', () => {
    const e = new EarlyStopDetector()
    let sig = null as ReturnType<EarlyStopDetector['recordTool']>
    for (let i = 0; i < 5; i++) sig = e.recordTool('read_file', false)
    expect(sig?.reason).toBe('read_loop_warning')
    for (let i = 0; i < 3; i++) sig = e.recordTool('grep', false)
    expect(sig?.reason).toBe('read_loop')

    const e2 = new EarlyStopDetector()
    let spiral: ReturnType<EarlyStopDetector['recordPatch']> = null
    for (let i = 0; i < 4; i++) spiral = e2.recordPatch('a.ts', false, 'x', 'y')
    expect(spiral?.reason).toBe('patch_spiral')
    expect(e2.checkGreeting('Hi there! What can I do for you?', true)?.reason).toBe('greeting_regression')
    expect(e2.checkGreeting('done', true)).toBeNull()
  })
})

describe('adaptive temperature + router', () => {
  it('cycles repair temperatures and clamps', () => {
    expect(adaptTemperature(0.7, 0)).toBe(0.7)
    expect(adaptTemperature(0.7, 1, { isRepair: true })).toBe(0.55)
    expect(adaptTemperature(0.7, 2, { isRepair: true })).toBe(0.85)
    expect(adaptTemperature(0.7, 3, { isRepair: true })).toBe(0.7)
    expect(adaptTemperature(0.99, 2, { isRepair: true })).toBe(1.0)
  })

  it('escalates tiers only after 3 calls and only to distinct models', () => {
    const r = new AdaptiveModelRouter()
    const cfg = { primary: { model: 'qwen3:8b' }, medium: { model: 'qwen3:32b' }, strong: { model: 'gpt-x' } }
    expect(r.selectModel(cfg).tier).toBeUndefined()
    r.recordCall('qwen3:8b', false)
    r.recordCall('qwen3:8b', true)
    r.recordCall('qwen3:8b', true)
    expect(r.selectModel(cfg).tier).toBe('medium') // 1/3 > 0.3
    r.recordCall('qwen3:8b', false)
    r.recordCall('qwen3:8b', false)
    r.recordCall('qwen3:8b', false)
    expect(r.selectModel(cfg).tier).toBe('strong') // 4/6 > 0.6
    expect(tierFromEnv('strong', { SMALLCODE_MODEL_STRONG: 'm' })?.model).toBe('m')
  })
})

describe('thinking budget', () => {
  it('maps budgets per provider and no-ops for non-reasoning models', () => {
    const local: Record<string, unknown> = {}
    applyThinkingBudget(local, { tokens: 500, baseUrl: 'http://localhost:8080/v1', model: 'qwen3:8b' })
    expect(local.reasoning_effort).toBe('low')
    expect(local.chat_template_kwargs).toMatchObject({ enable_thinking: true })

    const anth: Record<string, unknown> = {}
    applyThinkingBudget(anth, { tokens: 2000, baseUrl: 'https://api.anthropic.com', model: 'claude-4-x' })
    expect(anth.thinking).toEqual({ type: 'enabled', budget_tokens: 2000 })

    const plain: Record<string, unknown> = {}
    applyThinkingBudget(plain, { tokens: 500, baseUrl: 'http://localhost:8080/v1', model: 'llama3:8b' })
    expect(Object.keys(plain)).toHaveLength(0)
    expect(capThinking('x'.repeat(1000), 10)).toContain('…')
  })
})

describe('env compat', () => {
  it('reads new names first, legacy second, and parses legacy files', () => {
    expect(compatModel({ SMALLCODE_MODEL: 'old' })).toBe('old')
    expect(compatModel({ FORGELITE_MODEL: 'new', SMALLCODE_MODEL: 'old' })).toBe('new')
    expect(compatBaseUrl({ SMALLCODE_BASE_URL: 'http://x:8080/v1' })).toBe('http://x:8080/v1')
    expect(parseDotEnv('# c\nA=1\nB="two"\n')).toEqual({ A: '1', B: 'two' })
    expect(parseModelToml('[model]\nname = "qwen3:8b"\nbaseUrl = "http://localhost:11434/v1"\n')).toEqual({
      model: 'qwen3:8b',
      baseUrl: 'http://localhost:11434/v1',
    })
  })
})

describe('contracts', () => {
  let dir: string
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'forgelite-contract-'))
  })
  afterEach(() => rmSync(dir, { recursive: true, force: true }))

  it('creates, activates, blocks while pending, completes on evidence', () => {
    const store = new ContractStore(dir)
    expect(parseAssertions('- one\n2. two\n')).toEqual(['one', 'two'])
    const c = store.create({ title: 'Ship it', assertions: ['tests pass', 'health 200'] })
    store.activate(c.id)
    expect(store.active()?.id).toBe(c.id)
    expect(existsSync(join(dir, '.forgelite', 'contracts', c.id, 'state.json'))).toBe(true)

    const after1 = store.markAssertion('a01', 'passed', { evidence: 'npm test 693 passed' })
    expect(isDone(after1)).toBe(false)
    const after2 = store.markAssertion('a02', 'passed', { evidence: 'curl 200' })
    expect(isDone(after2)).toBe(true)
    expect(after2.status).toBe('completed')
    expect(store.active()).toBeNull()
    expect(formatContractStatus(after2)).toContain('All assertions resolved')
  })

  it('records failed assertions as blockers', () => {
    const store = new ContractStore(dir)
    const c = store.create({ title: 'T', assertions: ['a', 'b'] })
    store.activate(c.id)
    store.markAssertion('a01', 'failed', { evidence: 'exit 1' })
    expect(formatContractStatus(store.active())).toContain('Blocked by 2: a01, a02')
  })
})

describe('evidence', () => {
  it('summarizes traces and surfaces failures', () => {
    const entry = summarizeTrace('fix the parser', [
      { tool: 'read_file', args: { path: 'p.ts' }, result: 'code' },
      { tool: 'edit_file', args: { path: 'p.ts' }, result: 'Edited p.ts' },
      { tool: 'run_bash', args: { command: 'npm test' }, result: 'Error: 2 failing', isError: true },
    ], 5000)
    expect(entry).not.toBeNull()
    expect(entry?.files).toContain('p.ts')
    expect(entry?.failed.length).toBeGreaterThan(0)
    expect(entry?.validations).toBe('0/1 passed')
    expect(summarizeStep({ tool: 'run_bash', args: { command: 'ls' }, result: 'error: no' })).toContain('run_bash')
    expect(summarizeTrace('x', [{ tool: 'read_file', result: 'ok' }])).toBeNull()
  })
})

describe('hybrid search + patch helpers + bone + shell escapes', () => {
  let dir: string
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'forgelite-hybrid-'))
    mkdirSync(join(dir, 'src'), { recursive: true })
    writeFileSync(join(dir, 'src', 'auth.ts'), 'export function loginUser(name: string) {\n  return authenticate(name);\n}\n')
    writeFileSync(join(dir, 'src', 'util.ts'), 'export function formatDate(d: Date) {\n  return d.toISOString();\n}\n')
  })
  afterEach(() => rmSync(dir, { recursive: true, force: true }))

  it('finds exact and semantic matches offline', () => {
    const exact = hybridSearch('loginUser', { root: dir, mode: 'regex' })
    expect(exact.length).toBeGreaterThan(0)
    expect(exact[0].path).toContain('auth.ts')
    const semantic = hybridSearch('authenticate user sign in', { root: dir, mode: 'semantic' })
    expect(semantic.length).toBeGreaterThan(0)
    expect(tokenize('Hello_World 42')).toContain('hello_world')
    expect(compilePattern('a+b', 'keyword')?.test('a+b')).toBe(true)
    expect(compilePattern('x', 'semantic')).toBeNull()
  })

  it('patch helpers and bone guidance behave', () => {
    expect(extractMarkedFile('pre\n<<<FILE>>>\nbody\n<<<END>>>\npost')).toBe('body')
    expect(extractMarkedFile('no markers')).toBeNull()
    expect(isNotFoundResult("I couldn't find that text — retry")).toBe(true)
    expect(shouldUseBoneScript('build an express API backend')).toBe(true)
    expect(shouldUseBoneScript('write a Django backend')).toBe(false)
    expect(getBoneScriptGuide()).toContain('bone_compile')
  })

  it('shell containment detects cwd escapes', () => {
    expect(escapesCwd('cd src && npm test', dir)).toBe(false)
    expect(escapesCwd('cd .. && ls', dir)).toBe(true)
    expect(escapesCwd('ls -la', dir)).toBe(false)
    expect(readFileSync(join(dir, 'src', 'auth.ts'), 'utf-8')).toContain('loginUser')
  })
})
