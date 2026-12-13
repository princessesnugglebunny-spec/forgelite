/**
 * `forgelite council` and `forgelite review` — multi-role diff review.
 *
 * Council runs several reviewer personas (critic, red-team, qa-tester from
 * `packs/agents/`, or your own `.forgelite/agents/*.md`) over the current
 * diff, one model call each, and prints severity-ordered findings plus a
 * roll-up. Review is the single-pass form: findings + a proposed commit
 * message, optionally committed with `--commit`.
 *
 * Diff gathering, role loading, prompt building and output parsing are pure
 * or filesystem-local (unit-tested); the model calls are one-shot `chat`.
 */
import { execFileSync } from 'child_process'
import { existsSync, readdirSync, readFileSync } from 'fs'
import { join } from 'path'
import { chat } from '../llm/client.js'
import { loadConfig } from '../config.js'

export interface CouncilRole {
  name: string
  description: string
  body: string
}

/** Max diff chars handed to a role (a huge diff would crowd out the prompt). */
export const MAX_DIFF_CHARS = 60000

/** Directory of bundled role packs (dev + dist layouts). */
function bundledAgentsDir(): string | null {
  const here = (() => {
    try {
      return new URL('.', import.meta.url).pathname
    } catch {
      return ''
    }
  })()
  for (const candidate of [
    here && join(here, '..', '..', 'packs', 'agents'),
    here && join(here, '..', '..', '..', 'packs', 'agents'),
    join(process.cwd(), 'packs', 'agents'),
  ]) {
    if (candidate && existsSync(candidate)) return candidate
  }
  return null
}

