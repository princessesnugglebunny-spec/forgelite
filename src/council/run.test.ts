import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import { execFileSync } from 'child_process'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'fs'
import { join } from 'path'
import { tmpdir } from 'os'
import {
  loadRoles, gatherDiff, buildRolePrompt, parseFindings, mergeFindings,
  councilSummary, formatFindings, parseReviewOutput, buildReviewPrompt,
  roleDescription, DEFAULT_COUNCIL_ROLES,
} from './run.js'

/** Init a real git repo at dir with one commit, then leave a working change. */
function initRepoWithChange(dir: string): void {
  const git = (args: string[]) =>
    execFileSync('git', args, { cwd: dir, encoding: 'utf-8', env: { ...process.env, GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@t', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@t' } })
  git(['init', '-q'])
  writeFileSync(join(dir, 'a.ts'), 'export const a = 1\n')
  git(['add', '.'])
  git(['commit', '-qm', 'init'])
  writeFileSync(join(dir, 'a.ts'), 'export const a = 2\n')
}

describe('council', () => {
  let dir: string
  beforeEach(() => { dir = mkdtempSync(join(tmpdir(), 'forgelite-council-')) })
  afterEach(() => rmSync(dir, { recursive: true, force: true }))

  it('loads roles from project dirs with project entries winning', () => {
    mkdirSync(join(dir, '.forgelite', 'agents'), { recursive: true })
    writeFileSync(join(dir, '.forgelite', 'agents', 'critic.md'), '# My Critic\ncustom\n')
    writeFileSync(join(dir, '.forgelite', 'agents', 'extra.md'), '---\ndescription: Extra role\n---\nbody\n')
    const roles = loadRoles(dir)
    const critic = roles.find((r) => r.name === 'critic')
    expect(critic?.body).toContain('custom')
    expect(roles.find((r) => r.name === 'extra')?.description).toBe('Extra role')
    // Bundled packs are present in this repo too.
    for (const name of DEFAULT_COUNCIL_ROLES) expect(roles.some((r) => r.name === name)).toBe(true)
    expect(roleDescription('# Heading\n')).toBe('Heading')
  })

  it('gathers the working-tree diff and the staged diff separately', () => {
    initRepoWithChange(dir)
    const unstaged = gatherDiff(dir, false)
    expect(unstaged).toContain('-export const a = 1')
    expect(unstaged).toContain('+export const a = 2')
    expect(gatherDiff(dir, true).trim()).toBe('')
  })

  it('returns empty diff outside a repo', () => {
    expect(gatherDiff(dir)).toBe('')
  })

  it('builds a role prompt with the strict finding format', () => {
    const prompt = buildRolePrompt({ name: 'critic', description: '', body: 'You are a critic.' }, 'diff body')
    expect(prompt).toContain('You are a critic.')
    expect(prompt).toContain('BLOCKER|HIGH|MEDIUM|LOW')
    expect(prompt).toContain('diff body')
  })

  it('parses, dedupes and severity-orders findings', () => {
    const text = [
      'LOW a.ts:9 naming nit → rename it',
      'BLOCKER a.ts:3 null deref → guard it',
      'BLOCKER a.ts:3 null deref → guard it',
      'not a finding',
      'HIGH b.ts:1 race → lock',
    ].join('\n')
    const parsed = parseFindings(text, 'critic')
    expect(parsed).toHaveLength(4)
    const merged = mergeFindings(parsed)
    expect(merged[0].severity).toBe('BLOCKER')
    expect(merged.map((f) => f.severity)).toEqual(['BLOCKER', 'HIGH', 'LOW'])
    expect(formatFindings(merged)).toContain('[critic]')
  })

  it('summarises with verdicts', () => {
    expect(councilSummary([], 3)).toContain('no findings')
    const blocker = parseFindings('BLOCKER x.ts:1 boom → fix', 'r')
    expect(councilSummary(blocker, 1)).toContain('address blockers')
    const low = parseFindings('LOW x.ts:1 nit → rename', 'r')
    expect(councilSummary(low, 1)).toContain('no blockers')
  })
})

describe('review', () => {
  it('parses findings and the proposed commit message', () => {
    const answer = [
      'MEDIUM a.ts:2 unused import → remove it',
      '',
      'COMMIT_MESSAGE:',
      '```',
      'fix(a): drop unused import',
      '```',
    ].join('\n')
    const out = parseReviewOutput(answer)
    expect(out.findings).toHaveLength(1)
    expect(out.commitMessage).toBe('fix(a): drop unused import')
  })

  it('handles answers with no findings and no message', () => {
    const out = parseReviewOutput('nothing to report')
    expect(out.findings).toEqual([])
    expect(out.commitMessage).toBe('')
  })

  it('builds the review prompt with both output sections', () => {
    const prompt = buildReviewPrompt('diff')
    expect(prompt).toContain('COMMIT_MESSAGE:')
    expect(prompt).toContain('BLOCKER|HIGH|MEDIUM|LOW')
  })
})
