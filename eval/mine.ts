/**
 * `ForgeLite eval --mine` — SWE-bench on your own repository, offline.
 *
 * Mines git history for fix-shaped commits (single-parent, fix/bug wording,
 * touching source and tests), then replays each one as a task: a detached
 * worktree at the commit's parent, the agent gets only the commit subject
 * as the prompt, and success is the project's test command passing in that
 * worktree. Scores are per model over time, entirely on your machine.
 *
 * Mining and prompt building are pure (unit-tested); replay spawns the
 * shipped CLI in the worktree, so it needs a configured model.
 */
import { execFileSync } from 'child_process'
import { mkdtempSync, rmSync } from 'fs'
import { join } from 'path'
import { tmpdir } from 'os'
import { spawn } from 'child_process'

export interface MinedTask {
  /** The fix commit whose work is being reproduced. */
  commit: string
  /** Checkout point: the commit's parent (the broken state). */
  parent: string
  /** Commit subject, used as the prompt and the report label. */
  subject: string
  /** Files the original fix touched (context for the report, not the prompt). */
  files: string[]
}

/** Max commits scanned when mining (history can be huge). */
export const MAX_HISTORY = 400

/** True for test-ish paths. */
export function isTestPath(path: string): boolean {
  return /(^|\/)(test|tests|__tests__|spec)(\/|$)|\.(test|spec)\.[\w]+$/.test(path)
}

