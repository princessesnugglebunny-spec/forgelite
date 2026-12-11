import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'fs'
import { join } from 'path'
import { tmpdir } from 'os'
import { loadLexicon, matchLexicon, formatLexiconBlock } from './lexicon.js'
import { expandMacros, hasAnchor, preflightIntent, vagueVerbs, loadMacros } from './intent.js'

function term(over: Record<string, unknown> = {}) {
  return { term: 'token', means: 'OAuth2 refresh token', ...over }
}

describe('lexicon', () => {
  let dir: string
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'forgelite-lexicon-'))
  })
  afterEach(() => rmSync(dir, { recursive: true, force: true }))

  it('returns [] when no lexicon file exists', () => {
    expect(loadLexicon(dir)).toEqual([])
  })

  it('validates the file and rejects a malformed one with its path', () => {
    writeFileSync(join(dir, 'lexicon.json'), JSON.stringify({ terms: [{ term: '' }] }))
    expect(() => loadLexicon(dir)).toThrow(/invalid lexicon/)
    writeFileSync(join(dir, 'lexicon.json'), JSON.stringify({ terms: [term()] }))
    expect(loadLexicon(dir)).toHaveLength(1)
  })

  it('matches whole words only and injects only matched entries', () => {
    const terms = [term(), { term: 'policy', means: 'permission rule' }]
    const r = matchLexicon(terms, 'refresh the token please')
    expect(r.matched.map((m) => m.term)).toEqual(['token'])
    expect(r.matched[0].means).toBe('OAuth2 refresh token')
    expect(matchLexicon(terms, 'tokenizer internals').matched).toHaveLength(0)
    expect(matchLexicon(terms, 'the policy').matched.map((m) => m.term)).toEqual(['policy'])
  })

  it('resolves scoped senses by path/signals and reports a zero-score tie as ambiguous', () => {
    const auth = term({ scope: ['src/auth/'], means: 'OAuth2 refresh token' })
    const billing = term({ scope: ['src/billing/'], means: 'payment API key' })
    const resolved = matchLexicon([auth, billing], 'rotate the token', ['src/auth/session.ts'])
    expect(resolved.matched[0].means).toBe('OAuth2 refresh token')
    expect(resolved.ambiguous).toHaveLength(0)

    const tie = matchLexicon([auth, billing], 'rotate the token', [])
    expect(tie.matched).toHaveLength(0)
    expect(tie.ambiguous[0].term).toBe('token')
    expect(tie.ambiguous[0].options).toHaveLength(2)
  })

  it('formats a delimited block with negative boundaries', () => {
    const block = formatLexiconBlock([
      { term: 'token', means: 'OAuth2 refresh token', doesNotMean: ['CSRF token'] },
    ])
    expect(block).toContain('[DOMAIN_LEXICON]')
    expect(block).toContain('Does NOT mean: CSRF token')
    expect(formatLexiconBlock([])).toBe('')
  })
})

describe('intent', () => {
  let dir: string
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'forgelite-intent-'))
  })
  afterEach(() => rmSync(dir, { recursive: true, force: true }))

  it('detects vague verbs and anchors', () => {
    expect(vagueVerbs('please fix and improve it')).toEqual(['fix', 'improve'])
    expect(hasAnchor('fix the crash in parser.ts')).toBe(true)
    expect(hasAnchor('fix `parseInput`')).toBe(true)
    expect(hasAnchor('the test is failing')).toBe(true)
    expect(hasAnchor('make it nicer')).toBe(false)
  })

  it('expands macros and scope tags deterministically', () => {
    const macros = loadMacros(dir)
    const r = expandMacros('add auth !strict @scope:src/auth /no-deps', macros)
    expect(r.text).toBe('add auth')
    expect(r.scopes).toEqual(['src/auth'])
    expect(r.constraints.join(' ')).toMatch(/Strict mode/)
    expect(r.constraints.join(' ')).toMatch(/dependencies/)
  })

  it('compiles a Task IR with verification commands from the project', () => {
    writeFileSync(join(dir, 'package.json'), JSON.stringify({ scripts: { test: 'vitest run' } }))
    mkdirSync(join(dir, 'src'))
    writeFileSync(join(dir, 'src', 'auth.ts'), 'export const x = 1\n')
    const pre = preflightIntent('fix the bug in src/auth.ts', dir)
    expect(pre.ir.objective).toContain('fix the bug')
    expect(pre.ir.scope).toContain('src/auth.ts')
    expect(pre.ir.verification).toContain('npm test')
    expect(pre.questions).toHaveLength(0)
  })

  it('gates unanchored vague verbs and lexicon ties with bounded questions', () => {
    writeFileSync(
      join(dir, 'lexicon.json'),
      JSON.stringify({
        terms: [
          { term: 'token', scope: ['src/auth/'], means: 'OAuth2 refresh token' },
          { term: 'token', scope: ['src/billing/'], means: 'payment API key' },
        ],
      }),
    )
    const pre = preflightIntent('fix the token', dir)
    expect(pre.questions.length).toBeGreaterThanOrEqual(2)
    expect(pre.questions.join(' ')).toMatch(/token/)
    expect(pre.questions.join(' ')).toMatch(/"fix" has no target/)
    expect(pre.ir.risk).toBe('high')
    expect(pre.contract).toContain('Objective:')
  })

  it('degrades cleanly on a malformed lexicon', () => {
    writeFileSync(join(dir, 'lexicon.json'), '{not json')
    const pre = preflightIntent('fix src/a.ts', dir)
    // Grounding skipped; anchored vague verb is medium risk, no questions.
    expect(pre.ir.risk).toBe('medium')
    expect(pre.questions).toHaveLength(0)
  })
})
