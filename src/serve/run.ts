/**
 * `forgelite serve` — one command from a GGUF to a working agent.
 *
 * Starts `llama-server` with flags tuned to the machine and model (context
 * sized to RAM, `--jinja` for tool calling, a stable alias), waits for the
 * health endpoint, registers it as the `llamacpp` provider, and (on a TTY,
 * unless --no-run) launches ForgeLite against it, shutting the server down
 * when the session ends. Every step is injectable for tests: arg builder,
 * health poll and model lookup are pure-ish functions below the runner.
 */
import { spawn, execFileSync } from 'child_process'
import { existsSync } from 'fs'
import { basename } from 'path'
import { totalmem } from 'os'
import { addProvider, setModel } from '../config.js'

/** Default port: llama.cpp's classic 8080 (docs still assume it). */
export const DEFAULT_SERVE_PORT = 8080
/** Stable model alias handed to the server and used as the model id. */
export const SERVE_ALIAS = 'forgelite-local'

/** A conservative context window for the machine's RAM (tokens). */
export function estimateServeContext(memBytes: number = totalmem()): number {
  const gb = memBytes / (1024 * 1024 * 1024)
  if (gb < 16) return 8192
  if (gb < 32) return 16384
  if (gb < 64) return 32768
  return 65536
}

export interface ServeArgsInput {
  /** A GGUF path, a Hugging Face repo id, or a server-side model name. */
  model: string
  port: number
  ctx: number
  /** Extra llama-server flags passed through verbatim. */
  extra?: string[]
}

/**
 * Build the llama-server argument list. A local `.gguf` path uses `-m`; a
 * `org/repo` id uses `-hf` (the server downloads it). `--jinja` is always
 * passed: without it llama.cpp ignores the model's chat template and tool
 * calls stop working.
 */
export function serveArgs({ model, port, ctx, extra = [] }: ServeArgsInput): string[] {
  const isLocalFile = model.endsWith('.gguf') || existsSync(model)
  const args = [
    ...(isLocalFile ? ['-m', model] : ['-hf', model]),
    '--host', '127.0.0.1',
    '--port', String(port),
    '-c', String(ctx),
    '--alias', SERVE_ALIAS,
    '--jinja',
    // KV-prefix reuse: the agent resends a growing transcript every turn, so
    // keeping a shared prefix cached turns each round from re-prefill into
    // incremental decode. Opt out with an explicit --cache-reuse 0 in extra.
    ...(extra.includes('--cache-reuse') ? [] : ['--cache-reuse', '256']),
    ...extra,
  ]
  return args
}

/** The llama-server binary: FORGELITE_LLAMA_SERVER override or PATH lookup. */
export function findLlamaServer(env: Record<string, string | undefined> = process.env): string | null {
  if (env.FORGELITE_LLAMA_SERVER) return env.FORGELITE_LLAMA_SERVER
  try {
    execFileSync(process.platform === 'win32' ? 'where' : 'which', ['llama-server'], {
      stdio: 'ignore',
      timeout: 2000,
    })
    return 'llama-server'
  } catch {
    return null
  }
}

type FetchLike = (url: string) => Promise<{ ok: boolean; status?: number; json?: () => Promise<unknown> }>

/**
 * Poll `<base>/health` until it reports ready or `timeoutMs` elapses.
 * Returns true when the server came up. Polls every `intervalMs`.
 */
export async function waitForHealth(
  baseUrl: string,
  timeoutMs: number,
  fetchFn: FetchLike = fetch as unknown as FetchLike,
  intervalMs = 500,
): Promise<boolean> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    try {
      const res = await fetchFn(`${baseUrl}/health`)
      if (res.ok) return true
    } catch { /* not up yet */ }
    await new Promise((r) => setTimeout(r, intervalMs))
  }
  return false
}

/** First model id the server reports at /v1/models, or null. */
export async function firstServerModel(
  baseUrl: string,
  fetchFn: FetchLike = fetch as unknown as FetchLike,
): Promise<string | null> {
  try {
    const res = await fetchFn(`${baseUrl}/v1/models`)
    if (!res.ok || !res.json) return null
    const body = (await res.json()) as { data?: Array<{ id?: unknown }> }
    const id = body.data?.[0]?.id
    return typeof id === 'string' && id ? id : null
  } catch {
    return null
  }
}

export interface ServeOptions {
  model: string
  port?: number
  ctx?: number
  /** Don't launch the agent after the server is ready. */
  noRun?: boolean
  extra?: string[]
  /** For tests: injected fetch and env. */
  fetchFn?: FetchLike
  env?: Record<string, string | undefined>
}

/**
 * Run the full serve flow. Returns the process exit code: 2 for a missing
 * server/model or a health timeout, else the agent's (or server's) code.
 */
export async function runServe(opts: ServeOptions): Promise<number> {
  const env = opts.env ?? process.env
  const server = findLlamaServer(env)
  if (!server) {
    process.stderr.write(
      'ForgeLite: llama-server not found. Install llama.cpp (https://github.com/ggml-org/llama.cpp) ' +
        'or set FORGELITE_LLAMA_SERVER to its path.\n',
    )
    return 2
  }
  const port = opts.port ?? DEFAULT_SERVE_PORT
  const ctx = opts.ctx ?? estimateServeContext()
  const baseUrl = `http://127.0.0.1:${port}`
  const args = serveArgs({ model: opts.model, port, ctx, extra: opts.extra })

  const child = spawn(server, args, { stdio: ['ignore', 'inherit', 'inherit'] })
  const stopServer = () => {
    if (!child.killed) {
      try { child.kill('SIGTERM') } catch { /* already gone */ }
    }
  }
  process.once('exit', stopServer)

  const healthy = await waitForHealth(baseUrl, 180_000, opts.fetchFn)
  if (!healthy) {
    stopServer()
    process.stderr.write(`ForgeLite: llama-server did not become healthy at ${baseUrl} within 180s.\n`)
    return 2
  }

  const model = (await firstServerModel(baseUrl, opts.fetchFn)) ?? SERVE_ALIAS
  addProvider('llamacpp', { type: 'openai', baseUrl })
  setModel(model)
  process.stdout.write(
    `ForgeLite: llama-server ready at ${baseUrl} (model ${model}, ctx ${ctx}).\n`,
  )

  if (opts.noRun || !process.stdout.isTTY) {
    // Leave the server running for another terminal/agent process.
    child.unref()
    return 0
  }

  // Launch the agent sharing this terminal; stop the server when it exits.
  const agent = spawn(process.execPath, [process.argv[1] ?? '', '--provider', 'llamacpp'], {
    stdio: 'inherit',
    env: process.env,
  })
  const code = await new Promise<number>((resolve) => agent.on('exit', (c) => resolve(c ?? 0)))
  stopServer()
  return code
}

/** Human description of the model for the ready line (`basename` of a path). */
export function modelLabel(model: string): string {
  return model.endsWith('.gguf') ? basename(model) : model
}
