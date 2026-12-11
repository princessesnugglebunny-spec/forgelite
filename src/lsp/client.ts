/**
 * LSP client: JSON-RPC 2.0 over a language server's stdio.
 *
 * Content-Length framed messages, bounded pending-request map, per-request
 * timeout, and a guaranteed teardown (shutdown request → exit → kill). One
 * client per (server, root) is cached by `getLspClient`; servers are only
 * spawned when the `lsp` tool is actually used.
 */
import { spawn, type ChildProcess } from 'child_process'
import { existsSync, readFileSync } from 'fs'
import { pathToFileURL } from 'url'
import type { LspServerSpec } from './servers.js'

export interface LspPosition {
  /** 0-based, as LSP counts. */
  line: number
  character: number
}

export interface LspLocation {
  uri: string
  range: { start: LspPosition; end: LspPosition }
}

export interface LspDiagnostic {
  range: { start: LspPosition; end: LspPosition }
  severity?: number
  message: string
  source?: string
}

interface Pending {
  resolve: (v: unknown) => void
  reject: (e: Error) => void
  timer: NodeJS.Timeout
}

const REQUEST_TIMEOUT_MS = 15000
const INIT_TIMEOUT_MS = 30000
const MAX_PENDING = 32
const MAX_BUFFER_BYTES = 8 * 1024 * 1024

/** The subset of a JSON-RPC message this client needs. */
interface RpcMessage {
  jsonrpc?: string
  id?: number | string | null
  method?: string
  params?: unknown
  result?: unknown
  error?: { code?: number; message?: string }
}

/** One running language server. */
export class LspClient {
  private readonly proc: ChildProcess
  private buffer = Buffer.alloc(0)
  private nextId = 1
  private readonly pending = new Map<number, Pending>()
  private readonly diagnostics = new Map<string, LspDiagnostic[]>()
  private readonly diagnosticWaiters = new Map<string, Array<() => void>>()
  private readonly openedUris = new Set<string>()
  private closed = false

  private constructor(proc: ChildProcess) {
    this.proc = proc
    proc.stdout?.on('data', (chunk: Buffer) => this.onData(chunk))
    proc.stderr?.on('data', () => { /* servers log noisily; ignored by design */ })
    proc.on('exit', () => this.failAll(new Error('language server exited')))
    proc.on('error', (err) => this.failAll(err))
  }

  /** Spawn `spec` rooted at `root` and complete the initialize handshake. */
  static async start(spec: LspServerSpec, root: string): Promise<LspClient> {
    const proc = spawn(spec.command, spec.args, {
      cwd: root,
      stdio: ['pipe', 'pipe', 'pipe'],
      env: process.env,
    })
    trackLspProcess(proc)
    const client = new LspClient(proc)
    await client.request(
      'initialize',
      {
        processId: process.pid,
        rootUri: pathToFileURL(root).href,
        capabilities: {
          textDocument: {
            definition: {},
            references: {},
            hover: {},
            documentSymbol: {},
            publishDiagnostics: {},
          },
          workspace: { workspaceFolders: true },
        },
        workspaceFolders: [{ uri: pathToFileURL(root).href, name: 'project' }],
      },
      INIT_TIMEOUT_MS,
    )
    client.notify('initialized', {})
    return client
  }

  /** True once the underlying process is gone or shutdown ran. */
  get isClosed(): boolean {
    return this.closed
  }

