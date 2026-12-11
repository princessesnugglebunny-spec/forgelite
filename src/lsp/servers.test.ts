import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'fs'
import { join } from 'path'
import { tmpdir } from 'os'
import {
  LSP_SERVERS, discoverServer, describeUnavailable, isOnPath, languageIdFor, lspEnabled,
} from './servers.js'

let dir: string
let binDir: string

/** Create an executable stub named `name` in the fake PATH dir. */
function stubBinary(name: string): void {
  const p = join(binDir, name)
  writeFileSync(p, '#!/bin/sh\nexit 0\n', { mode: 0o755 })
}

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'forgelite-lsp-'))
  binDir = join(dir, 'bin')
  mkdirSync(binDir)
})
afterEach(() => rmSync(dir, { recursive: true, force: true }))

describe('LSP server discovery', () => {
  it('maps extensions to an allowlisted server and languageId', () => {
    expect(languageIdFor('src/a.ts')?.spec.id).toBe('typescript')
    expect(languageIdFor('src/a.tsx')?.languageId).toBe('typescriptreact')
    expect(languageIdFor('x.py')?.spec.id).toBe('pyright')
    expect(languageIdFor('x.unknown')).toBeNull()
    // The manifest is the allowlist: every entry names a pinned command.
    for (const spec of LSP_SERVERS) expect(spec.command.length).toBeGreaterThan(0)
  })

  it('requires extension + root marker + installed binary', () => {
    const env = { PATH: binDir }
    expect(discoverServer(dir, 'a.ts', env)).toBeNull() // no marker, no binary
    writeFileSync(join(dir, 'tsconfig.json'), '{}')
    expect(discoverServer(dir, 'a.ts', env)).toBeNull() // binary missing
    stubBinary('typescript-language-server')
    const found = discoverServer(dir, 'a.ts', env)
    expect(found?.spec.id).toBe('typescript')
    expect(found?.root).toBe(dir)
    expect(discoverServer(dir, 'a.py', env)).toBeNull() // no python marker/binary
  })

  it('find is PATH-based and exact', () => {
    expect(isOnPath('nope-not-here', { PATH: binDir })).toBe(false)
    stubBinary('gopls')
    expect(isOnPath('gopls', { PATH: binDir })).toBe(true)
    expect(isOnPath('gopls', { PATH: '' })).toBe(false)
  })

  it('explains exactly which condition failed', () => {
    expect(describeUnavailable(dir, 'a.unknown')).toMatch(/no allowlisted language server/)
    expect(describeUnavailable(dir, 'a.ts', { PATH: '' })).toMatch(/needs one of these/)
    writeFileSync(join(dir, 'tsconfig.json'), '{}')
    expect(describeUnavailable(dir, 'a.ts', { PATH: '' })).toMatch(/not installed/)
    stubBinary('typescript-language-server')
    expect(describeUnavailable(dir, 'a.ts', { PATH: binDir })).toMatch(/no language server available/)
  })

  it('is off unless configured or requested by env', () => {
    expect(lspEnabled(undefined, {})).toBe(false)
    expect(lspEnabled(false, {})).toBe(false)
    expect(lspEnabled(true, {})).toBe(true)
    expect(lspEnabled(undefined, { FORGELITE_LSP: '1' })).toBe(true)
  })
})
