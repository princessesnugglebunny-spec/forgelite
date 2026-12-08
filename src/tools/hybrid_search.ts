/**
 * Hybrid code search — exact matching + offline semantic ranking in one tool.
 *
 * Ported from smallcode's `src/tools/hybrid_search.js`. `grep` answers "where
 * is this string"; `hybrid_search` also answers "where is the code that does
 * this thing" with no downloads and no model calls: files are chunked at
 * symbol boundaries, scored by BM25 over token frequencies plus cosine
 * similarity over hashed token vectors, and exact regex hits get a boost.
 * Runs synchronously over the confined project tree with hard caps.
 */
import { readdirSync, readFileSync, statSync } from 'fs'
import { join, relative, extname } from 'path'
import { confinePath } from './paths.js'
import type { Tool } from './types.js'

const SKIP_DIRS = new Set(['.git', 'node_modules', 'dist', '.forgelite', '__pycache__', '.next', 'target'])
const SOURCE_EXTS = new Set([
  '.ts', '.tsx', '.js', '.jsx', '.mjs', '.cjs', '.py', '.go', '.rs', '.rb',
  '.java', '.c', '.h', '.cpp', '.hpp', '.cs', '.php', '.swift', '.kt', '.md',
])

const DEFAULT_MAX_FILES = 1500
const DEFAULT_MAX_BYTES = 524288

export type HybridMode = 'hybrid' | 'regex' | 'keyword' | 'semantic'

interface Chunk {
  path: string
  startLine: number
  text: string
  tf: Map<string, number>
  vec: Map<string, number>
  len: number
}

/** Tokenize into lowercase word tokens for scoring. */
export function tokenize(text: string): string[] {
  return text.toLowerCase().match(/[a-z0-9_]{2,}/g) ?? []
}

/** Term-frequency map for one text. */
function termFreq(tokens: string[]): Map<string, number> {
  const tf = new Map<string, number>()
  for (const t of tokens) tf.set(t, (tf.get(t) ?? 0) + 1)
  return tf
}

/** Hashed embedding vector: token → count in a fixed bucket space. */
function hashedVector(tf: Map<string, number>): Map<string, number> {
  return tf
}

/** Cosine similarity between two sparse vectors. */
export function cosine(a: Map<string, number>, b: Map<string, number>): number {
  let dot = 0
  let na = 0
  let nb = 0
  for (const v of a.values()) na += v * v
  for (const v of b.values()) nb += v * v
  if (na === 0 || nb === 0) return 0
  const [small, big] = a.size <= b.size ? [a, b] : [b, a]
  for (const [k, v] of small) dot += v * (big.get(k) ?? 0)
  return dot / (Math.sqrt(na) * Math.sqrt(nb))
}

/** True when a line starts a chunk (symbol boundary heuristic). */
export function detectSymbol(line: string): boolean {
  return /^\s*(export\s+)?(async\s+)?(function|class|const|let|var|def|fn|type|interface|enum)\b/.test(line)
    || /^\s*(pub\s+)?(async\s+)?fn\s+\w+/.test(line)
    || /^\s*\w+\s*\([^)]*\)\s*\{?\s*$/.test(line)
}

/** Split file content into ≤80-line chunks snapped to symbol starts. */
export function chunkFile(relPath: string, content: string): Chunk[] {
  const lines = content.split('\n')
  const starts: number[] = [0]
  for (let i = 1; i < lines.length; i++) {
    if (i - starts[starts.length - 1] >= 80 || detectSymbol(lines[i])) starts.push(i)
  }
  return starts.map((start) => {
    const endIdx = starts.find((s) => s > start) ?? lines.length
    const text = lines.slice(start, Math.min(endIdx, start + 80)).join('\n')
    const tf = termFreq(tokenize(text))
    return { path: relPath, startLine: start + 1, text, tf, vec: hashedVector(tf), len: Math.max(1, tf.size) }
  })
}

