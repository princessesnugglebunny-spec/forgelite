/**
 * `run_bash` sandboxing via bubblewrap.
 *
 * When bwrap is available and sandboxing is enabled (`sandbox.enabled` in
 * config or FORGELITE_SANDBOX=1), commands run in a namespace that keeps
 * the project writable, the system read-only, and the network off unless
 * explicitly allowed. Falls back to the plain command everywhere else, so
 * behaviour is unchanged on machines without bwrap (macOS, most CI).
 *
 * The builder is pure: given a command and options it returns the argv to
 * execute, which is what the tests pin.
 */
import { execFileSync } from 'child_process'
import { existsSync } from 'fs'
import { join } from 'path'

export interface SandboxOptions {
  /** Project root that stays writable. */
  root: string
  /** Allow outbound network inside the sandbox. Default false. */
  allowNetwork?: boolean
  /** Extra read-write bind paths (e.g. a temp dir). */
  writable?: string[]
  /** tmpfs size for /tmp inside the sandbox, in MB. Default 256. */
  tmpfsMb?: number
}

/** True when a `bwrap` binary is available (override: FORGELITE_BWRAP). */
export function hasBubblewrap(env: Record<string, string | undefined> = process.env): boolean {
  if (env.FORGELITE_BWRAP) return existsSync(env.FORGELITE_BWRAP)
  if (process.platform !== 'linux') return false
  for (const dir of (env.PATH ?? '').split(':')) {
    if (dir && existsSync(join(dir, 'bwrap'))) return true
  }
  return false
}

/** Sandboxing is opt-in: config enabled or FORGELITE_SANDBOX=1. */
export function sandboxEnabled(
  configEnabled?: boolean,
  env: Record<string, string | undefined> = process.env,
): boolean {
  return configEnabled === true || env.FORGELITE_SANDBOX === '1' || env.FORGELITE_SANDBOX === 'true'
}

/**
 * Wrap `command` for `bash -c` in bubblewrap:
 *   - whole filesystem read-only, the project re-bound read-write,
 *   - /proc, /dev and a private /tmp,
 *   - network namespace dropped unless allowNetwork,
 *   - dies with the parent.
 * Returns the argv array to spawn. Without bwrap it is exactly
 * `['bash', ['-c', command]]` as today (see the caller).
 */
export function sandboxArgv(command: string, opts: SandboxOptions): string[] {
  const bwrap = process.env.FORGELITE_BWRAP ?? 'bwrap'
  const tmpfsMb = opts.tmpfsMb ?? 256
  const argv = [
    bwrap,
    '--ro-bind', '/', '/',
    '--bind', opts.root, opts.root,
    ...(opts.writable ?? []).flatMap((p) => ['--bind', p, p]),
    '--tmpfs', '/tmp',
    '--size', String(tmpfsMb * 1024 * 1024),
    '--dev', '/dev',
    '--proc', '/proc',
    '--die-with-parent',
    ...(opts.allowNetwork ? [] : ['--unshare-net']),
    '--',
    'bash', '-c', command,
  ]
  return argv
}

/** Quick self-test that bwrap can actually create the namespace here. */
export function bubblewrapWorks(): boolean {
  if (!hasBubblewrap()) return false
  try {
    execFileSync(process.env.FORGELITE_BWRAP ?? 'bwrap', ['--ro-bind', '/', '/', '--', 'true'], {
      timeout: 3000,
      stdio: 'ignore',
    })
    return true
  } catch {
    return false
  }
}
