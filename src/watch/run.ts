/**
 * `forgelite watch --check "<cmd>"` — keep the checks green while you edit.
 *
 * Foreground only (no daemon): watches the project tree, debounces bursts
 * of writes into one check run, and on failure optionally hands the failure
 * to the existing fix loop (`forgelite fix`), bounded by `--max-fixes` per
 * session. Everything is serialized: changes that arrive while a check or
 * fix is running collapse into one pending run afterwards.
 */
import { watch } from 'fs'
import { spawn } from 'child_process'
import { basename } from 'path'

/** Paths whose changes never trigger a check. */
const IGNORED = ['.git', 'node_modules', 'dist', 'coverage', '.forgelite', '.cache']

/** True when a changed path should trigger a check. */
export function shouldTrigger(path: string): boolean {
  const parts = path.split(/[\\/]/)
  if (parts.some((p) => IGNORED.includes(p))) return false
  return !/\.(log|tmp|swp)$/.test(path)
}

/**
 * Collapse a burst of events into one call: `schedule()` (re)starts the
 * timer; `flush()` runs the callback if one is pending. Injectable timer
 * functions keep it testable without sleeping.
 */
export function createDebouncer(
  fn: () => void,
  ms: number,
  timers: { setTimeout: typeof setTimeout; clearTimeout: typeof clearTimeout } = { setTimeout, clearTimeout },
): { schedule: () => void; flush: () => void; pending: () => boolean } {
  let handle: ReturnType<typeof setTimeout> | null = null
  const fire = () => {
    handle = null
    fn()
  }
  return {
    schedule: () => {
      if (handle) timers.clearTimeout(handle)
      handle = timers.setTimeout(fire, ms)
    },
    flush: () => {
      if (!handle) return
      timers.clearTimeout(handle)
      fire()
    },
    pending: () => handle !== null,
  }
}

export interface WatchOptions {
  cwd: string
  /** The check command (e.g. "npm test"). */
  check: string
  /** Hand failures to the fix loop. Default true. */
  fix?: boolean
  /** Fix attempts per session. Default 3. */
  maxFixes?: number
}

/** Run one command to completion, inheriting stdio. Resolves its exit code. */
export function runCommand(command: string, cwd: string): Promise<number> {
  return new Promise((resolve) => {
    const child = spawn('bash', ['-c', command], { cwd, stdio: 'inherit' })
    child.on('exit', (code) => resolve(code ?? 1))
    child.on('error', () => resolve(1))
  })
}

/**
 * Watch-and-verify loop. Runs until SIGINT (exit 0). Returns a non-zero code
 * only when the watcher itself cannot start.
 */
export async function runWatch(opts: WatchOptions): Promise<number> {
  const fix = opts.fix ?? true
  const maxFixes = opts.maxFixes ?? 3
  let fixes = 0
  let running = false
  let pending = false
  const cli = process.argv[1]

  const check = async (): Promise<void> => {
    if (running) { pending = true; return }
    running = true
    try {
      process.stdout.write(`\n[watch] running: ${opts.check}\n`)
      const code = await runCommand(opts.check, opts.cwd)
      if (code === 0) {
        process.stdout.write('[watch] check passed\n')
      } else if (fix && fixes < maxFixes) {
        fixes++
        process.stdout.write(`[watch] check failed (${code}) — starting fix ${fixes}/${maxFixes}\n`)
        const fixCode = cli
          ? await runCommand(
              `"${process.execPath}" "${cli}" fix --check ${JSON.stringify(opts.check)} --max-rounds 3`,
              opts.cwd,
            )
          : 1
        process.stdout.write(
          fixCode === 0
            ? '[watch] fix loop finished green\n'
            : '[watch] fix loop did not go green; leaving it to you\n',
        )
      } else {
        process.stdout.write('[watch] check failed and no fixes left\n')
      }
    } finally {
      running = false
      if (pending) { pending = false; void check() }
    }
  }

  const debouncer = createDebouncer(() => void check(), 400)
  let watcher: ReturnType<typeof watch>
  try {
    watcher = watch(opts.cwd, { recursive: true }, (_event, filename) => {
      if (!filename || shouldTrigger(String(filename))) debouncer.schedule()
    })
  } catch (err) {
    process.stderr.write(`ForgeLite: cannot watch ${opts.cwd}: ${err instanceof Error ? err.message : String(err)}\n`)
    return 2
  }
  process.stdout.write(
    `[watch] ${basename(opts.cwd)}: watching for changes, check: ${opts.check}${fix ? ` (fix on failure, max ${maxFixes})` : ''}\n` +
      '[watch] ctrl-c to stop\n',
  )
  await check() // baseline run immediately
  await new Promise<void>((resolve) => {
    process.once('SIGINT', () => { watcher.close(); resolve() })
  })
  process.stdout.write('\n[watch] stopped\n')
  return 0
}
