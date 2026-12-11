import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'fs'
import { join } from 'path'
import { tmpdir } from 'os'
import { suggestLexiconEntries, formatSuggestions, addCapability, validateLexiconFile } from './promotion.js'

const evidenceLine = (failed: string[]) =>
  JSON.stringify({ at: new Date().toISOString(), task: 't', files: [], failed, succeeded: [], validations: 'none', summary: '' })

describe('promotion', () => {
  let dir: string
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'forgelite-promo-'))
    mkdirSync(join(dir, '.forgelite'), { recursive: true })
  })
  afterEach(() => rmSync(dir, { recursive: true, force: true }))

  it('proposes new terms and refinements from recurring failures', () => {
    writeFileSync(
      join(dir, '.forgelite', 'evidence.jsonl'),
      [
        evidenceLine(['run_bash `npm test` → Error: session expired']),
        evidenceLine(['run_bash `npm test` → Error: session expired again']),
        evidenceLine(['edit_file a.ts → cannot find symbol session']),
      ].join('\n'),
    )
    writeFileSync(
      join(dir, 'lexicon.json'),
      JSON.stringify({ terms: [{ term: 'session', means: 'auth session' }] }),
    )
    const suggestions = suggestLexiconEntries(dir, { minCount: 2 })
    const session = suggestions.find((s) => s.term === 'session')
    expect(session).toBeDefined()
    expect(session?.propose.does_not_mean?.[0]).toMatch(/TODO/)
    const expired = suggestions.find((s) => s.term === 'expired')
    expect(expired).toBeDefined()
    expect(formatSuggestions(suggestions)).toContain('"term"')
  })

  it('says so when there is nothing to promote', () => {
    expect(suggestLexiconEntries(dir)).toEqual([])
    expect(formatSuggestions([])).toMatch(/No recurring failure vocabulary/)
  })

  it('appends a validated capability and rejects duplicates', () => {
    const count = addCapability(dir, { name: 'deploy-script', kind: 'script', triggers: { keywords: ['deploy'] } })
    expect(count).toBe(1)
    const saved = JSON.parse(readFileSync(join(dir, 'capabilities.json'), 'utf-8'))
    expect(saved.capabilities[0].name).toBe('deploy-script')
    expect(() => addCapability(dir, { name: 'deploy-script', kind: 'script' })).toThrow(/already exists/)
  })

  it('validates lexicon file bodies', () => {
    expect(validateLexiconFile({ terms: [{ term: 'x', means: 'y' }] })).toBe(true)
    expect(validateLexiconFile({ terms: [{ term: '' }] })).toBe(false)
  })
})
