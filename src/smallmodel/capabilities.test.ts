import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import { mkdtempSync, rmSync, writeFileSync } from 'fs'
import { join } from 'path'
import { tmpdir } from 'os'
import { loadCapabilities, matchCapabilities, formatCapabilitiesBlock } from './capabilities.js'
import { buildSmallModelContext } from './context.js'

const cap = (over: Record<string, unknown> = {}) => ({
  name: 'tdd',
  kind: 'skill' as const,
  description: 'Test-driven development workflow',
  ...over,
})

describe('capabilities', () => {
  let dir: string
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'forgelite-caps-'))
  })
  afterEach(() => rmSync(dir, { recursive: true, force: true }))

  it('returns [] when absent and rejects a malformed index', () => {
    expect(loadCapabilities(dir)).toEqual([])
    writeFileSync(join(dir, 'capabilities.json'), JSON.stringify({ capabilities: [{ name: '' }] }))
    expect(() => loadCapabilities(dir)).toThrow(/invalid capabilities/)
  })

  it('always includes load:always entries', () => {
    const matched = matchCapabilities(
      [cap({ name: 'always-me', load: 'always' }), cap({ name: 'unrelated', triggers: { keywords: ['zzz'] } })],
      { request: 'nothing relevant' },
    )
    expect(matched.map((c) => c.name)).toEqual(['always-me'])
  })

  it('matches deterministic triggers: extension, marker, keyword', () => {
    const caps = [
      cap({ name: 'py-helper', triggers: { extensions: ['.py'] } }),
      cap({ name: 'node-helper', triggers: { repo_markers: ['package.json'] } }),
      cap({ name: 'db-helper', triggers: { keywords: ['migration'] } }),
    ]
    expect(matchCapabilities(caps, { request: 'edit auth.py' }).map((c) => c.name)).toEqual(['py-helper'])
    expect(matchCapabilities(caps, { request: 'anything', markers: ['package.json'] }).map((c) => c.name)).toEqual(['node-helper'])
    expect(matchCapabilities(caps, { request: 'write a migration' }).map((c) => c.name)).toEqual(['db-helper'])
  })

  it('falls back to description overlap only when no triggers hit, bounded', () => {
    const caps = [
      cap({ name: 'a', description: 'handles github pull requests', triggers: { keywords: ['never'] } }),
      cap({ name: 'b', description: 'totally unrelated thing', triggers: { keywords: ['never'] } }),
    ]
    const matched = matchCapabilities(caps, { request: 'open a github pull request', limit: 1 })
    expect(matched.map((c) => c.name)).toEqual(['a'])
  })

  it('is deterministic and formatted as one compact block', () => {
    const caps = [cap({ name: 'x', description: 'tdd workflow' }), cap({ name: 'y', description: 'unrelated' })]
    const a = matchCapabilities(caps, { request: 'tdd' })
    const b = matchCapabilities(caps, { request: 'tdd' })
    expect(a.map((c) => c.name)).toEqual(['x'])
    expect(a).toEqual(b)
    const block = formatCapabilitiesBlock(a)
    expect(block).toContain('# Capabilities available here')
    expect(block).toContain('- x (skill)')
    expect(formatCapabilitiesBlock([])).toBe('')
  })
})

describe('turn-1 context bundling', () => {
  let dir: string
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'forgelite-bundle-'))
  })
  afterEach(() => rmSync(dir, { recursive: true, force: true }))

  it('bundles project detection, lexicon and capabilities into one section', () => {
    writeFileSync(join(dir, 'package.json'), JSON.stringify({ scripts: { test: 'vitest run' } }))
    writeFileSync(
      join(dir, 'lexicon.json'),
      JSON.stringify({ terms: [{ term: 'token', means: 'OAuth2 refresh token' }] }),
    )
    writeFileSync(
      join(dir, 'capabilities.json'),
      JSON.stringify({ capabilities: [cap({ name: 'db-helper', triggers: { keywords: ['migration'] } })] }),
    )
    const ctx = buildSmallModelContext(dir, 'write a migration that rotates the token')
    expect(ctx).toContain('Node.js project')
    expect(ctx).toContain('[DOMAIN_LEXICON]')
    expect(ctx).toContain('token: OAuth2 refresh token')
    expect(ctx).toContain('db-helper')
    expect(ctx).not.toContain('marrow-cognition')
  })

  it('stays empty for a plain non-git project with no extras', () => {
    expect(buildSmallModelContext(dir, 'hello')).toBe('')
  })
})
