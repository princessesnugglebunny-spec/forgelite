import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'fs'
import { join } from 'path'
import { tmpdir } from 'os'
import { buildSpec, writeSpec, acceptanceAssertions } from './run.js'

describe('spec', () => {
  let dir: string
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'forgelite-spec-'))
    mkdirSync(join(dir, 'src'))
    writeFileSync(join(dir, 'src', 'auth.ts'), 'export const rotate = () => {}\n')
    writeFileSync(join(dir, 'package.json'), JSON.stringify({ scripts: { test: 'vitest run' } }))
    writeFileSync(join(dir, 'lexicon.json'), JSON.stringify({
      terms: [{ term: 'token', means: 'OAuth2 refresh token', does_not_mean: ['API key'] }],
    }))
  })
  afterEach(() => rmSync(dir, { recursive: true, force: true }))

  it('renders the IR: objective, scope, lexicon, verification, assertions', () => {
    const { markdown, ir, questions } = buildSpec('fix the token rotation in src/auth.ts', dir)
    expect(ir.scope).toContain('src/auth.ts')
    expect(markdown).toContain('# SPEC: fix the token rotation')
    expect(markdown).toContain('## Scope')
    expect(markdown).toContain('Domain lexicon (binding)')
    expect(markdown).toContain('OAuth2 refresh token')
    expect(markdown).toContain('`npm test` exits 0')
    expect(questions).toHaveLength(0)
  })

  it('keeps the ambiguity gate as open questions instead of dropping them', () => {
    const { markdown, questions } = buildSpec('fix it', dir)
    expect(questions.length).toBeGreaterThan(0)
    expect(markdown).toContain('## Open questions')
  })

  it('derives assertions from the IR alone', () => {
    const { ir } = buildSpec('fix src/auth.ts', dir)
    const a = acceptanceAssertions(ir)
    expect(a.some((x) => x.includes('npm test'))).toBe(true)
    expect(a.some((x) => x.includes('Only files under'))).toBe(true)
  })

  it('writes once and refuses to clobber without --force', () => {
    const first = writeSpec({ request: 'fix src/auth.ts', cwd: dir })
    expect(first.ok).toBe(true)
    expect(readFileSync(join(dir, 'SPEC.md'), 'utf-8')).toContain('# SPEC:')
    const second = writeSpec({ request: 'something else', cwd: dir })
    expect(second.ok).toBe(false)
    expect(second.skipped).toBe(true)
    const forced = writeSpec({ request: 'something else', cwd: dir, force: true })
    expect(forced.ok).toBe(true)
    expect(readFileSync(join(dir, 'SPEC.md'), 'utf-8')).toContain('something else')
  })
})
