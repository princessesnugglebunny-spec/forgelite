/**
 * Adaptive retry temperature — vary sampling when a repair attempt fails.
 *
 * Ported from smallcode's `src/model/adaptive_temp.js`. Re-emitting the
 * same broken edit at the same temperature reproduces the same break.
 * Repair attempts cycle: attempt 1 cools down (deterministic fix),
 * attempt 2 warms up (explore a different fix), attempt 3 returns to base.
 * Non-repair retries nudge up slightly. Clamped to [min, max], 3-decimal.
 */

export const TEMP_DELTA = 0.15
export const TEMP_MAX = 1.0
export const TEMP_MIN = 0.0

/** Delta from env (FORGELITE_TEMP_DELTA / legacy SMALLCODE_TEMP_DELTA). */
export function tempDelta(env: Record<string, string | undefined> = process.env): number {
  const raw = env.FORGELITE_TEMP_DELTA ?? env.SMALLCODE_TEMP_DELTA
  const n = raw !== undefined ? Number(raw) : NaN
  return Number.isFinite(n) && n >= 0 ? n : TEMP_DELTA
}

/** True unless adaptive temperature is disabled via env. */
export function adaptiveTempEnabled(env: Record<string, string | undefined> = process.env): boolean {
  return env.FORGELITE_TEMP_ADAPT !== 'false' && env.SMALLCODE_TEMP_ADAPT !== 'false'
}

/**
 * Adapt `baseTemp` for retry `attempt` (0 = first try, unchanged).
 * `isRepair` selects the cool/warm/base cycle; otherwise a small raise.
 */
export function adaptTemperature(
  baseTemp: number,
  attempt: number,
  opts: { isRepair?: boolean; env?: Record<string, string | undefined> } = {},
): number {
  if (!Number.isFinite(baseTemp) || attempt <= 0) return baseTemp
  const env = opts.env ?? process.env
  if (!adaptiveTempEnabled(env)) return baseTemp
  const delta = tempDelta(env)
  const maxRaw = Number(env.FORGELITE_TEMP_MAX ?? env.SMALLCODE_TEMP_MAX)
  const minRaw = Number(env.FORGELITE_TEMP_MIN ?? env.SMALLCODE_TEMP_MIN)
  const max = Number.isFinite(maxRaw) && env.FORGELITE_TEMP_MAX !== undefined ? maxRaw : TEMP_MAX
  const min = Number.isFinite(minRaw) && env.FORGELITE_TEMP_MIN !== undefined ? minRaw : TEMP_MIN

  let t: number
  if (opts.isRepair) {
    const phase = attempt % 3
    t = phase === 1 ? baseTemp - delta : phase === 2 ? baseTemp + delta : baseTemp
  } else {
    t = baseTemp + Math.min(attempt * 0.05, delta)
  }
  return Math.round(Math.min(max, Math.max(min, t)) * 1000) / 1000
}
