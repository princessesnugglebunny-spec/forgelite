/**
 * Adaptive model routing — escalate tiers when the primary keeps failing.
 *
 * Ported from smallcode's `src/model/adaptive_router.js`. Per-model
 * call/failure counters drive tier selection: failure rate >0.6 (after ≥3
 * calls) routes to the strong tier, >0.3 to medium, else primary. Tiers
 * come from config (`smallmodel.medium/strong`) or the
 * FORGELITE_MODEL_STRONG / SMALLCODE_MODEL_STRONG env pairs. The escalation
 * target must differ from the primary — routing to the same model is a
 * no-op that would loop forever.
 */

export interface ModelTier {
  model: string
  baseUrl?: string
}

export interface RouterConfig {
  primary: ModelTier
  medium?: ModelTier
  strong?: ModelTier
}

interface ModelStats {
  calls: number
  fails: number
}

/** Track per-model outcomes and select the tier for the next call. */
export class AdaptiveModelRouter {
  private readonly stats = new Map<string, ModelStats>()

  /** Record one call outcome for `modelName`. */
  recordCall(modelName: string, success: boolean): void {
    const s = this.stats.get(modelName) ?? { calls: 0, fails: 0 }
    s.calls++
    if (!success) s.fails++
    this.stats.set(modelName, s)
  }

  /** Failure rate 0..1 for `modelName` (0 with no calls). */
  getFailureRate(modelName: string): number {
    const s = this.stats.get(modelName)
    if (!s || s.calls === 0) return 0
    return s.fails / s.calls
  }

  /** Call count for `modelName`. */
  callCount(modelName: string): number {
    return this.stats.get(modelName)?.calls ?? 0
  }

  /**
   * Select the tier for the next call. Requires ≥3 calls on the primary
   * before escalating; a tier is only chosen when configured and distinct
   * from the primary model.
   */
  selectModel(config: RouterConfig): ModelTier & { tier?: 'medium' | 'strong' } {
    const { primary } = config
    if (this.callCount(primary.model) < 3) return { ...primary }
    const rate = this.getFailureRate(primary.model)
    if (rate > 0.6 && config.strong && config.strong.model !== primary.model) {
      return { ...config.strong, tier: 'strong' }
    }
    if (rate > 0.3 && config.medium && config.medium.model !== primary.model) {
      return { ...config.medium, tier: 'medium' }
    }
    return { ...primary }
  }

  /** Forget all counters. */
  reset(): void {
    this.stats.clear()
  }
}

/** Env/config tier lookup: FORGELITE_* names win, SMALLCODE_* legacy next. */
export function tierFromEnv(
  tier: 'medium' | 'strong',
  env: Record<string, string | undefined> = process.env,
): ModelTier | undefined {
  const suffix = tier.toUpperCase()
  const model = env[`FORGELITE_MODEL_${suffix}`] ?? env[`SMALLCODE_MODEL_${suffix}`]
  if (!model) return undefined
  const baseUrl = env[`FORGELITE_BASE_URL_${suffix}`] ?? env[`SMALLCODE_BASE_URL_${suffix}`]
  return { model, ...(baseUrl ? { baseUrl } : {}) }
}

let singleton: AdaptiveModelRouter | null = null

/** Process-wide router singleton (counters survive across turns). */
export function getAdaptiveRouter(): AdaptiveModelRouter {
  singleton ??= new AdaptiveModelRouter()
  return singleton
}
