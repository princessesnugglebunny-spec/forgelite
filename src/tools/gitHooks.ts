/**
 * `forgelite hook install|uninstall|status` — a pre-commit gate.
 *
 * Writes a marked block into `.git/hooks/pre-commit` running the checks you
 * name (default: typecheck + 666-line gate; add tests explicitly). The
 * markers make the block idempotent and removable without touching a hook
 * someone else owns: install replaces our block, uninstall removes only it.
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync, chmodSync, unlinkSync } from 'fs'
import { join } from 'path'

/** Marks the block ForgeLite owns inside a hook file. */
export const HOOK_MARKER = '# >>> forgelite pre-commit >>>'

/** Default checks: fast gates only. Tests are opt-in (they're slow). */
export const DEFAULT_HOOK_CHECKS = ['npm run typecheck', 'npm run check:size']

const H0OK_END = '# <<< forgelite pre-commit <<<'

export interface HookStatus {
  /** A git hooks dir exists here. */
  isGitRepo: boolean
  /** Our marked block is present. */
  installed: boolean
  /** The hook has content not owned by us. */
  hasForeignContent: boolean
}

/** Resolve and check the hooks dir for `cwd`. */
function hooksDir(cwd: string): string | null {
  const dir = join(cwd, '.git', 'hooks')
  // A .git file (worktrees/submodules) is a pointer; only handle real dirs.
  if (!existsSync(join(cwd, '.git')) ) return null
  try {
    mkdirSync(dir, { recursive: true })
    return dir
  } catch {
    return null
  }
}

/** Our block, with every check line guarded by `|| exit 1`. */
function block(checks: string[]): string {
  const lines = checks.map((c) => `  ${c} || { echo "[forgelite] blocked: ${c}" >&2; exit 1; }`)
  return [HOOK_MARKER, ...lines, H0OK_END].join('\n')
}

/** Remove our marked block from `body` (leaves everything else). */
function withoutBlock(body: string): string {
  const start = body.indexOf(HOOK_MARKER)
  if (start === -1) return body
  const end = body.indexOf(H0OK_END, start)
  const after = end === -1 ? body.length : end + H0OK_END.length
  return body.slice(0, start) + body.slice(after)
}

/** Install/replace the ForgeLite block in the pre-commit hook. */
export function installGitHook(cwd: string, checks: string[] = DEFAULT_HOOK_CHECKS): { ok: boolean; message: string } {
  const dir = hooksDir(cwd)
  if (!dir) return { ok: false, message: `${cwd} is not a git repository (no .git directory).` }
  const path = join(dir, 'pre-commit')
  const existing = existsSync(path) ? readFileSync(path, 'utf-8') : '#!/bin/sh\n'
  const cleaned = withoutBlock(existing)
  const body = `${cleaned.trimEnd()}\n\n${block(checks)}\n`
  writeFileSync(path, body, 'utf-8')
  try { chmodSync(path, 0o755) } catch { /* Windows has no exec bit */ }
  return { ok: true, message: `pre-commit hook installed (${checks.length} check(s)).` }
}

/** Remove only the ForgeLite block; delete the hook if nothing else remains. */
export function uninstallGitHook(cwd: string): { ok: boolean; message: string } {
  const dir = hooksDir(cwd)
  if (!dir) return { ok: false, message: `${cwd} is not a git repository (no .git directory).` }
  const path = join(dir, 'pre-commit')
  if (!existsSync(path)) return { ok: true, message: 'No pre-commit hook to remove.' }
  const cleaned = withoutBlock(readFileSync(path, 'utf-8'))
  const leftover = cleaned.replace(/^#!.*\n?/, '').trim()
  if (!leftover) {
    unlinkSync(path)
    return { ok: true, message: 'pre-commit hook removed (nothing else was in it).' }
  }
  writeFileSync(path, cleaned, 'utf-8')
  return { ok: true, message: 'ForgeLite block removed; the rest of the hook is untouched.' }
}

/** Status of the ForgeLite block for the `hook status` command. */
export function hookStatus(cwd: string): HookStatus {
  const hooks = join(cwd, '.git', 'hooks', 'pre-commit')
  const isGitRepo = existsSync(join(cwd, '.git'))
  if (!isGitRepo || !existsSync(hooks)) return { isGitRepo, installed: false, hasForeignContent: false }
  const body = readFileSync(hooks, 'utf-8')
  const installed = body.includes(HOOK_MARKER)
  const foreign = withoutBlock(body).replace(/^#!.*\n?/, '').trim().length > 0
  return { isGitRepo, installed, hasForeignContent: foreign }
}
