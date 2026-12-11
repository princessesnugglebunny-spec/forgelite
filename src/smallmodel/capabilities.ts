/**
 * Capability index — what this project can do, matched deterministically.
 *
 * `capabilities.json` indexes skills, scripts, LSPs and MCP servers by their
 * triggers (file extensions, repo markers, keywords, lexicon terms) and
 * risk. Matching is two-stage: exact trigger signals first (zero model
 * cost); only when nothing matches does a lightweight token-overlap
 * ranking over descriptions run. Matched capabilities are bundled into the
 * first-turn context so a small model knows what is available without
 * exploring for it.
 */
import { existsSync, readFileSync } from 'fs'
import { join } from 'path'
import { CapabilitiesFileSchema, type Capability } from './schemas.js'

/** Candidate index locations for `cwd`, checked in order. */
function capabilityPaths(cwd: string): string[] {
  return [join(cwd, 'capabilities.json'), join(cwd, '.forgelite', 'capabilities.json')]
}

/**
 * Load and validate the capability index for `cwd`. Returns [] when absent,
 * throws on a malformed file (fail fast, like the lexicon).
 */
export function loadCapabilities(cwd: string): Capability[] {
  for (const path of capabilityPaths(cwd)) {
    if (!existsSync(path)) continue
    const raw = JSON.parse(readFileSync(path, 'utf-8')) as unknown
    const parsed = CapabilitiesFileSchema.safeParse(raw)
    if (!parsed.success) {
      throw new Error(`invalid capabilities ${path}: ${parsed.error.issues[0]?.message ?? 'schema mismatch'}`)
    }
    return parsed.data.capabilities
  }
  return []
}

interface MatchContext {
  request: string
  /** File paths mentioned in the request or otherwise in play. */
  paths: string[]
  /** Repo marker filenames present at the project root. */
  markers: string[]
  /** Lowercased request words for keyword checks. */
  words: Set<string>
}

/** Extensions mentioned anywhere in the request/paths (`auth.ts` → `.ts`). */
function mentionedExtensions(ctx: MatchContext): Set<string> {
  const exts = new Set<string>()
  for (const p of [ctx.request, ...ctx.paths]) {
    for (const m of p.matchAll(/\.([A-Za-z0-9]+)\b/g)) exts.add(`.${m[1].toLowerCase()}`)
  }
  return exts
}

/** Exact trigger score for one capability; 0 means no deterministic match. */
function triggerScore(cap: Capability, ctx: MatchContext, exts: Set<string>): number {
  const t = cap.triggers
  if (!t) return 0
  let score = 0
  for (const ext of t.extensions ?? []) if (exts.has(ext.toLowerCase())) score += 2
  for (const marker of t.repo_markers ?? []) if (ctx.markers.includes(marker)) score += 2
  for (const kw of t.keywords ?? []) if (ctx.words.has(kw.toLowerCase())) score += 1
  for (const term of t.lexicon_terms ?? []) if (ctx.words.has(term.toLowerCase())) score += 1
  return score
}

/** Token-overlap fallback score over name + description. */
function textScore(cap: Capability, ctx: MatchContext): number {
  const text = `${cap.name} ${cap.description ?? ''}`.toLowerCase()
  let score = 0
  for (const w of ctx.words) if (w.length >= 3 && text.includes(w)) score++
  return score
}

/**
 * Match capabilities against a request. `always` entries are included
 * regardless; the rest rank by deterministic trigger score, falling back
 * to token overlap only when no triggers matched anything. Bounded to
 * `limit` entries. Deterministic for identical inputs.
 */
export function matchCapabilities(
  caps: Capability[],
  opts: { request: string; paths?: string[]; markers?: string[]; limit?: number },
): Capability[] {
  if (caps.length === 0) return []
  const limit = opts.limit ?? 5
  const ctx: MatchContext = {
    request: opts.request,
    paths: opts.paths ?? [],
    markers: opts.markers ?? [],
    words: new Set(opts.request.toLowerCase().match(/[a-z0-9_]+/g) ?? []),
  }
  const exts = mentionedExtensions(ctx)
  const always = caps.filter((c) => c.load === 'always')
  const rest = caps.filter((c) => c.load !== 'always')

  const scored = rest
    .map((cap) => ({ cap, score: triggerScore(cap, ctx, exts) }))
    .filter((s) => s.score > 0)
  if (scored.length === 0) {
    const fallback = rest.map((cap) => ({ cap, score: textScore(cap, ctx) })).filter((s) => s.score > 0)
    fallback.sort((a, b) => b.score - a.score || a.cap.name.localeCompare(b.cap.name))
    return [...always, ...fallback.slice(0, Math.max(0, limit - always.length)).map((s) => s.cap)]
  }
  scored.sort((a, b) => b.score - a.score || a.cap.name.localeCompare(b.cap.name))
  return [...always, ...scored.slice(0, Math.max(0, limit - always.length)).map((s) => s.cap)]
}

/** Render matched capabilities as a compact prompt section. */
export function formatCapabilitiesBlock(matched: Capability[]): string {
  if (matched.length === 0) return ''
  const lines = matched.map((c) => {
    const risk = c.risk ? `, ${c.risk}` : ''
    const where = c.path ? ` → ${c.path}` : ''
    return `- ${c.name} (${c.kind}${risk})${c.description ? `: ${c.description}` : ''}${where}`
  })
  return `# Capabilities available here\n${lines.join('\n')}`
}
