import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import { execFileSync } from 'child_process'
import { mkdtempSync, rmSync, writeFileSync } from 'fs'
import { join } from 'path'
import { tmpdir } from 'os'
import { mineTasks, parseGitLog, looksLikeFix, isTestPath, minedTaskPrompt } from './mine.js'

const gitEnv = { ...process.env, GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@t', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@t' }

function git(dir: string, args: string[]): string {
  return execFileSync('git', args, { cwd: dir, encoding: 'utf-8', env: gitEnv })
}

describe('eval --mine', () => {
  let dir: string
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'forgelite-mine-'))
    git(dir, ['init', '-q'])
    writeFileSync(join(dir, 'app.ts'), 'export const a = 1\n')
    writeFileSync(join(dir, 'app.test.ts'), 'test\n')
    git(dir, ['add', '.'])
    git(dir, ['commit', '-qm', 'init'])
    writeFileSync(join(dir, 'app.ts'), 'export const a = 2\n')
    git(dir, ['add', '.'])
    git(dir, ['commit', '-qm', 'fix(app): correct the increment'])
    writeFileSync(join(dir, 'app.ts'), 'export const a = 3\n')
    git(dir, ['add', '.'])
    git(dir, ['commit', '-qm', 'chore: formatting'])
    writeFileSync(join(dir, 'app.test.ts'), 'test 2\n')
    git(dir, ['add', '.'])
    git(dir, ['commit', '-qm', 'fix(tests): only test changes'])
  })
  afterEach(() => rmSync(dir, { recursive: true, force: true }))

  it('classifies fix subjects and test paths', () => {
    expect(looksLikeFix('fix(app): x')).toBe(true)
    expect(looksLikeFix('Fix bug in parser')).toBe(true)
    expect(looksLikeFix('chore: x')).toBe(false)
    expect(isTestPath('src/a.test.ts')).toBe(true)
    expect(isTestPath('tests/x.py')).toBe(true)
    expect(isTestPath('src/app.ts')).toBe(false)
  })

  it('parses the git log format', () => {
    const parsed = parseGitLog('abc\x00def\x00fix: x\nsrc/a.ts\n\nghi\x00\x00init\nREADME.md\n')
    expect(parsed).toHaveLength(2)
    expect(parsed[0]).toMatchObject({ hash: 'abc', parents: ['def'], subject: 'fix: x', files: ['src/a.ts'] })
    expect(parsed[1].parents).toEqual([])
  })

  it('mines only single-parent fix commits touching source, newest first', () => {
    const tasks = mineTasks(dir, { limit: 10 })
    expect(tasks).toHaveLength(1)
    expect(tasks[0].subject).toBe('fix(app): correct the increment')
    expect(tasks[0].files).toContain('app.ts')
    expect(tasks[0].parent).toMatch(/^[0-9a-f]{40}$/)
    expect(minedTaskPrompt(tasks[0])).toContain('fix(app): correct the increment')
  })

  it('honours the limit and returns [] outside a repo', () => {
    expect(mineTasks(dir, { limit: 0 })).toHaveLength(0)
    const plain = mkdtempSync(join(tmpdir(), 'forgelite-nogit-'))
    try {
      expect(mineTasks(plain)).toEqual([])
    } finally {
      rmSync(plain, { recursive: true, force: true })
    }
  })
})
