/**
 * Small-model prompt context — knowledge notes, skills, bootstrap summary.
 *
 * 's knowledge-injection and bundled-skills systems.
 * Three sources are merged into one bounded system-prompt section:
 *  - `knowledge//.forgelite/knowledge/` reference notes, keyword-matched
 *    against the request (default budget 1500 tokens ≈ 6000 chars)
 *  - skill files under `.forgelite/skills/`, `.agents/skills/`,
 *    `.claude/skills/` — name + description listed, bodies on match
 *  - the auto-detected bootstrap summary (see bootstrap.ts)
 * Everything is capped and failure-silent: missing dirs yield ''.
 */
import { existsSync, readdirSync, readFileSync, statSync } from 'fs'
import { join } from 'path'
import { detectBootstrap } from './bootstrap.js'
import { getBoneScriptGuide, shouldUseBoneScript } from '../tools/bone.js'
import { loadLexicon, matchLexicon, formatLexiconBlock } from './lexicon.js'

const KNOWLEDGE_MAX_CHARS = 6000
const SKILL_LIST_MAX_CHARS = 2000

/** Lowercase alphanumeric tokens of a string, for keyword-overlap scoring. */
function tokens(text: string): Set<string> {
  return new Set(text.toLowerCase().match(/[a-z0-9_]+/g) ?? [])
}

/** Read a directory's entries, [] on any failure. */
function listDir(path: string): string[] {
  try {
    return readdirSync(path)
  } catch {
    return []
  }
}

/** Read a file if it is a regular file, '' otherwise. */
function readIfFile(path: string): string {
  try {
    if (!statSync(path).isFile()) return ''
    return readFileSync(path, 'utf-8')
  } catch {
    return ''
  }
}

interface KnowledgeNote {
  title: string
  body: string
  score: number
}

/** Collect knowledge notes from cwd and score them against `request`. */
function knowledgeNotes(cwd: string, request: string): KnowledgeNote[] {
  const dirs = [join(cwd, 'knowledge'), join(cwd, '.forgelite', 'knowledge')]
  const requestTokens = tokens(request)
  const notes: KnowledgeNote[] = []
  for (const dir of dirs) {
    for (const entry of listDir(dir)) {
      if (!entry.endsWith('.md')) continue
      const body = readIfFile(join(dir, entry))
      if (!body) continue
      const noteTokens = tokens(`${entry} ${body.slice(0, 2000)}`)
      let score = 0
      for (const t of requestTokens) if (noteTokens.has(t)) score++
      notes.push({ title: entry.replace(/\.md$/, ''), body, score })
    }
  }
  return notes.sort((a, b) => b.score - a.score)
}

interface SkillEntry {
  name: string
  description: string
  body: string
}

/** One-line description from a SKILL.md body (frontmatter or first heading). */
function skillDescription(body: string): string {
  const fm = body.match(/^---\n[\s\S]*?description:\s*(.+)\n[\s\S]*?\n---/)
  if (fm) return fm[1].trim()
  const heading = body.match(/^#\s+(.+)$/m)
  return heading ? heading[1].trim() : ''
}

/** Bundled skill packs shipped with ForgeLite (packs/skills in the package). */
function bundledSkillRoots(): string[] {
  const here = (() => {
    try {
      return join(new URL('.', import.meta.url).pathname)
    } catch {
      return ''
    }
  })()
  return [
    here && join(here, '..', '..', 'packs', 'skills'),
    here && join(here, '..', '..', '..', 'packs', 'skills'),
    join(process.cwd(), 'packs', 'skills'),
  ].filter((p): p is string => Boolean(p))
}

/** Discover skills in the three supported layouts under `cwd`, plus bundled packs. */
function discoverSkills(cwd: string): SkillEntry[] {
  const roots = [
    join(cwd, '.forgelite', 'skills'),
    join(cwd, '.agents', 'skills'),
    join(cwd, '.claude', 'skills'),
    ...bundledSkillRoots(),
  ]
  const skills: SkillEntry[] = []
  const seenNames = new Set<string>()
  for (const root of roots) {
    for (const entry of listDir(root)) {
      if (seenNames.has(entry)) continue
      const dir = join(root, entry)
      try {
        if (!statSync(dir).isDirectory()) continue
      } catch {
        continue
      }
      const body = readIfFile(join(dir, 'SKILL.md'))
      if (!body) continue
      seenNames.add(entry)
      skills.push({ name: entry, description: skillDescription(body), body })
    }
  }
  return skills
}

/**
 * Build the bounded small-model context section for one turn. Returns ''
 * when nothing was found (the common case) so prompts stay byte-identical
 * to pre-merge ForgeLite for projects without these dirs.
 */
export function buildSmallModelContext(cwd: string, request: string): string {
  const sections: string[] = []

  const boot = detectBootstrap(cwd)
  if (boot.summary) sections.push(boot.summary)

  if (shouldUseBoneScript(request)) sections.push(`# BoneScript\n${getBoneScriptGuide()}`)

  // Domain lexicon grounding: only the terms matched in this request are
  // injected, with their does_not_mean boundaries. Absent/malformed lexicon
  // leaves the prompt exactly as it was before the merge.
  try {
    const terms = loadLexicon(cwd)
    if (terms.length > 0) {
      const block = formatLexiconBlock(matchLexicon(terms, request).matched)
      if (block) sections.push(block)
    }
  } catch { /* malformed lexicon never blocks a turn */ }

  const notes = knowledgeNotes(cwd, request).filter((n) => n.score > 0)
  if (notes.length > 0) {
    let used = 0
    const parts: string[] = []
    for (const note of notes) {
      if (used >= KNOWLEDGE_MAX_CHARS) break
      const chunk = note.body.slice(0, KNOWLEDGE_MAX_CHARS - used)
      parts.push(`## Knowledge: ${note.title}\n${chunk}`)
      used += chunk.length
    }
    sections.push(`# Relevant knowledge notes\n${parts.join('\n\n')}`)
  }

  const skills = discoverSkills(cwd)
  if (skills.length > 0) {
    const requestTokens = tokens(request)
    const lines = skills.map((s) => {
      const nameTokens = tokens(`${s.name} ${s.description}`)
      const relevant = [...requestTokens].some((t) => nameTokens.has(t))
      return `- ${s.name}${s.description ? ` — ${s.description}` : ''}${relevant ? ' (relevant to this request)' : ''}`
    })
    let listing = lines.join('\n')
    if (listing.length > SKILL_LIST_MAX_CHARS) listing = `${listing.slice(0, SKILL_LIST_MAX_CHARS)}…`
    sections.push(`# Available skills\n${listing}`)
  }

  return sections.join('\n\n')
}

/** True when `cwd` carries any small-model context source (cheap pre-check). */
export function hasSmallModelContext(cwd: string): boolean {
  return (
    existsSync(join(cwd, 'knowledge')) ||
    existsSync(join(cwd, '.forgelite', 'knowledge')) ||
    existsSync(join(cwd, '.forgelite', 'skills')) ||
    existsSync(join(cwd, '.agents', 'skills')) ||
    existsSync(join(cwd, '.claude', 'skills'))
  )
}
