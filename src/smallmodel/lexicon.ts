/**
 * Offline domain lexicon with deterministic prompt grounding.
 *
 * Terms live in `lexicon.json` (project root or `.forgelite/lexicon.json`)
 * with `means`, `does_not_mean` and `signals` boundaries. Matching runs an
 * Aho-Corasick trie over the request text plus target paths before any
 * model call: microseconds, zero tokens. Only matched entries are injected
 * (never the whole dictionary), and when one word matches several scoped
 * senses the local signals pick one deterministically — a tie is reported
 * as ambiguous so the caller can ask instead of guessing.
 */
import { existsSync, readFileSync } from 'fs'
import { join } from 'path'
import { LexiconFileSchema, type LexiconTerm } from './schemas.js'

export interface LexiconMatch {
  term: string
  means: string
  doesNotMean: string[]
}

export interface LexiconResult {
  matched: LexiconMatch[]
  /** Terms whose scoped senses tied on score; the caller gates on these. */
  ambiguous: Array<{ term: string; options: string[] }>
}

/** Candidate lexicon file locations for `cwd`, checked in order. */
function lexiconPaths(cwd: string): string[] {
  return [join(cwd, 'lexicon.json'), join(cwd, '.forgelite', 'lexicon.json')]
}

/**
 * Load and validate `lexicon.json` for `cwd`. Returns [] when absent.
 * Throws with the file path and zod issue on a malformed file (fail fast:
 * a broken lexicon silently disabling grounding is worse).
 */
export function loadLexicon(cwd: string): LexiconTerm[] {
  for (const path of lexiconPaths(cwd)) {
    if (!existsSync(path)) continue
    const raw = JSON.parse(readFileSync(path, 'utf-8')) as unknown
    const parsed = LexiconFileSchema.safeParse(raw)
    if (!parsed.success) {
      throw new Error(`invalid lexicon ${path}: ${parsed.error.issues[0]?.message ?? 'schema mismatch'}`)
    }
    return parsed.data.terms
  }
  return []
}

interface TrieNode {
  next: Map<string, number>
  fail: number
  out: number[]
}

/**
 * Aho-Corasick multi-pattern matcher over lowercase strings. Patterns are
 * indexed by id; `search` returns every occurrence with its span.
 */
class AhoCorasick {
  private readonly nodes: TrieNode[] = [{ next: new Map(), fail: 0, out: [] }]

  /** Add pattern `word` under `id` (lowercased internally). */
  add(word: string, id: number): void {
    const w = word.toLowerCase()
    if (!w) return
    let cur = 0
    for (const ch of w) {
      let next = this.nodes[cur].next.get(ch)
      if (next === undefined) {
        next = this.nodes.length
        this.nodes.push({ next: new Map(), fail: 0, out: [] })
        this.nodes[cur].next.set(ch, next)
      }
      cur = next
    }
    this.nodes[cur].out.push(id)
  }

  /** Compute failure links (BFS). Call once after all `add`s. */
  build(): void {
    const queue: number[] = []
    for (const child of this.nodes[0].next.values()) {
      this.nodes[child].fail = 0
      queue.push(child)
    }
    while (queue.length > 0) {
      const cur = queue.shift() as number
      for (const [ch, child] of this.nodes[cur].next) {
        let fail = this.nodes[cur].fail
        while (fail !== 0 && !this.nodes[fail].next.has(ch)) fail = this.nodes[fail].fail
        const candidate = this.nodes[fail].next.get(ch)
        this.nodes[child].fail = candidate !== undefined && candidate !== child ? candidate : 0
        this.nodes[child].out.push(...this.nodes[this.nodes[child].fail].out)
        queue.push(child)
      }
    }
  }

  /** All pattern occurrences in `text` (lowercased internally). */
  search(text: string): Array<{ id: number; start: number; end: number }> {
    const t = text.toLowerCase()
    const hits: Array<{ id: number; start: number; end: number }> = []
    let cur = 0
    for (let i = 0; i < t.length; i++) {
      const ch = t[i]
      while (cur !== 0 && !this.nodes[cur].next.has(ch)) cur = this.nodes[cur].fail
      cur = this.nodes[cur].next.get(ch) ?? 0
      for (const id of this.nodes[cur].out) {
        const len = this.patternLength(id)
        hits.push({ id, start: i - len + 1, end: i + 1 })
      }
    }
    return hits
  }

