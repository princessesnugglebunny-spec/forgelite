/**
 * Real embeddings via llama.cpp's OpenAI-compatible `/v1/embeddings`.
 *
 * The offline hashed-vector search needs no server and no downloads, but a
 * real embedding model served by llama.cpp ranks far better. This module is
 * the optional upgrade path: when `FORGELITE_EMBED_MODEL` is set and the
 * active server answers, `ask` re-ranks its retrieved sources by cosine
 * similarity to the question; on any failure the deterministic order is
 * kept. Batched and bounded, with an explicit timeout.
 */

/** Cosine similarity of two equal-length vectors (0 on a length mismatch/zero). */
export function cosineSimilarity(a: number[], b: number[]): number {
  if (a.length !== b.length || a.length === 0) return 0
  let dot = 0
  let na = 0
  let nb = 0
  for (let i = 0; i < a.length; i++) {
    dot += a[i] * b[i]
    na += a[i] * a[i]
    nb += b[i] * b[i]
  }
  return na === 0 || nb === 0 ? 0 : dot / (Math.sqrt(na) * Math.sqrt(nb))
}

type FetchLike = (url: string, init?: { method?: string; headers?: Record<string, string>; body?: string; signal?: AbortSignal }) => Promise<{ ok: boolean; json?: () => Promise<unknown> }>

/** Max texts per embeddings request (server-side batch limits). */
export const MAX_EMBED_BATCH = 32
/** Per-request deadline. */
const EMBED_TIMEOUT_MS = 20000

/**
 * Embed `texts` with `model` at `baseUrl` (`http://host:port` or with /v1).
 * Returns one vector per input, or null on any failure (caller falls back).
 */
export async function embedTexts(
  baseUrl: string,
  model: string,
  texts: string[],
  fetchFn: FetchLike = fetch as unknown as FetchLike,
): Promise<number[][] | null> {
  if (texts.length === 0) return []
  if (texts.length > MAX_EMBED_BATCH) return null
  const url = `${baseUrl.replace(/\/$/, '')}${/\/v1$/.test(baseUrl) ? '' : '/v1'}/embeddings`
  try {
    const res = await fetchFn(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ model, input: texts }),
      signal: AbortSignal.timeout(EMBED_TIMEOUT_MS),
    })
    if (!res.ok || !res.json) return null
    const body = (await res.json()) as { data?: Array<{ embedding?: unknown }> }
    const vectors = (body.data ?? []).map((d) => d.embedding)
    if (vectors.length !== texts.length) return null
    if (!vectors.every((v): v is number[] => Array.isArray(v) && v.every((x) => typeof x === 'number'))) return null
    return vectors
  } catch {
    return null
  }
}

/**
 * Re-rank `items` by cosine to `queryVector` (best first). `vectors[i]` is
 * items[i]'s embedding; a null vector keeps the item's original position
 * score of 0 so it can never outrank a real match.
 */
export function rerankBySimilarity<T>(queryVector: number[], items: T[], vectors: Array<number[] | null>): T[] {
  return items
    .map((item, i) => ({ item, score: vectors[i] ? cosineSimilarity(queryVector, vectors[i] as number[]) : 0 }))
    .sort((a, b) => b.score - a.score)
    .map((x) => x.item)
}

/**
 * Embedding model configured for this run, or null. `FORGELITE_EMBED_MODEL`
 * (legacy `SMALLCODE_EMBED_MODEL`) names it; the server is the active
 * provider's base URL, passed by the caller.
 */
export function configuredEmbedModel(env: Record<string, string | undefined> = process.env): string | null {
  return env.FORGELITE_EMBED_MODEL ?? env.SMALLCODE_EMBED_MODEL ?? null
}
