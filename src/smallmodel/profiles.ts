/**
 * Model profiles — per-model context/tool-format/thinking characteristics.
 *
 * Ported from smallcode's `src/model/profiles.js`. Small local models differ
 * wildly in what they can survive: a 3B at 16k context needs tight tool
 * budgets and 2-stage routing; a 32B at 128k needs neither. The profile is
 * detected from the model name (size tags like `:8b`, `-27b`, `35b-a3b`)
 * and the negotiated context window, then drives the budget/routing/
 * thinking modules. Detection is deliberately conservative: unknown models
 * get a "general" profile with no behaviour changes.
 */

export type ToolFormat = 'native' | 'hermes' | 'json' | 'xml' | 'text'

export interface ModelProfile {
  /** Model id this profile was detected for. */
  model: string
  /** Parsed parameter size in billions, when the name carries one. */
  paramsB: number | null
  /** Active parameters for MoE models (`35b-a3b` → 3), when named. */
  activeParamsB: number | null
  /** True when this looks like a small local model that needs hardening. */
  smallModel: boolean
  /** Default context window assumed when the provider reports none. */
  contextHint: number
  /** Tool-call dialect the model most reliably emits. */
  toolFormat: ToolFormat
  /** Cap on hidden thinking tokens per call; 0 = thinking off, -1 = uncapped. */
  thinkingBudget: number
  /** Max chars one tool result may inline before truncation. */
  toolResultCapChars: number
  /** Whether 2-stage tool routing should narrow the advertised tools. */
  useTwoStageRouting: boolean
}

export interface KnownProfile {
  contextLength: number
  maxOutput: number
  toolFormat: ToolFormat
  supportsToolCalling: boolean
}

/**
 * Hard-coded family profiles ported from smallcode's `profiles.js` — the
 * models people actually serve locally, with the windows/formats that work.
 * Longest key wins on multiple matches (e.g. `gemma-4-e4b` over `gemma-4`).
 */
export const KNOWN_PROFILES: Record<string, KnownProfile> = {
  'gemma-4-e4b': { contextLength: 32768, maxOutput: 8192, toolFormat: 'native', supportsToolCalling: true },
  'gemma-4': { contextLength: 32768, maxOutput: 8192, toolFormat: 'native', supportsToolCalling: true },
  qwen3: { contextLength: 32768, maxOutput: 8192, toolFormat: 'hermes', supportsToolCalling: true },
  'qwen2.5-coder': { contextLength: 32768, maxOutput: 8192, toolFormat: 'hermes', supportsToolCalling: true },
  'deepseek-coder': { contextLength: 16384, maxOutput: 4096, toolFormat: 'json', supportsToolCalling: true },
  codellama: { contextLength: 16384, maxOutput: 4096, toolFormat: 'text', supportsToolCalling: false },
  'llama-3': { contextLength: 8192, maxOutput: 4096, toolFormat: 'native', supportsToolCalling: true },
  'mistral-nemo': { contextLength: 128000, maxOutput: 4096, toolFormat: 'native', supportsToolCalling: true },
  starcoder: { contextLength: 8192, maxOutput: 4096, toolFormat: 'text', supportsToolCalling: false },
}

/** Best known-family profile for `model`, or null. Longest key match wins. */
export function matchKnownProfile(model: string): KnownProfile | null {
  const m = model.toLowerCase()
  let best: KnownProfile | null = null
  let bestLen = -1
  for (const [key, profile] of Object.entries(KNOWN_PROFILES)) {
    if (m.includes(key) && key.length > bestLen) {
      best = profile
      bestLen = key.length
    }
  }
  return best
}

/** Parse a size tag (`8b`, `27B`, `35b-a3b`, `q4_k_m` is not a size) from a model id. */
export function parseModelSize(model: string): { paramsB: number | null; activeParamsB: number | null } {
  const m = model.toLowerCase()
  const moe = m.match(/(\d+(?:\.\d+)?)b-?a(\d+(?:\.\d+)?)b/)
  if (moe) return { paramsB: Number(moe[1]), activeParamsB: Number(moe[2]) }
  const sized = m.match(/(?:^|[^a-z0-9])(\d+(?:\.\d+)?)b(?:[^a-z0-9]|$)/)
  if (sized) return { paramsB: Number(sized[1]), activeParamsB: null }
  const colon = m.match(/:(\d+(?:\.\d+)?)b/)
  if (colon) return { paramsB: Number(colon[1]), activeParamsB: null }
  return { paramsB: null, activeParamsB: null }
}

/** Tool dialect by model family — the formats smallcode's profiles ship for. */
export function toolFormatForModel(model: string): ToolFormat {
  const m = model.toLowerCase()
  if (/hermes|nous/.test(m)) return 'hermes'
  if (/deepseek-r1|qwq/.test(m)) return 'json'
  if (/gemma/.test(m)) return 'xml'
  return 'native'
}

/**
 * Detect the profile for `model` at `numCtx` (the negotiated window, when
 * known). Small-model hardening kicks in below both thresholds: ≤35B
 * parameters (or ≤8B active for MoE) OR a window under 32k — either makes
 * prompt/token discipline worth its cost. Above both, ForgeLite behaves
 * exactly as it did before the merge.
 */
export function detectProfile(model: string, numCtx?: number): ModelProfile {
  const { paramsB, activeParamsB } = parseModelSize(model)
  const known = matchKnownProfile(model)
  const ctx = numCtx && numCtx > 0 ? numCtx : (known?.contextLength ?? 32768)
  const sizeSmall =
    (paramsB !== null && paramsB <= 35) || (activeParamsB !== null && activeParamsB <= 8)
  const smallModel = sizeSmall || ctx < 32768
  // Tool-result cap: ~14% of the window in chars, floored/capped so a 16k
  // window still leaves room for the reply and a huge window stays sane.
  const capByCtx = Math.floor(ctx * 0.14 * 4)
  return {
    model,
    paramsB,
    activeParamsB,
    smallModel,
    contextHint: ctx,
    toolFormat: known?.toolFormat ?? toolFormatForModel(model),
    // Reasoning models on small windows burn the reply budget thinking.
    thinkingBudget: smallModel ? 2000 : -1,
    toolResultCapChars: Math.max(2000, Math.min(16000, capByCtx)),
    useTwoStageRouting: smallModel,
  }
}