/** First heading or `description:` frontmatter as a one-liner. */
export function roleDescription(body: string): string {
  const fm = body.match(/^---\r?\n[\s\S]*?description:\s*(.+)\r?\n[\s\S]*?^---/m)
  if (fm) return fm[1].trim()
  const heading = body.match(/^#\s+(.+)$/m)
  return heading ? heading[1].trim() : ''
}

/** Load roles from one directory of `<name>.md` files. */
function rolesFromDir(dir: string): CouncilRole[] {
  const roles: CouncilRole[] = []
  for (const entry of readdirSync(dir)) {
    if (!entry.endsWith('.md')) continue
    const body = readFileSync(join(dir, entry), 'utf-8')
    roles.push({ name: entry.replace(/\.md$/, ''), description: roleDescription(body), body })
  }
  return roles
}

/**
 * Available roles: project `.forgelite/agents/` first (yours win on a name
 * clash), then bundled packs. Sorted by name for determinism.
 */
export function loadRoles(cwd: string): CouncilRole[] {
  const projectDir = join(cwd, '.forgelite', 'agents')
  const project = existsSync(projectDir) ? rolesFromDir(projectDir) : []
  const bundledDir = bundledAgentsDir()
  const bundled = bundledDir ? rolesFromDir(bundledDir) : []
  const byName = new Map<string, CouncilRole>()
  for (const role of [...bundled, ...project]) byName.set(role.name, role)
  return [...byName.values()].sort((a, b) => a.name.localeCompare(b.name))
}

/** Review roles council runs by default, in order, when present. */
export const DEFAULT_COUNCIL_ROLES = ['critic', 'red-team', 'qa-tester']

/** The current diff (staged when `staged`, else working tree). Capped. */
export function gatherDiff(cwd: string, staged = false): string {
  try {
    const args = ['diff', ...(staged ? ['--cached'] : []), '--no-color']
    const diff = execFileSync('git', args, { cwd, encoding: 'utf-8', timeout: 10000, maxBuffer: 8 * 1024 * 1024 })
    if (diff.trim()) return diff.slice(0, MAX_DIFF_CHARS)
    // Explicitly staged review: empty means empty, never "show HEAD instead".
    if (staged) return ''
    // No diff yet (e.g. fresh repo): fall back to the last commit's change.
    const head = execFileSync('git', ['show', '--format=%s', '--no-color', 'HEAD'], {
      cwd, encoding: 'utf-8', timeout: 10000, maxBuffer: 8 * 1024 * 1024,
    })
    return head.slice(0, MAX_DIFF_CHARS)
  } catch {
    return ''
  }
}

/** Prompt for one council role over a diff. */
export function buildRolePrompt(role: CouncilRole, diff: string): string {
  return (
    `${role.body}\n\n` +
    'You are reviewing the following diff in a coding project. Report only real, actionable findings ' +
    'you can point at in the diff. For each finding use exactly this line format:\n' +
    '  BLOCKER|HIGH|MEDIUM|LOW <file>:<line> <one-sentence issue> → <one-sentence fix>\n' +
    'If you find nothing, reply exactly: NO FINDINGS\n\n' +
    `Diff:\n\`\`\`diff\n${diff}\n\`\`\``
  )
}

export type Severity = 'BLOCKER' | 'HIGH' | 'MEDIUM' | 'LOW'

export interface Finding {
  severity: Severity
  location: string
  issue: string
  fix: string
  /** Which role reported it. */
  role: string
}

const SEVERITIES: Severity[] = ['BLOCKER', 'HIGH', 'MEDIUM', 'LOW']

/** Parse `SEV file:line issue → fix` lines from a role's answer. */
export function parseFindings(text: string, role: string): Finding[] {
  const out: Finding[] = []
  for (const line of text.split('\n')) {
    const m = line.trim().match(/^(BLOCKER|HIGH|MEDIUM|LOW)\s+(\S+)\s+(.+?)(?:\s*→\s*(.+))?$/)
    if (!m) continue
    out.push({
      severity: m[1] as Severity,
      location: m[2],
      issue: m[3].trim(),
      fix: (m[4] ?? '').trim(),
      role,
    })
  }
  return out
}

/** Severity-ordered, deduplicated findings (same location+issue collapses). */
export function mergeFindings(findings: Finding[]): Finding[] {
  const seen = new Set<string>()
  const deduped: Finding[] = []
  for (const f of findings) {
    const key = `${f.location}|${f.issue.toLowerCase()}`
    if (seen.has(key)) continue
    seen.add(key)
    deduped.push(f)
  }
  return deduped.sort(
    (a, b) => SEVERITIES.indexOf(a.severity) - SEVERITIES.indexOf(b.severity) || a.location.localeCompare(b.location),
  )
}

/** Human roll-up: counts by severity + the one-line verdict. */
export function councilSummary(findings: Finding[], rolesRun: number): string {
  if (findings.length === 0) return `Council (${rolesRun} roles): no findings.`
  const counts = SEVERITIES.map((s) => ({ s, n: findings.filter((f) => f.severity === s).length })).filter((c) => c.n > 0)
  const verdict = findings.some((f) => f.severity === 'BLOCKER' || f.severity === 'HIGH')
    ? 'address blockers/high findings before committing'
    : 'no blockers'
  return `Council (${rolesRun} roles): ${counts.map((c) => `${c.n} ${c.s}`).join(', ')} — ${verdict}.`
}

/** Render findings for the terminal. */
export function formatFindings(findings: Finding[]): string {
  return findings.map((f) => `  ${f.severity.padEnd(7)} ${f.location}  ${f.issue}${f.fix ? ` → ${f.fix}` : ''}  [${f.role}]`).join('\n')
}

export interface CouncilOptions {
  cwd: string
  model?: string
  staged?: boolean
  roles?: string[]
}

/** Run the council over the diff. Returns exit code (0 no blockers, 1 blockers, 2 no model). */
export async function runCouncil(opts: CouncilOptions): Promise<number> {
  const cfg = loadConfig()
  const model = opts.model ?? cfg.model
  if (!model) {
    process.stderr.write('ForgeLite: no model configured. Run `ForgeLite` once to pick one, or pass --model.\n')
    return 2
  }
  const diff = gatherDiff(opts.cwd, opts.staged ?? false)
  if (!diff.trim()) {
    process.stdout.write('Council: no diff to review.\n')
    return 0
  }
  const wanted = opts.roles ?? DEFAULT_COUNCIL_ROLES
  const roles = loadRoles(opts.cwd).filter((r) => wanted.includes(r.name))
  const runRoles = roles.length > 0 ? roles : [{ name: 'critic', description: 'stand-in critic', body: 'You are a skeptical senior code reviewer.' }]
  const findings: Finding[] = []
  for (const role of runRoles) {
    process.stdout.write(`council: ${role.name} reviewing…\n`)
    let answer = ''
    try {
      for await (const chunk of chat(model, [{ role: 'user', content: buildRolePrompt(role, diff) }], undefined, { temperature: 0.2 })) {
        if (chunk.content) answer += chunk.content
      }
    } catch (err) {
      process.stderr.write(`council: ${role.name} failed: ${err instanceof Error ? err.message : String(err)}\n`)
      continue
    }
    findings.push(...parseFindings(answer, role.name))
  }
  const merged = mergeFindings(findings)
  if (merged.length > 0) process.stdout.write(formatFindings(merged) + '\n')
  process.stdout.write(councilSummary(merged, runRoles.length) + '\n')
  return merged.some((f) => f.severity === 'BLOCKER' || f.severity === 'HIGH') ? 1 : 0
}

export interface ReviewOptions {
  cwd: string
  model?: string
  staged?: boolean
  /** Commit the reviewed (staged) changes with the generated message. */
  commit?: boolean
}

export interface ReviewOutput {
  findings: Finding[]
  commitMessage: string
}

/** Parse a review answer: findings lines plus a COMMIT_MESSAGE block. */
export function parseReviewOutput(text: string): ReviewOutput {
  const marker = text.match(/COMMIT_MESSAGE:\s*\n?([\s\S]*)$/)
  const commitMessage = (marker?.[1] ?? '')
    .split('\n')
    .map((l) => l.trim())
    .find((l) => l.length > 0 && !l.startsWith('```')) ?? ''
  const findingsText = marker ? text.slice(0, marker.index) : text
  return { findings: parseFindings(findingsText, 'review'), commitMessage }
}

/** One-pass review prompt: findings + commit message. */
export function buildReviewPrompt(diff: string): string {
  return (
    'Review this diff as a senior engineer. Report only real, actionable findings in this exact format:\n' +
    '  BLOCKER|HIGH|MEDIUM|LOW <file>:<line> <issue> → <fix>\n' +
    'Then, on its own section, propose a conventional-commit message:\n' +
    '  COMMIT_MESSAGE:\n  <type(scope): summary>\n' +
    'If nothing is wrong, still propose the commit message.\n\n' +
    `Diff:\n\`\`\`diff\n${diff}\n\`\`\``
  )
}

/** Run one review pass; optionally commit staged changes. Exit 0 unless blockers or a commit fails. */
export async function runReview(opts: ReviewOptions): Promise<number> {
  const cfg = loadConfig()
  const model = opts.model ?? cfg.model
  if (!model) {
    process.stderr.write('ForgeLite: no model configured. Run `ForgeLite` once to pick one, or pass --model.\n')
    return 2
  }
  const diff = gatherDiff(opts.cwd, opts.staged ?? false)
  if (!diff.trim()) {
    process.stdout.write('Review: no diff to review.\n')
    return 0
  }
  let answer = ''
  for await (const chunk of chat(model, [{ role: 'user', content: buildReviewPrompt(diff) }], undefined, { temperature: 0.2 })) {
    if (chunk.content) answer += chunk.content
  }
  const { findings, commitMessage } = parseReviewOutput(answer)
  if (findings.length > 0) process.stdout.write(formatFindings(findings) + '\n')
  process.stdout.write(councilSummary(findings, 1) + '\n')
  if (commitMessage) process.stdout.write(`proposed commit message: ${commitMessage}\n`)

  if (opts.commit) {
    if (!commitMessage) {
      process.stderr.write('Review: no commit message was generated; nothing committed.\n')
      return 1
    }
    try {
      execFileSync('git', ['commit', '-m', commitMessage], { cwd: opts.cwd, stdio: 'inherit' })
    } catch {
      return 1
    }
  }
  return findings.some((f) => f.severity === 'BLOCKER' || f.severity === 'HIGH') ? 1 : 0
}
