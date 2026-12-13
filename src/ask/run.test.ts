import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'fs'
import { join } from 'path'
import { tmpdir } from 'os'
import { buildAskPrompt, citedIndices, gatherSources, sourcesFooter } from './run.js'

describe('ask', () => {
  let dir: string
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'forgelite-ask-'))
    mkdirSync(join(dir, 'src'))
    writeFileSync(
      join(dir, 'src', 'auth.ts'),
      'export function loginUser(name: string) {\n  return authenticate(name)\n}\n',
    )
    writeFileSync(join(dir, 'src', 'dates.ts'), 'export function formatDate(d: Date) { return d.toISOString() }\n')
  })
  afterEach(() => rmSync(dir, { recursive: true, force: true }))

  it('retrieves file sources with line numbers, deduplicated', () => {
    const sources = gatherSources(dir, 'loginUser authenticate')
    expect(sources.length).toBeGreaterThan(0)
    expect(sources[0].path).toContain('auth.ts')
    expect(sources[0].n).toBe(1)
    expect(sources[0].excerpt).toContain('loginUser')
    const paths = sources.map((s) => s.path)
    expect(new Set(paths).size).toBe(paths.length)
  })

  it('builds a sources-first prompt with citation instructions', () => {
    const sources = gatherSources(dir, 'loginUser')
    const prompt = buildAskPrompt('where is loginUser?', sources)
    expect(prompt).toContain('[1]')
    expect(prompt).toContain('Cite every claim')
    expect(prompt).toContain('Question: where is loginUser?')
  })

  it('tells the model to admit weak retrieval instead of guessing', () => {
    const prompt = buildAskPrompt('what is zzqqxx?', [])
    expect(prompt).toContain('could not find it')
  })

  it('extracts citations in first-use order and renders the footer', () => {
    expect(citedIndices('a [2] b [1] c [2]')).toEqual([2, 1])
    expect(citedIndices('no cites')).toEqual([])
    const sources = gatherSources(dir, 'loginUser')
    expect(sourcesFooter(sources)).toContain('sources:')
    expect(sourcesFooter([])).toBe('')
  })
})
