import { describe, it, expect, afterEach } from 'vitest'
import { mkdtempSync, mkdirSync, rmSync } from 'fs'
import { join } from 'path'
import { tmpdir } from 'os'
import { ShellSession, getShellSession, resetShellSessions } from './shellSession.js'
import { cognitionAvailable, listCognitionPrompts, loadCognitionRuntime, resetCognitionCache } from './cognition.js'

const isWin = process.platform === 'win32'

describe('ShellSession', () => {
  afterEach(() => resetShellSessions())

  it.runIf(!isWin)('persists cwd and variables across calls', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'forgelite-shell-'))
    mkdirSync(join(dir, 'sub'))
    const shell = new ShellSession({ cwd: dir, timeoutMs: 10000 })
    try {
      const first = await shell.run('MYVAR=hello')
      expect(first.exitCode).toBe(0)
      const second = await shell.run('cd sub && echo $MYVAR')
      expect(second.stdout).toContain('hello')
      expect(second.exitCode).toBe(0)
      const pwd = await shell.pwd()
      expect(pwd.endsWith('sub')).toBe(true)
    } finally {
      shell.stop()
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it.runIf(!isWin)('shared session is keyed by cwd', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'forgelite-shell2-'))
    try {
      const a = getShellSession(dir)
      const b = getShellSession(dir)
      expect(a).toBe(b)
      const r = await a.run('echo shared')
      expect(r.stdout).toContain('shared')
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it.runIf(!isWin)('containment refuses cd escapes', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'forgelite-shell3-'))
    const shell = new ShellSession({ cwd: dir, timeoutMs: 10000, containCwd: true })
    try {
      const r = await shell.run('cd .. && ls')
      expect(r.exitCode).toBe(1)
      expect(r.error).toBe('cwd-containment')
    } finally {
      shell.stop()
      rmSync(dir, { recursive: true, force: true })
    }
  })
})

describe('cognition vendor', () => {
  afterEach(() => resetCognitionCache())

  it('vendored Marrow runtime loads or reports unavailable cleanly', () => {
    const rt = loadCognitionRuntime()
    // packages/marrow-cognition is vendored in-repo; in a bare source tree
    // without it, the loader must return null rather than throw.
    if (rt) {
      expect(cognitionAvailable()).toBe(true)
      expect(Array.isArray(listCognitionPrompts())).toBe(true)
    } else {
      expect(cognitionAvailable()).toBe(false)
      expect(listCognitionPrompts()).toEqual([])
    }
  })
})