  private readonly patternLengths: number[] = []
  private readonly patternTexts: string[] = []

  /** Register a pattern's text so spans can be computed on a hit. */
  addPattern(word: string, id: number): void {
    this.patternTexts[id] = word.toLowerCase()
    this.patternLengths[id] = word.toLowerCase().length
    this.add(word, id)
  }

  private patternLength(id: number): number {
    return this.patternLengths[id] ?? 0
  }
}

/** True when [start,end) in `text` sits on word boundaries. */
function onWordBoundary(text: string, start: number, end: number): boolean {
  const before = start > 0 ? text[start - 1] : ''
  const after = end < text.length ? text[end] : ''
  const word = (c: string) => /[A-Za-z0-9_]/.test(c)
  return !word(before) && !word(after)
}

/** Score one sense of a term against the request text and target paths. */
function senseScore(entry: LexiconTerm, haystack: string, paths: string[]): number {
  let score = 0
  for (const scope of entry.scope ?? []) {
    const prefix = scope.replace(/\*+$/, '').replace(/\/$/, '')
    if (prefix && paths.some((p) => p.includes(prefix) || p.startsWith(prefix))) score += 2
  }
  for (const signal of entry.signals ?? []) {
    if (haystack.includes(signal.toLowerCase())) score += 1
  }
  return score
}

/**
 * Match `request` (+ optional target paths) against loaded terms.
 * Deterministic: identical inputs always produce the identical result.
 */
export function matchLexicon(
  terms: LexiconTerm[],
  request: string,
  paths: string[] = [],
): LexiconResult {
  if (terms.length === 0) return { matched: [], ambiguous: [] }
  const matcher = new AhoCorasick()
  // One pattern per spelling (term + aliases), all mapping to the entry index.
  terms.forEach((entry, idx) => {
    for (const spelling of [entry.term, ...(entry.aliases ?? [])]) {
      matcher.addPattern(spelling, idx)
    }
  })
  matcher.build()

  const haystack = `${request}\n${paths.join('\n')}`.toLowerCase()
  const hitIds = new Set<number>()
  for (const hit of matcher.search(haystack)) {
    if (onWordBoundary(haystack, hit.start, hit.end)) hitIds.add(hit.id)
  }

  // Group by canonical term: several senses of one word resolve by score.
  const byTerm = new Map<string, number[]>()
  for (const idx of hitIds) {
    const key = terms[idx].term.toLowerCase()
    byTerm.set(key, [...(byTerm.get(key) ?? []), idx])
  }

  const matched: LexiconMatch[] = []
  const ambiguous: LexiconResult['ambiguous'] = []
  for (const [term, indices] of byTerm) {
    const scored = indices
      .map((idx) => ({ entry: terms[idx], score: senseScore(terms[idx], haystack, paths) }))
      .sort((a, b) => b.score - a.score)
    const best = scored[0]
    const tied = scored.filter((s) => s.score === best.score && s.entry.means !== best.entry.means)
    if (tied.length > 0 && best.score === 0) {
      ambiguous.push({ term, options: [best.entry, ...tied.map((t) => t.entry)].map((e) => e.means) })
      continue
    }
    matched.push({
      term,
      means: best.entry.means,
      doesNotMean: best.entry.does_not_mean ?? [],
    })
  }
  matched.sort((a, b) => a.term.localeCompare(b.term))
  ambiguous.sort((a, b) => a.term.localeCompare(b.term))
  return { matched, ambiguous }
}

/** Render matched entries as a delimited, machine-readable prompt block. */
export function formatLexiconBlock(matches: LexiconMatch[]): string {
  if (matches.length === 0) return ''
  const lines = matches.map((m) => {
    const neg = m.doesNotMean.length > 0 ? ` Does NOT mean: ${m.doesNotMean.join('; ')}.` : ''
    return `- ${m.term}: ${m.means}.${neg}`
  })
  return `[DOMAIN_LEXICON] (binding definitions for this project)\n${lines.join('\n')}`
}