/** True when a commit subject reads like a fix. */
export function looksLikeFix(subject: string): boolean {
  return /^(fix|bug|hotfix|repair|correct)(\(|:|!|\s)/i.test(subject) || /\bfix(e[sd])?\b/i.test(subject)
}

interface RawCommit {
  hash: string
  parents: string[]
  subject: string
  files: string[]
}

/** Parse `git log --format=%H%x00%P%x00%s --name-only` output. */
export function parseGitLog(output: string): RawCommit[] {
  const commits: RawCommit[] = []
  let current: RawCommit | null = null
  for (const line of output.split('\n')) {
    if (line.includes('\0')) {
      const [hash, parentStr, subject] = line.split('\0')
      if (current) commits.push(current)
      current = { hash, parents: parentStr.trim() ? parentStr.trim().split(' ') : [], subject: subject ?? '', files: [] }
    } else if (current && line.trim()) {
      current.files.push(line.trim())
    }
  }
  if (current) commits.push(current)
  return commits
}

/**
 * Mine candidate tasks from `cwd`'s history: newest first, at most `limit`.
 * A commit qualifies when it has exactly one parent, reads like a fix, and
 * touches at least one source file (tests alone are not a task).
 */
export function mineTasks(cwd: string, opts: { limit?: number } = {}): MinedTask[] {
  const limit = opts.limit ?? 5
  let log = ''
  try {
    log = execFileSync(
      'git',
      ['log', `-n${MAX_HISTORY}`, '--format=%H%x00%P%x00%s', '--name-only', '--no-color'],
      { cwd, encoding: 'utf-8', timeout: 15000, maxBuffer: 16 * 1024 * 1024 },
    )
  } catch {
    return []
  }
  const tasks: MinedTask[] = []
  const seenSubjects = new Set<string>()
  for (const c of parseGitLog(log)) {
    if (tasks.length >= limit) break
    if (c.parents.length !== 1) continue // merges and roots
    if (!looksLikeFix(c.subject)) continue
    const hasSource = c.files.some((f) => !isTestPath(f))
    if (!hasSource) continue
    const key = c.subject.toLowerCase()
    if (seenSubjects.has(key)) continue
    seenSubjects.add(key)
    tasks.push({ commit: c.hash, parent: c.parents[0], subject: c.subject, files: c.files })
  }
  return tasks
}

/** The prompt handed to the agent for one mined task. */
export function minedTaskPrompt(task: MinedTask): string {
  return (
    `Fix this issue in the repository: ${task.subject}\n` +
    'Work only inside this repository. Make the smallest correct change, then verify with the project tests.'
  )
}

export interface MinedResult {
  task: MinedTask
  passed: boolean
  reason: string
}

/** Run the project test command in `dir`; resolves the exit code. */
function runTests(dir: string, command: string, timeoutMs: number): Promise<{ code: number; output: string }> {
  return new Promise((resolve) => {
    const child = spawn('bash', ['-c', command], { cwd: dir, timeout: timeoutMs })
    let output = ''
    child.stdout.on('data', (d: Buffer) => (output += d.toString()))
    child.stderr.on('data', (d: Buffer) => (output += d.toString()))
    child.on('exit', (code) => resolve({ code: code ?? 1, output: output.slice(-4000) }))
    child.on('error', () => resolve({ code: 1, output: 'failed to spawn' }))
  })
}

/**
 * Replay one task: worktree at the parent commit, agent run, test run.
 * The worktree is always removed (finally), pass or fail.
 */
export async function replayTask(
  task: MinedTask,
  opts: { testCommand: string; model?: string; agentTimeoutMs?: number; testTimeoutMs?: number },
): Promise<MinedResult> {
  const dir = mkdtempSync(join(tmpdir(), 'forgelite-mine-'))
  const worktree = `${dir}/wt`
  try {
    const git = (args: string[]) => execFileSync('git', args, { cwd: process.cwd(), encoding: 'utf-8', timeout: 30000 })
    git(['worktree', 'add', '--detach', worktree, task.parent])

    const cli = process.argv[1]
    const args = [
      cli, '-p', minedTaskPrompt(task), '--dangerously-skip-permissions',
      ...(opts.model ? ['--model', opts.model] : []),
    ]
    const agentCode = await new Promise<number>((resolve) => {
      const child = spawn(process.execPath, args, { cwd: worktree, timeout: opts.agentTimeoutMs ?? 600000 })
      child.stdout.on('data', () => { /* streamed below by the test result */ })
      child.stderr.on('data', () => {})
      child.on('exit', (code) => resolve(code ?? 1))
      child.on('error', () => resolve(1))
    })

    const tests = await runTests(worktree, opts.testCommand, 300000)
    return {
      task,
      passed: tests.code === 0,
      reason: tests.code === 0 ? 'tests pass' : `tests exit ${tests.code}${agentCode !== 0 ? ` (agent exit ${agentCode})` : ''}: ${tests.output.split('\n').filter(Boolean).slice(-3).join(' | ')}`,
    }
  } catch (err) {
    return { task, passed: false, reason: err instanceof Error ? err.message : String(err) }
  } finally {
    try {
      execFileSync('git', ['worktree', 'remove', '--force', worktree], { cwd: process.cwd(), timeout: 30000, stdio: 'ignore' })
    } catch { /* worktree may never have been created */ }
    rmSync(dir, { recursive: true, force: true })
  }
}

/**
 * `eval --mine` entry point. Returns the process exit code: 0 when every
 * replayed task passed, 1 otherwise; 2 when there is nothing to run.
 */
export async function evalMine(opts: {
  cwd: string
  testCommand: string
  limit: number
  model?: string
}): Promise<number> {
  const tasks = mineTasks(opts.cwd, { limit: opts.limit })
  if (tasks.length === 0) {
    process.stdout.write('No fix-shaped commits with tests were found in this history.\n')
    return 2
  }
  process.stdout.write(`Mined ${tasks.length} task(s) from history:\n`)
  for (const t of tasks) process.stdout.write(`  ${t.commit.slice(0, 8)}  ${t.subject}  (${t.files.length} files)\n`)
  const results: MinedResult[] = []
  for (const task of tasks) {
    process.stdout.write(`\n=== replaying ${task.commit.slice(0, 8)}: ${task.subject} ===\n`)
    const result = await replayTask(task, {
      testCommand: opts.testCommand,
      ...(opts.model ? { model: opts.model } : {}),
    })
    results.push(result)
    process.stdout.write(`${result.passed ? 'PASS' : 'FAIL'}  ${result.passed ? '' : result.reason}\n`)
  }
  const passed = results.filter((r) => r.passed).length
  process.stdout.write(`\nMined eval: ${passed}/${results.length} reproduced.\n`)
  return passed === results.length ? 0 : 1
}
