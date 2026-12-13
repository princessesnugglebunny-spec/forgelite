import { describe, it, expect } from 'vitest'
import {
  cosineSimilarity, embedTexts, rerankBySimilarity, configuredEmbedModel, MAX_EMBED_BATCH,
} from './embeddings.js'

type Res = { ok: boolean; json?: () => Promise<unknown> }
const okFetch = (data: unknown) => async (): Promise<Res> => ({ ok: true, json: async () => data })

describe('embeddings', () => {
  it('computes cosine similarity with safe edges', () => {
    expect(cosineSimilarity([1, 0], [1, 0])).toBeCloseTo(1)
    expect(cosineSimilarity([1, 0], [0, 1])).toBeCloseTo(0)
    expect(cosineSimilarity([1, 0], [1, 0, 0])).toBe(0)
    expect(cosineSimilarity([], [])).toBe(0)
    expect(cosineSimilarity([0, 0], [1, 1])).toBe(0)
  })

  it('posts a bounded batch and returns vectors', async () => {
    const calls: Array<{ url: string; body?: string }> = []
    const fetchFn = async (url: string, init?: { body?: string }): Promise<Res> => {
      calls.push({ url, body: init?.body })
      return { ok: true, json: async () => ({ data: [{ embedding: [1, 0] }, { embedding: [0, 1] }] }) }
    }
    const vectors = await embedTexts('http://localhost:8080', 'nomic-embed', ['a', 'b'], fetchFn)
    expect(vectors).toEqual([[1, 0], [0, 1]])
    expect(calls[0].url).toBe('http://localhost:8080/v1/embeddings')
    expect(JSON.parse(calls[0].body ?? '{}')).toEqual({ model: 'nomic-embed', input: ['a', 'b'] })
    // A /v1 base is not doubled.
    await embedTexts('http://localhost:8080/v1', 'm', ['a'], async (url) => {
      expect(url).toBe('http://localhost:8080/v1/embeddings')
      return { ok: true, json: async () => ({ data: [{ embedding: [1] }] }) }
    })
  })

  it('returns null on failure, oversize batches and bad payloads', async () => {
    const failing = async (): Promise<Res> => { throw new Error('down') }
    expect(await embedTexts('http://x', 'm', ['a'], failing)).toBeNull()
    const bad = okFetch({ data: [] })
    expect(await embedTexts('http://x', 'm', ['a'], bad)).toBeNull()
    const wrongShape = okFetch({ data: [{ embedding: 'nope' }] })
    expect(await embedTexts('http://x', 'm', ['a'], wrongShape)).toBeNull()
    expect(await embedTexts('http://x', 'm', Array.from({ length: MAX_EMBED_BATCH + 1 }, () => 'x'), okFetch({ data: [] }))).toBeNull()
    expect(await embedTexts('http://x', 'm', [], okFetch({ data: [] }))).toEqual([])
  })

  it('re-ranks by similarity and keeps the env override chain', () => {
    const items = ['far', 'near', 'unknown']
    const ranked = rerankBySimilarity([1, 0], items, [[0, 1], [1, 0], null])
    expect(ranked).toEqual(['near', 'far', 'unknown'])
    expect(configuredEmbedModel({ FORGELITE_EMBED_MODEL: 'a', SMALLCODE_EMBED_MODEL: 'b' })).toBe('a')
    expect(configuredEmbedModel({ SMALLCODE_EMBED_MODEL: 'b' })).toBe('b')
    expect(configuredEmbedModel({})).toBeNull()
  })
})
