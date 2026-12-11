/**
 * Grow/Learn promotion — turn observed failures into indexed knowledge.
 *
 * Deliberately a HUMAN command, never an agent action: `lexicon suggest`
 * mines the evidence log for recurring failure vocabulary and proposes
 * `does_not_mean`/`signals` entries (it never writes them), and
 * `capability add` appends one verified capability to the index. The agent
 * can only *record* evidence; promotion stays an explicit operator step.
 */
import { existsSync, readFileSync, writeFileSync, renameSync, mkdirSync } from 'fs'
import { join, dirname } from 'path'
import { CapabilitiesFileSchema, LexiconFileSchema, type Capability } from '../smallmodel/schemas.js'
import { loadEvidence } from '../smallmodel/evidence.js'
import { loadLexicon } from '../smallmodel/lexicon.js'

export interface LexiconSuggestion {
  term: string
  /** Why it was suggested: the observed failure line(s), deduplicated. */
  seen_in: string[]
  /** Proposed fields to merge into that term's entry. */
  propose: { does_not_mean?: string[]; signals?: string[] }
}

/** Words too common in error text to be meaningful signals. */
const STOPWORDS = new Set([
  'error', 'failed', 'failure', 'exception', 'cannot', 'could', 'would', 'should',
  'the', 'this', 'that', 'with', 'from', 'have', 'into', 'when', 'what', 'your',
  'line', 'file', 'exit', 'code', 'command', 'tool', 'result', 'timeout', 'after',
])

/** Meaningful lowercase words of a failure line. */
function failureWords(line: string): string[] {
  return (line.toLowerCase().match(/[a-z][a-z0-9_-]{2,}/g) ?? []).filter((w) => !STOPWORDS.has(w))
}

/**
 * Suggest lexicon refinements from the evidence log.
 *
 * - A failure mentioning an already-defined term proposes tightening that
 *   term (`does_not_mean` from the failure vocabulary, `signals` from the
 *   recurring words around it).
 * - A recurring non-stopword (≥ `minCount` failures) that no term defines
 *   is proposed as a new term to define.
 */
export function suggestLexiconEntries(
  cwd: string,
  opts: { minCount?: number } = {},
): LexiconSuggestion[] {
  const minCount = opts.minCount ?? 2
  const entries = loadEvidence(cwd)
  const terms = (() => {
    try { return loadLexicon(cwd) } catch { return [] }
  })()
  const known = new Map(terms.map((t) => [t.term.toLowerCase(), t]))

  const occurrences = new Map<string, string[]>()
  for (const entry of entries) {
    for (const line of entry.failed) {
      for (const w of failureWords(line)) {
        occurrences.set(w, [...(occurrences.get(w) ?? []), line.slice(0, 120)])
      }
    }
  }

  const suggestions: LexiconSuggestion[] = []
  for (const [word, lines] of occurrences) {
    if (lines.length < minCount) continue
    const existing = known.get(word)
    if (existing) {
      const evidence = [...new Set(lines)].slice(0, 3)
      suggestions.push({
        term: existing.term,
        seen_in: evidence,
        propose: {
          does_not_mean: [`TODO: the generic sense of "${word}" (observed failing: ${evidence[0]})`],
          signals: [...new Set(failureWords(evidence.join(' ')))].filter((w) => w !== word).slice(0, 4),
        },
      })
    } else if (word.length >= 4) {
      suggestions.push({
        term: word,
        seen_in: [...new Set(lines)].slice(0, 3),
        propose: { signals: [...new Set(failureWords(lines.join(' ')))].slice(0, 4) },
      })
    }
  }
  return suggestions.sort((a, b) => b.seen_in.length - a.seen_in.length || a.term.localeCompare(b.term))
}

/** Render suggestions as ready-to-paste lexicon.json entries. */
export function formatSuggestions(suggestions: LexiconSuggestion[]): string {
  if (suggestions.length === 0) return 'No recurring failure vocabulary found in the evidence log.'
  const out = suggestions.map((s) =>
    JSON.stringify({ term: s.term, means: '<define it>', ...s.propose }, null, 2),
  )
  return (
    'Proposed lexicon entries (review, fill in `means`, then paste into lexicon.json):\n\n' +
    out.join('\n\n')
  )
}

/**
 * Append one capability to `capabilities.json` (creating the file if
 * absent). Validates the result against the schema; atomic write. Returns
 * the total capability count. Throws on an invalid entry or duplicate name.
 */
export function addCapability(cwd: string, cap: Capability): number {
  const path = join(cwd, 'capabilities.json')
  const existing = existsSync(path)
    ? CapabilitiesFileSchema.parse(JSON.parse(readFileSync(path, 'utf-8')))
    : { capabilities: [] as Capability[] }
  if (existing.capabilities.some((c) => c.name === cap.name)) {
    throw new Error(`capability "${cap.name}" already exists in ${path}`)
  }
  const next = { ...existing, capabilities: [...existing.capabilities, cap] }
  const validated = CapabilitiesFileSchema.parse(next)
  mkdirSync(dirname(path), { recursive: true })
  const tmp = `${path}.tmp`
  writeFileSync(tmp, `${JSON.stringify(validated, null, 2)}\n`, 'utf-8')
  renameSync(tmp, path)
  return validated.capabilities.length
}

/** Validate one lexicon.json file body (used by docs/tests). */
export function validateLexiconFile(raw: unknown): boolean {
  return LexiconFileSchema.safeParse(raw).success
}
