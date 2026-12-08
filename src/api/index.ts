/**
 * Programmatic API — ForgeLite as a library.
 *
 * surface: construct one
 * agent, `run(task)` to completion, subscribe to tool events. The shape
 * mirrors the predecessor API (`{model, baseUrl, cwd}`, `on('tool_start'|'tool_end'|
 * 'error')`, structured result with files/tools/tokens) so code written
 * against that API ports with a rename. Runs go through ForgeLite's
 * own loop with permissions in bypass mode for the given cwd — callers are
 * trusted local code, exactly as with the headless CLI.
 */
import { runAgent } from '../agent/loop.js'
import { loadConfig, resolveProvider } from '../config.js'
import { HookBus } from '../hooks/bus.js'
import type { ForgeLiteMessage } from '../agent/types.js'

export interface ForgeLiteOptions {
  model?: string
  /** OpenAI-compatible base URL override (llama.cpp/Ollama/LM Studio). */
  baseUrl?: string
  cwd?: string
  maxTurns?: number
}

export interface RunResult {
  response: string
  filesCreated: string[]
  filesEdited: string[]
  toolCalls: Array<{ name: string; args: Record<string, unknown>; isError?: boolean }>
  tokens: { prompt: number; eval: number }
  success: boolean
  error?: string
}

type ForgeLiteEvent =
  | { name: 'tool_start'; tool: string; args: Record<string, unknown> }
  | { name: 'tool_end'; tool: string; args: Record<string, unknown>; isError?: boolean }
  | { name: 'error'; message: string }

/** Library-form coding agent (see module doc). */
export class ForgeLite {
  private readonly listeners = new Map<string, Array<(e: ForgeLiteEvent) => void>>()

  constructor(private readonly opts: ForgeLiteOptions = {}) {}

  /** Subscribe to tool/error events. Returns this for chaining. */
  on(event: 'tool_start' | 'tool_end' | 'error', handler: (e: ForgeLiteEvent) => void): this {
    const arr = this.listeners.get(event) ?? []
    arr.push(handler)
    this.listeners.set(event, arr)
    return this
  }

  private emit(e: ForgeLiteEvent): void {
    for (const h of this.listeners.get(e.name) ?? []) {
      try { h(e) } catch { /* listener failures never break a run */ }
    }
  }

  /** Run one task to completion against the configured/local model. */
  async run(task: string): Promise<RunResult> {
    const cfg = loadConfig()
    const model = this.opts.model ?? cfg.model ?? ''
    const cwd = this.opts.cwd ?? process.cwd()
    const filesCreated: string[] = []
    const filesEdited: string[] = []
    const toolCalls: RunResult['toolCalls'] = []
    let response = ''
    let success = true
    let error: string | undefined
    let promptTokens = 0
    let evalTokens = 0

    // Resolve the provider name for parity with CLI/headless (asserts a
    // usable provider exists before the first model call).
    resolveProvider(cfg)

    const history: ForgeLiteMessage[] = []
    try {
      const gen = runAgent({
        model,
        cwd,
        history,
        userText: task,
        permissions: { ask: async () => 'yes' as const },
        mode: 'bypass',
        hooks: new HookBus({ cwd }),
        maxTurns: this.opts.maxTurns ?? 100,
      })
      let next = await gen.next()
      while (!next.done) {
        const ev = next.value
        if (ev.type === 'text-delta') response += ev.text
        else if (ev.type === 'tool-use') {
          toolCalls.push({ name: ev.block.name, args: ev.block.input })
          this.emit({ name: 'tool_start', tool: ev.block.name, args: ev.block.input })
          const p = ev.block.input.path
          if (typeof p === 'string') {
            if (ev.block.name === 'write_file') filesCreated.push(p)
            else if (ev.block.name === 'edit_file' || ev.block.name === 'patch') filesEdited.push(p)
          }
        } else if (ev.type === 'tool-result') {
          const call = [...toolCalls].reverse().find((c) => c.name !== undefined)
          void call
          this.emit({ name: 'tool_end', tool: '', args: {}, isError: ev.block.is_error })
        } else if (ev.type === 'done') {
          promptTokens = ev.prompt_tokens
          evalTokens = ev.eval_tokens
        } else if (ev.type === 'error') {
          success = false
          error = ev.message
          this.emit({ name: 'error', message: ev.message })
        }
        next = await gen.next()
      }
    } catch (err) {
      success = false
      error = err instanceof Error ? err.message : String(err)
      this.emit({ name: 'error', message: error })
    }
    return {
      response,
      filesCreated,
      filesEdited,
      toolCalls,
      tokens: { prompt: promptTokens, eval: evalTokens },
      success,
      ...(error ? { error } : {}),
    }
  }
}
