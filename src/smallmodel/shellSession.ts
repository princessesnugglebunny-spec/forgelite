/**
 * Persistent shell session — one long-lived bash per working directory.
 *
 * Stateless tool
 * calls lose `cd`, exported vars and shell functions between calls, which
 * breaks multi-step tasks ("cd src, then run pytest"). A persistent shell
 * keeps that state; each command is wrapped with a unique sentinel echoing
 * the exit code, and output is demuxed FIFO-style. Timeout kills the whole
 * shell (next run auto-restarts). Optional cwd containment refuses `cd`
 * chains and nested-shell escapes that would leave the project root.
 *
 * ForgeLite keeps this OPT-IN (`FORGELITE_SHELL_PERSIST=1`): the stateless
 * executor remains the default because its per-call process-group kill is
 * the safer abort story. Sessions are keyed by cwd.
 */
import { spawn, type ChildProcess } from 'child_process'
import { randomBytes } from 'crypto'
import { resolve } from 'path'

export interface ShellResult {
  stdout: string
  exitCode: number
  timedOut: boolean
  error?: string
}

export interface ShellSessionOptions {
  cwd: string
  timeoutMs?: number
  containCwd?: boolean
  maxOutputBytes?: number
}

const DEFAULT_TIMEOUT_MS = 30000
const DEFAULT_MAX_BYTES = 1048576
const SHELL_ESCAPE_RE = /\b(bash|sh|zsh|ksh|fish)\s+-[lic]+\s+-c\b|\b(pwsh|powershell|cmd)\b[^|;&]*(-c|\/c)\b/i
const CD_RE = /(?:^|[;&|]\s*)(cd|pushd|chdir)\s+([^\s;&|]+)/g

