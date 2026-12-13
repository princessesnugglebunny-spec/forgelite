import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import { mkdtempSync, mkdirSync, rmSync, writeFileSync, existsSync, readFileSync } from 'fs'
import { join } from 'path'
import { tmpdir } from 'os'
import { hasBubblewrap, sandboxArgv, sandboxEnabled } from './sandbox.js'
import { installGitHook, uninstallGitHook, hookStatus, HOOK_MARKER } from './gitHooks.js'

describe('sandbox', () => {
  it('is opt-in and platform-gated', () => {
    expect(sandboxEnabled(undefined, {})).toBe(false)
    expect(sandboxEnabled(true, {})).toBe(true)
    expect(sandboxEnabled(undefined, { FORGELITE_SANDBOX: '1' })).toBe(true)
    expect(hasBubblewrap({ PATH: '' })).toBe(false)
  })

  it('builds a bwrap argv: project writable, net dropped by default', () => {
    const argv = sandboxArgv('npm test', { root: '/work' })
    expect(argv[0]).toBe('bwrap')
    expect(argv.join(' ')).toContain('--ro-bind / /')
    expect(argv.join(' ')).toContain('--bind /work /work')
    expect(argv).toContain('--unshare-net')
    expect(argv.slice(-3)).toEqual(['bash', '-c', 'npm test'])
    const netted = sandboxArgv('curl x', { root: '/work', allowNetwork: true })
    expect(netted).not.toContain('--unshare-net')
  })
})

describe('git hooks', () => {
  let dir: string
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'forgelite-hooks-'))
    mkdirSync(join(dir, '.git', 'hooks'), { recursive: true })
  })
  afterEach(() => rmSync(dir, { recursive: true, force: true }))

  it('installs an idempotent pre-commit hook with the marker', () => {
    const r1 = installGitHook(dir, ['npx tsc --noEmit', 'npm run check:size'])
    expect(r1.ok).toBe(true)
    const hook = join(dir, '.git', 'hooks', 'pre-commit')
    expect(existsSync(hook)).toBe(true)
    const body = readFileSync(hook, 'utf-8')
    expect(body).toContain(HOOK_MARKER)
    expect(body).toContain('npx tsc --noEmit')
    // Second install replaces the marked block instead of appending it again.
    installGitHook(dir, ['npm test'])
    const body2 = readFileSync(hook, 'utf-8')
    expect(body2.match(new RegExp(HOOK_MARKER, 'g'))).toHaveLength(1)
    expect(body2).toContain('npm test')
    expect(body2).not.toContain('check:size')
  })

  it('preserves a foreign hook and reports status', () => {
    const hook = join(dir, '.git', 'hooks', 'pre-commit')
    writeFileSync(hook, '#!/bin/sh\necho mine\n', { mode: 0o755 })
    installGitHook(dir, ['npm test'])
    expect(readFileSync(hook, 'utf-8')).toContain('echo mine')
    expect(hookStatus(dir).installed).toBe(true)
    uninstallGitHook(dir)
    expect(readFileSync(hook, 'utf-8')).not.toContain(HOOK_MARKER)
    expect(readFileSync(hook, 'utf-8')).toContain('echo mine')
    expect(hookStatus(dir).installed).toBe(false)
  })

  it('refuses outside a git repository', () => {
    const plain = mkdtempSync(join(tmpdir(), 'forgelite-nogit-'))
    try {
      expect(installGitHook(plain, ['x']).ok).toBe(false)
    } finally {
      rmSync(plain, { recursive: true, force: true })
    }
  })
})
