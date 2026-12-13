/**
 * Pairing recommender for `ForgeLite doctor --pair`.
 *
 * Takes the per-model results of one eval run and ranks model pairings by
 * what actually matters on local hardware: pass rate first, then fewer
 * output tokens (cheaper/faster), then wall-clock, then fewer repairs (a
 * model that needs forty fixes is fragile even at the same pass rate).
 * Pure and total so the ranking is unit-testable without a model.
 */

export interface ModelRunSummary {
  model: string
  passed: number
  total: number
  /** Summed output tokens across scenarios. */
  tokens: number
  /** Summed wall-clock milliseconds. */
  durationMs: number
  /** Summed tool-call repairs. */
  repairs: number
}

export interface RankedPairing extends ModelRunSummary {
  /** 1-based rank after sorting. */
  rank: number
}

/**
 * Rank summaries best-first: pass rate desc, tokens asc, duration asc,
 * repairs asc, model name for a stable tiebreak.
 */
export function rankPairings(rows: ModelRunSummary[]): RankedPairing[] {
  return [...rows]
    .sort((a, b) => {
      const rateA = a.total === 0 ? 0 : a.passed / a.total
      const rateB = b.total === 0 ? 0 : b.passed / b.total
      if (rateB !== rateA) return rateB - rateA
      if (a.tokens !== b.tokens) return a.tokens - b.tokens
      if (a.durationMs !== b.durationMs) return a.durationMs - b.durationMs
      if (a.repairs !== b.repairs) return a.repairs - b.repairs
      return a.model.localeCompare(b.model)
    })
    .map((r, i) => ({ ...r, rank: i + 1 }))
}

/** True when a model id can be handed to `ForgeLite serve` (GGUF/HF id). */
export function canServe(model: string): boolean {
  return /\.gguf$/i.test(model) || (/^[\w.-]+\/[\w.-]+/.test(model) && !model.startsWith('http'))
}

/**
 * Render the pairing report: one line per model plus the recommended command.
 * Returns the text (caller prints it).
 */
export function pairingReport(rows: ModelRunSummary[]): string {
  if (rows.length === 0) return 'No models were evaluated.'
  const ranked = rankPairings(rows)
  const lines = ranked.map(
    (r) =>
      `  ${String(r.rank).padStart(2)}. ${r.model.padEnd(30)} ${r.passed}/${r.total}` +
      `  ${String(r.tokens).padStart(8)} tok  ${String(r.durationMs).padStart(7)}ms  ${r.repairs} repairs`,
  )
  const best = ranked[0]
  const command = canServe(best.model)
    ? `ForgeLite serve ${best.model}`
    : `ForgeLite --model ${best.model}`
  return (
    '\nPairing recommendation\n\n' +
    lines.join('\n') +
    `\n\n  → best pairing: ${best.model} (${best.passed}/${best.total})\n` +
    `    run: ${command}\n`
  )
}

/** Strip a `pair` flag from argv so it is not mistaken for a model name. */
export function stripPairFlag(args: string[]): { args: string[]; pair: boolean } {
  const pair = args.some((a) => a.replace(/^-+/, '') === 'pair')
  return { pair, args: args.filter((a) => a.replace(/^-+/, '') !== 'pair') }
}
