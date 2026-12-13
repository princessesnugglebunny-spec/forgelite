/**
 * `forgelite ask "<question>"` — answer a question about this codebase,
 * with citations, in one model call.
 *
 * Retrieval is local and deterministic (hybrid_search: exact + BM25/vector
 * over symbol chunks), then the top files are read around their match and
 * packed into one bounded prompt. The model answers with [n] citations; the
 * sources footer maps each n back to file:line, and a weak-retrieval case is
 * told to say so rather than invent an answer.
 */
import { readFileSync } from 'fs'
import { join } from 'path'
import { chat } from '../llm/client.js'
import { loadConfig, resolveProvider } from '../config.js'
import { hybridSearch } from '../tools/hybrid_search.js'
import { configuredEmbedModel, embedTexts, rerankBySimilarity } from '../smallmodel/embeddings.js'

export interface AskSource {
  /** 1-based citation number. */
  n: number
  path: string
  line: number
  excerpt: string
}

/** Total chars of source excerpts handed to the model. */
const MAX_CONTEXT_CHARS = 24000
/** Lines of context around a match. */
const WINDOW_LINES = 40

/**
 * Retrieve sources for `question`: hybrid search, then a bounded window of
 * each top file around the match line. One source per file, deduplicated,
 * capped by MAX_CONTEXT_CHARS. Missing/unreadable files are skipped.
 */
export function gatherSources(cwd: string, question: string, limit = 6): AskSource[] {
  let results: ReturnType<typeof hybridSearch>
  try {
    results = hybridSearch(question, { root: cwd, mode: 'hybrid', limit: limit * 3 })
  } catch {
    return []
  }
  const sources: AskSource[] = []
  const seen = new Set<string>()
  let used = 0
  for (const r of results) {
    if (sources.length >= limit || used >= MAX_CONTEXT_CHARS) break
    if (seen.has(r.path)) continue
    seen.add(r.path)
    let text: string
    try {
      text = readFileSync(join(cwd, r.path), 'utf-8')
    } catch {
      continue
    }
    const lines = text.split('\n')
    const start = Math.max(0, r.line - 1 - WINDOW_LINES / 2)
    const end = Math.min(lines.length, r.line - 1 + WINDOW_LINES / 2)
    const excerpt = lines.slice(start, end).join('\n').slice(0, MAX_CONTEXT_CHARS - used)
    if (!excerpt) continue
    used += excerpt.length
    sources.push({ n: sources.length + 1, path: r.path, line: r.line, excerpt })
  }
  return sources
}

/** Build the single-call prompt: numbered sources first, question last. */
export function buildAskPrompt(question: string, sources: AskSource[]): string {
  if (sources.length === 0) {
    return (
      `Question about this codebase: ${question}\n\n` +
      'No relevant code was found by local search. Say plainly that you could not find it '
      + 'and suggest what to search for, rather than guessing.'
    )
  }
  const blocks = sources.map(
    (s) => `[${s.n}] ${s.path}:${s.line}\n\`\`\`\n${s.excerpt}\n\`\`\``,
  )
  return (
    'Answer the question using ONLY the numbered sources below. Cite every claim with '
    + 'its source number like [1] or [2]. If the sources do not settle it, say what is missing '
    + 'instead of guessing.\n\n'
    + `Sources:\n\n${blocks.join('\n\n')}\n\nQuestion: ${question}`
  )
}

/** Citation numbers actually used in an answer, in order of first use. */
export function citedIndices(answer: string): number[] {
  const seen: number[] = []
  for (const m of answer.matchAll(/\[(\d{1,2})\]/g)) {
    const n = Number(m[1])
    if (!seen.includes(n)) seen.push(n)
  }
  return seen
}

/** Sources footer for the terminal. */
export function sourcesFooter(sources: AskSource[]): string {
  if (sources.length === 0) return ''
  return `\nsources:\n${sources.map((s) => `  [${s.n}] ${s.path}:${s.line}`).join('\n')}`
}

export interface AskOptions {
  question: string
  cwd: string
  /** Override the configured model for this question. */
  model?: string
}

/**
 * Answer `question` from the local codebase. Returns the process exit code:
 * 2 with no model configured, 0 otherwise.
 */
export async function runAsk(opts: AskOptions): Promise<number> {
  const cfg = loadConfig()
  const model = opts.model ?? cfg.model
  if (!model) {
    process.stderr.write('ForgeLite: no model configured. Run `ForgeLite` once to pick one, or pass --model.\n')
    return 2
  }
  const sources = gatherSources(opts.cwd, opts.question)
  // Optional semantic re-rank: when an embedding model is configured and the
  // server answers, order sources by cosine to the question. On any failure
  // the deterministic retrieval order is kept.
  const embedModel = configuredEmbedModel()
  let ranked = sources
  if (embedModel && sources.length > 1) {
    try {
      const baseUrl = resolveProvider().entry.baseUrl
      const vectors = await embedTexts(baseUrl, embedModel, [opts.question, ...sources.map((s) => s.excerpt)])
      if (vectors) {
        const [queryVec, ...docVecs] = vectors
        ranked = rerankBySimilarity(queryVec, sources, docVecs).map((s, i) => ({ ...s, n: i + 1 }))
      }
    } catch { /* keep retrieval order */ }
  }
  const prompt = buildAskPrompt(opts.question, ranked)
  let answer = ''
  for await (const chunk of chat(model, [{ role: 'user', content: prompt }], undefined, { temperature: 0.2 })) {
    if (chunk.content) {
      answer += chunk.content
      process.stdout.write(chunk.content)
    }
  }
  if (!answer.trim()) process.stdout.write('(no answer)')
  process.stdout.write(sourcesFooter(ranked) + '\n')
  return 0
}