/** Compile the exact-match pattern for a mode; null in semantic mode. */
export function compilePattern(query: string, mode: HybridMode): RegExp | null {
  if (mode === 'semantic') return null
  if (mode === 'regex') {
    try {
      return new RegExp(query, 'i')
    } catch {
      return new RegExp(query.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i')
    }
  }
  return new RegExp(query.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i')
}

interface SearchResult {
  path: string
  line: number
  score: number
  exact: boolean
  snippet: string
}

/** Walk `root` (confined by the caller) collecting source chunks. */
function collectChunks(root: string, maxFiles: number, maxBytes: number): Chunk[] {
  const chunks: Chunk[] = []
  let files = 0
  const stack: string[] = [root]
  while (stack.length > 0 && files < maxFiles) {
    const dir = stack.pop() as string
    let entries: string[]
    try {
      entries = readdirSync(dir)
    } catch {
      continue
    }
    for (const entry of entries) {
      if (files >= maxFiles) break
      if (entry.startsWith('.') && entry !== '.env') continue
      const full = join(dir, entry)
      let st
      try {
        st = statSync(full)
      } catch {
        continue
      }
      if (st.isDirectory()) {
        if (!SKIP_DIRS.has(entry)) stack.push(full)
        continue
      }
      if (!st.isFile() || st.size > maxBytes || !SOURCE_EXTS.has(extname(entry).toLowerCase())) continue
      let content: string
      try {
        content = readFileSync(full, 'utf-8')
      } catch {
        continue
      }
      if (content.includes('\0')) continue
      files++
      chunks.push(...chunkFile(relative(root, full), content))
    }
  }
  return chunks
}

/**
 * Search `root` for `query`. BM25 + cosine for semantic ranking; exact
 * regex/keyword hits boosted. Returns ranked results (best first).
 */
export function hybridSearch(
  query: string,
  opts: { root?: string; mode?: HybridMode; limit?: number; maxFiles?: number; maxBytes?: number } = {},
): SearchResult[] {
  const root = opts.root ?? process.cwd()
  const mode: HybridMode = opts.mode ?? 'hybrid'
  const limit = opts.limit ?? 10
  const maxFiles = Number(process.env.FORGELITE_HYBRID_MAX_FILES ?? process.env.SMALLCODE_HYBRID_MAX_FILES) || opts.maxFiles || DEFAULT_MAX_FILES
  const maxBytes = Number(process.env.FORGELITE_HYBRID_MAX_BYTES ?? process.env.SMALLCODE_HYBRID_MAX_BYTES) || opts.maxBytes || DEFAULT_MAX_BYTES
  const chunks = collectChunks(root, maxFiles, maxBytes)
  if (chunks.length === 0) return []

  const pattern = compilePattern(query, mode)
  const qTokens = tokenize(query)
  const qTf = termFreq(qTokens)

  // BM25 idf over the chunk corpus.
  const df = new Map<string, number>()
  for (const c of chunks) {
    for (const t of c.tf.keys()) df.set(t, (df.get(t) ?? 0) + 1)
  }
  const N = chunks.length
  const avgLen = chunks.reduce((s, c) => s + c.len, 0) / N
  const idf = (t: string) => Math.log(1 + (N - (df.get(t) ?? 0) + 0.5) / ((df.get(t) ?? 0) + 0.5))

  const results: SearchResult[] = []
  for (const c of chunks) {
    let bm25 = 0
    for (const t of qTf.keys()) {
      const tf = c.tf.get(t) ?? 0
      if (tf === 0) continue
      const k1 = 1.5
      const b = 0.75
      bm25 += idf(t) * ((tf * (k1 + 1)) / (tf + k1 * (1 - b + (b * c.len) / avgLen)))
    }
    const cos = cosine(qTf, c.vec)
    let score = mode === 'semantic' ? cos : bm25 + 0.6 * cos

    let exact = false
    let snippet = ''
    let lineNo = c.startLine
    if (pattern) {
      const lines = c.text.split('\n')
      let hits = 0
      for (let i = 0; i < lines.length; i++) {
        if (pattern.test(lines[i])) {
          hits++
          if (!snippet) {
            snippet = lines[i].trim().slice(0, 160)
            lineNo = c.startLine + i
          }
        }
      }
      if (hits > 0) {
        exact = true
        score += 2.0 + Math.min(hits, 5) * 0.2
      } else if (mode === 'regex' || mode === 'keyword') {
        continue
      }
    }
    if (!exact && !snippet) {
      const first = c.text.split('\n').find((l) => l.trim())
      snippet = (first ?? '').trim().slice(0, 160)
    }
    if (score <= 0) continue
    results.push({ path: c.path, line: lineNo, score, exact, snippet })
  }
  return results.sort((a, b) => b.score - a.score).slice(0, limit)
}

/** Format ranked results for the model/user. */
export function formatResults(results: SearchResult[]): string {
  if (results.length === 0) return 'No matches.'
  return results
    .map((r) => `${r.exact ? '●' : '○'} ${r.path}:${r.line} (score ${r.score.toFixed(2)}) ${r.snippet}`)
    .join('\n')
}

interface Input {
  query: string
  mode?: HybridMode
  max_results?: number
}

export const hybrid_search: Tool<Input> = {
  name: 'hybrid_search',
  description:
    'Project search: exact matches first, then offline semantic (BM25/vector) ranking. Modes: hybrid (default), regex, keyword, semantic.',
  input_schema: {
    type: 'object',
    properties: {
      query: { type: 'string', description: 'What to find — words, a regex, or a plain-English description' },
      mode: { type: 'string', description: 'hybrid | regex | keyword | semantic (default hybrid)', enum: ['hybrid', 'regex', 'keyword', 'semantic'] },
      max_results: { type: 'number', description: 'Max results (default 10)' },
    },
    required: ['query'],
  },
  handler: ({ query, mode, max_results }) => {
    try {
      const root = confinePath('.')
      const results = hybridSearch(query, {
        root,
        mode: (mode as HybridMode) ?? 'hybrid',
        limit: max_results ? Math.max(1, Math.floor(max_results)) : 10,
      })
      return { content: formatResults(results) }
    } catch (err) {
      return { content: err instanceof Error ? err.message : String(err), is_error: true }
    }
  },
}
