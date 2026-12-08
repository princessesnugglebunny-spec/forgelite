/**
 * MarrowScript cognition loader — vendored compiled prompt runtime.
 *
 * the cognition layer is declared in MarrowScript (`.marrow`)
 * and compiled to a JS runtime: prompt caching, traces, tier routing,
 * token budgets, validation+repair. The merge vendors that runtime
 * unmodified under `packages/marrow-cognition/compiled-cognition/` (with
 * the `.marrow` sources beside it) and loads it lazily here — ForgeLite's
 * core loop never depends on it, so a missing/broken vendor dir degrades
 * to "cognition unavailable" instead of a startup failure. Regeneration
 * requires the MarrowScript compiler; until then the compiled JS is the
 * shipped artifact and `.marrow` files are its sources of record.
 */
import { createRequire } from 'module'
import { existsSync } from 'fs'
import { join } from 'path'
import { fileURLToPath } from 'url'

export interface CognitionRuntime {
  /** Prompt registry name → caller, when the vendor build exposes it. */
  PROMPTS?: Record<string, unknown>
  getPrompt?: (name: string) => unknown
  callPrompt?: (...args: unknown[]) => Promise<unknown>
  findSummarizer?: (...args: unknown[]) => unknown
  [key: string]: unknown
}

/** Candidate locations of the vendored cognition entry, dev and dist layouts. */
function candidatePaths(): string[] {
  const here = join(fileURLToPath(new URL('.', import.meta.url)))
  return [
    join(here, '..', '..', 'packages', 'marrow-cognition', 'compiled-cognition', 'cognition', 'index.js'),
    join(here, '..', '..', '..', 'packages', 'marrow-cognition', 'compiled-cognition', 'cognition', 'index.js'),
    join(process.cwd(), 'packages', 'marrow-cognition', 'compiled-cognition', 'cognition', 'index.js'),
  ]
}

let cached: CognitionRuntime | null | undefined

/** Load the vendored cognition runtime, or null when unavailable. */
export function loadCognitionRuntime(): CognitionRuntime | null {
  if (cached !== undefined) return cached
  const requireFn = createRequire(import.meta.url)
  for (const candidate of candidatePaths()) {
    if (!existsSync(candidate)) continue
    try {
      cached = requireFn(candidate) as CognitionRuntime
      return cached
    } catch {
      cached = null
      return null
    }
  }
  cached = null
  return null
}

/** Names of the vendored cognition prompts, [] when unavailable. */
export function listCognitionPrompts(): string[] {
  const rt = loadCognitionRuntime()
  if (!rt?.PROMPTS || typeof rt.PROMPTS !== 'object') return []
  return Object.keys(rt.PROMPTS)
}

/** True when the vendored cognition runtime loaded successfully. */
export function cognitionAvailable(): boolean {
  return loadCognitionRuntime() !== null
}

/** Test hook: forget the cached load result. */
export function resetCognitionCache(): void {
  cached = undefined
}