/** True when `command` plainly tries to leave `root` via cd/pushd/chdir chains. */
export function escapesCwd(command: string, root: string): boolean {
  let dir = resolve(root)
  for (const m of command.matchAll(CD_RE)) {
    const target = m[2].replace(/^["']|["']$/g, '')
    if (target === '-' || target === '~') return true
    dir = resolve(dir, target)
    if (dir !== resolve(root) && !dir.startsWith(resolve(root) + '/')) return true
  }
  return false
}

/**
 * Strip interactive-shell echo artifacts: the echoed command line, the
 * echoed sentinel-echo line, and job-control startup warnings. Real
 * command output (including multi-line output that happens to contain
 * these strings mid-line) is otherwise preserved verbatim.
 */
export function sanitizeShellOutput(raw: string, sentinel: string, command: string): string {
  const lines = raw.split('\n')
  const kept: string[] = []
  let droppedCommandEcho = false
  for (const line of lines) {
    if (/^bash: (cannot set terminal process group|no job control)/.test(line)) continue
    if (line.includes(`echo ${sentinel}:`)) continue
    if (!droppedCommandEcho && line.trim() === command.trim()) {
      droppedCommandEcho = true
      continue
    }
    kept.push(line)
  }
  return kept.join('\n').trim()
}

/** One persistent interactive bash session. */
export class ShellSession {
  private proc: ChildProcess | null = null
  private buffer = ''
  private readonly queue: Array<{
    resolve: (r: ShellResult) => void
    sentinel: string
    command: string
    timer: NodeJS.Timeout
  }> = []
  private readonly timeoutMs: number
  private readonly containCwd: boolean
  private readonly maxOutputBytes: number

  constructor(private readonly opts: ShellSessionOptions) {
    this.timeoutMs = opts.timeoutMs ?? DEFAULT_TIMEOUT_MS
    this.containCwd = opts.containCwd ?? process.env.FORGELITE_SHELL_CONTAIN === 'true'
    this.maxOutputBytes = opts.maxOutputBytes ?? DEFAULT_MAX_BYTES
  }

  /** Start the shell if not running. Returns true when a shell is live. */
  start(): boolean {
    if (this.proc && !this.proc.killed) return true
    const isWin = process.platform === 'win32'
    const proc = isWin
      ? spawn('cmd.exe', ['/Q', '/K'], { cwd: this.opts.cwd, env: { ...process.env, PROMPT: '' } })
      : spawn('bash', ['--norc', '--noprofile', '-i'], {
          cwd: this.opts.cwd,
          env: { ...process.env, PS1: '', PROMPT_COMMAND: '' },
          stdio: ['pipe', 'pipe', 'pipe'],
        })
    this.proc = proc
    proc.unref()
    const onData = (chunk: Buffer) => {
      if (this.proc !== proc) return // superseded process — ignore late output
      this.buffer += chunk.toString('utf-8')
      if (this.buffer.length > this.maxOutputBytes * 4) {
        this.buffer = this.buffer.slice(-this.maxOutputBytes * 2)
      }
      this.pump()
    }
    proc.stdout?.on('data', onData)
    proc.stderr?.on('data', onData)
    proc.on('exit', () => {
      if (this.proc === proc) this.proc = null
      this.failPending('shell exited')
    })
    return true
  }

  /** Drain any complete sentinel-terminated outputs into their waiters. */
  private pump(): void {
    while (this.queue.length > 0) {
      const head = this.queue[0]
      const endRe = new RegExp(`${head.sentinel}:(\\d+)\\n`)
      const m = this.buffer.match(endRe)
      if (!m || m.index === undefined) return
      const rawOut = this.buffer.slice(0, m.index)
      this.buffer = this.buffer.slice(m.index + m[0].length)
      this.queue.shift()
      clearTimeout(head.timer)
      head.resolve({ stdout: sanitizeShellOutput(rawOut, head.sentinel, head.command), exitCode: Number(m[1]), timedOut: false })
    }
  }

  /** Resolve every waiter with an error and clear the queue. */
  private failPending(error: string): void {
    while (this.queue.length > 0) {
      const item = this.queue.shift() as { resolve: (r: ShellResult) => void; timer: NodeJS.Timeout }
      clearTimeout(item.timer)
      item.resolve({ stdout: '', exitCode: -1, timedOut: error === 'timeout', error })
    }
  }

  /** Current working directory of the persistent shell. */
  async pwd(): Promise<string> {
    const r = await this.run('pwd')
    return r.stdout.split('\n').pop()?.trim() ?? this.opts.cwd
  }

  /**
   * Run one command in the persistent shell. Auto-starts (and restarts after
   * a timeout kill). Resolves — never rejects — with the exit code/timeout.
   */
  async run(command: string): Promise<ShellResult> {
    if (this.containCwd && (SHELL_ESCAPE_RE.test(command) || escapesCwd(command, this.opts.cwd))) {
      return {
        stdout: 'Refused: this shell session is contained to the project directory, and the command would leave it (cd/nested shell escape).',
        exitCode: 1,
        timedOut: false,
        error: 'cwd-containment',
      }
    }
    this.start()
    const proc = this.proc as ChildProcess
    const sentinel = `__FORGELITE_END_${randomBytes(8).toString('hex')}`
    return new Promise<ShellResult>((resolvePromise) => {
      const timer = setTimeout(() => {
        try { proc.kill('SIGKILL') } catch { /* already gone */ }
        if (this.proc === proc) this.proc = null
        this.failPending('timeout')
      }, this.timeoutMs)
      this.queue.push({ resolve: resolvePromise, sentinel, command, timer })
      const isWin = process.platform === 'win32'
      const wrapped = isWin
        ? `${command}\r\necho ${sentinel}:%errorlevel%\r\n`
        : `${command}\necho ${sentinel}:$?\n`
      try {
        proc.stdin?.write(wrapped)
      } catch {
        clearTimeout(timer)
        this.queue.shift()
        resolvePromise({ stdout: '', exitCode: -1, timedOut: false, error: 'shell stdin closed' })
      }
    })
  }

  /** Restart the shell from a clean state. */
  async reset(): Promise<void> {
    this.stop()
    this.buffer = ''
    this.start()
  }

  /** Kill the shell and fail any pending commands. */
  stop(): void {
    this.failPending('shell stopped')
    try { this.proc?.kill('SIGKILL') } catch { /* already gone */ }
    this.proc = null
  }
}

const sessions = new Map<string, ShellSession>()

/** Shared session per cwd (the persistent shell ForgeLite reuses). */
export function getShellSession(cwd: string, opts?: Partial<ShellSessionOptions>): ShellSession {
  const key = resolve(cwd)
  let existing = sessions.get(key)
  if (!existing) {
    existing = new ShellSession({ cwd: key, ...opts })
    sessions.set(key, existing)
  }
  return existing
}

/** Drop every shared session (tests / shutdown). */
export function resetShellSessions(): void {
  for (const s of sessions.values()) s.stop()
  sessions.clear()
}