  /** Send a request and resolve with its result (bounded, timed out). */
  request(method: string, params: unknown, timeoutMs = REQUEST_TIMEOUT_MS): Promise<unknown> {
    if (this.closed) return Promise.reject(new Error('language server is closed'))
    if (this.pending.size >= MAX_PENDING) {
      return Promise.reject(new Error('language server is busy: too many pending requests'))
    }
    const id = this.nextId++
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id)
        reject(new Error(`language server did not answer ${method} within ${timeoutMs}ms`))
      }, timeoutMs)
      this.pending.set(id, { resolve, reject, timer })
      this.write({ jsonrpc: '2.0', id, method, params })
    })
  }

  /** Send a notification (no reply expected). */
  notify(method: string, params: unknown): void {
    if (this.closed) return
    this.write({ jsonrpc: '2.0', method, params })
  }

  /** Open a document once; later opens of the same uri are no-ops. */
  openDocument(filePath: string, languageId: string): string {
    const uri = pathToFileURL(filePath).href
    if (this.openedUris.has(uri)) return uri
    const text = readFileSync(filePath, 'utf-8')
    this.notify('textDocument/didOpen', {
      textDocument: { uri, languageId, version: 1, text },
    })
    this.openedUris.add(uri)
    return uri
  }

  /** Re-read a file from disk and push its current text (after edits). */
  syncDocument(filePath: string, languageId: string): string {
    const uri = pathToFileURL(filePath).href
    const text = readFileSync(filePath, 'utf-8')
    if (!this.openedUris.has(uri)) return this.openDocument(filePath, languageId)
    this.notify('textDocument/didChange', {
      textDocument: { uri, version: 2 },
      contentChanges: [{ text }],
    })
    return uri
  }

  /** Diagnostics published for `uri` so far. */
  diagnosticsFor(uri: string): LspDiagnostic[] {
    return this.diagnostics.get(uri) ?? []
  }

  /**
   * Wait until diagnostics for `uri` are published (servers push them
   * asynchronously after didOpen), or `waitMs` elapses. Returns whatever
   * arrived.
   */
  async waitForDiagnostics(uri: string, waitMs = 3000): Promise<LspDiagnostic[]> {
    if (this.diagnostics.has(uri)) return this.diagnosticsFor(uri)
    await new Promise<void>((resolve) => {
      const timer = setTimeout(() => {
        this.diagnosticWaiters.delete(uri)
        resolve()
      }, waitMs)
      const waiters = this.diagnosticWaiters.get(uri) ?? []
      waiters.push(() => { clearTimeout(timer); resolve() })
      this.diagnosticWaiters.set(uri, waiters)
    })
    return this.diagnosticsFor(uri)
  }

  /** Graceful shutdown: request → exit notification → kill after a grace period. */
  async shutdown(): Promise<void> {
    if (this.closed) return
    try {
      await this.request('shutdown', null, 3000)
      this.notify('exit', null)
    } catch { /* server already gone or hung */ }
    this.closed = true
    this.failAll(new Error('language server shut down'))
    const proc = this.proc
    setTimeout(() => {
      if (!proc.killed) {
        try { proc.kill('SIGKILL') } catch { /* already gone */ }
      }
    }, 2000).unref()
  }

  // ── internals ───────────────────────────────────────────────────────────

  private write(msg: RpcMessage): void {
    const body = JSON.stringify(msg)
    const frame = `Content-Length: ${Buffer.byteLength(body)}\r\n\r\n${body}`
    try {
      this.proc.stdin?.write(frame)
    } catch {
      this.failAll(new Error('language server stdin closed'))
    }
  }

  private onData(chunk: Buffer): void {
    this.buffer = Buffer.concat([this.buffer, chunk])
    if (this.buffer.length > MAX_BUFFER_BYTES) {
      this.buffer = Buffer.alloc(0)
      this.failAll(new Error('language server sent an oversized message'))
      return
    }
    for (;;) {
      const headerEnd = this.buffer.indexOf('\r\n\r\n')
      if (headerEnd === -1) return
      const header = this.buffer.subarray(0, headerEnd).toString('ascii')
      const match = /Content-Length:\s*(\d+)/i.exec(header)
      if (!match) {
        this.buffer = this.buffer.subarray(headerEnd + 4)
        continue
      }
      const length = Number(match[1])
      const start = headerEnd + 4
      if (this.buffer.length < start + length) return
      const body = this.buffer.subarray(start, start + length).toString('utf-8')
      this.buffer = this.buffer.subarray(start + length)
      try {
        this.dispatch(JSON.parse(body) as RpcMessage)
      } catch { /* skip one unparseable message, keep the stream */ }
    }
  }

  private dispatch(msg: RpcMessage): void {
    if (msg.id !== undefined && msg.id !== null && msg.method === undefined) {
      const id = Number(msg.id)
      const pending = this.pending.get(id)
      if (!pending) return
      this.pending.delete(id)
      clearTimeout(pending.timer)
      if (msg.error) pending.reject(new Error(msg.error.message ?? `LSP error ${msg.error.code}`))
      else pending.resolve(msg.result)
      return
    }
    // Server → client requests: answer the ones we understand, decline the rest.
    if (msg.id !== undefined && msg.method) {
      if (msg.method === 'workspace/configuration') {
        this.write({ jsonrpc: '2.0', id: msg.id, result: [] })
      } else if (msg.method === 'client/registerCapability' || msg.method === 'window/workDoneProgress/create') {
        this.write({ jsonrpc: '2.0', id: msg.id, result: null })
      } else {
        this.write({ jsonrpc: '2.0', id: msg.id, error: { code: -32601, message: 'not supported' } })
      }
      return
    }
    if (msg.method === 'textDocument/publishDiagnostics') {
      const params = msg.params as { uri?: string; diagnostics?: LspDiagnostic[] } | undefined
      if (!params?.uri) return
      this.diagnostics.set(params.uri, params.diagnostics ?? [])
      const waiters = this.diagnosticWaiters.get(params.uri)
      if (waiters) {
        this.diagnosticWaiters.delete(params.uri)
        for (const w of waiters) w()
      }
    }
  }

  private failAll(err: Error): void {
    for (const [id, pending] of this.pending) {
      clearTimeout(pending.timer)
      pending.reject(err)
      this.pending.delete(id)
    }
  }
}

const clients = new Map<string, Promise<LspClient>>()

/**
 * Live server processes, killed synchronously on process exit: an async
 * shutdown cannot finish inside an 'exit' handler, and an orphaned language
 * server would otherwise linger after the CLI quits.
 */
const liveProcs = new Set<ChildProcess>()
process.once('exit', () => {
  for (const proc of liveProcs) {
    try { proc.kill('SIGKILL') } catch { /* already gone */ }
  }
})

/** Register/unregister a spawned server for exit cleanup. */
export function trackLspProcess(proc: ChildProcess): void {
  liveProcs.add(proc)
  proc.once('exit', () => liveProcs.delete(proc))
}

/**
 * Shared client for (server id, root): started on first use, reused after.
 * A failed start is evicted so the next call can retry.
 */
export function getLspClient(spec: LspServerSpec, root: string): Promise<LspClient> {
  const key = `${spec.id}:${root}`
  let client = clients.get(key)
  if (!client) {
    client = LspClient.start(spec, root).catch((err) => {
      clients.delete(key)
      throw err
    })
    clients.set(key, client)
  }
  return client
}

/** Shut every cached client down (process exit / tests). */
export async function shutdownLspClients(): Promise<void> {
  for (const [key, promise] of clients) {
    clients.delete(key)
    try {
      const client = await promise
      await client.shutdown()
    } catch { /* failed starts have nothing to shut down */ }
  }
}

/** True when `filePath` exists (kept here so the tool stays thin). */
export function fileExists(filePath: string): boolean {
  return existsSync(filePath)
}
