import { describe, it, expect } from 'vitest'
import { rankPairings, pairingReport, canServe, stripPairFlag, type ModelRunSummary } from './pair.js'

const row = (model: string, passed: number, total: number, tokens: number, durationMs = 1000, repairs = 0): ModelRunSummary =>
  ({ model, passed, total, tokens, durationMs, repairs })

describe('pairing', () => {
  it('ranks by pass rate, then tokens, then time, then repairs', () => {
    const ranked = rankPairings([
      row('weak', 1, 4, 100),
      row('fast', 3, 4, 900),
      row('cheap', 3, 4, 400),
      row('solid', 4, 4, 5000),
    ])
    expect(ranked.map((r) => r.model)).toEqual(['solid', 'cheap', 'fast', 'weak'])
    expect(ranked[0].rank).toBe(1)
    expect(ranked[3].rank).toBe(4)
  })

  it('breaks exact ties by repairs then name', () => {
    const ranked = rankPairings([row('b', 2, 4, 10, 100, 5), row('a', 2, 4, 10, 100, 1)])
    expect(ranked.map((r) => r.model)).toEqual(['a', 'b'])
  })

  it('handles empty runs and zero totals', () => {
    expect(rankPairings([])).toEqual([])
    expect(rankPairings([row('x', 0, 0, 0)])[0].rank).toBe(1)
  })

  it('recommends a serve command only for GGUF/HF-style ids', () => {
    expect(canServe('/models/qwen3-8b.gguf')).toBe(true)
    expect(canServe('unsloth/Qwen3-8B-GGUF:Q4_K_M')).toBe(true)
    expect(canServe('qwen3:8b')).toBe(false)
    const report = pairingReport([row('qwen3:8b', 3, 4, 100), row('unsloth/Qwen3-8B-GGUF:Q4_K_M', 4, 4, 80)])
    expect(report).toContain('best pairing: unsloth/Qwen3-8B-GGUF:Q4_K_M')
    expect(report).toContain('ForgeLite serve unsloth/Qwen3-8B-GGUF:Q4_K_M')
    expect(pairingReport([])).toMatch(/No models/)
  })

  it('strips the pair flag from argv', () => {
    expect(stripPairFlag(['--pair', 'qwen3:8b'])).toEqual({ pair: true, args: ['qwen3:8b'] })
    expect(stripPairFlag(['qwen3:8b'])).toEqual({ pair: false, args: ['qwen3:8b'] })
  })
})
