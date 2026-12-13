/**
 * Repair telemetry — which tool-call repairs actually fire, per model.
 *
 * Every repaired call in the loop emits `tool-repair` with the list of
 * fixes applied. Aggregating them per model turns guesswork into data:
 * a model that always sends `file_path` can get that alias pre-seeded, a
 * model whose JSON is always truncated gets a lower output cap hint. Stored
 * in `.forgelite/repair-stats.json`, bounded (models and kinds capped),
 * written once per run rather than per repair.
 */
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'fs'
import { join } from 'path'

export interface ModelRepairStats {
  /** Total repaired calls seen. */
  calls: number
  /** Repair description → count. */
  kinds: Record<string, number>
  last_seen: string
}

export type RepairStats = Record<string, ModelRepairStats>

const MAX_MODELS = 50
const MAX_KINDS = 40

/** Path of the stats file for `cwd`. */
export function repairStatsPath(cwd: string): string {
  return join(cwd, '.forgelite', 'repair-stats.json')
}

/** Load stats (empty object when absent or unreadable). */
export function loadRepairStats(cwd: string): RepairStats {
  const p = repairStatsPath(cwd)
  if (!existsSync(p)) return {}
  try {
    const raw = JSON.parse(readFileSync(p, 'utf-8')) as unknown
    return raw && typeof raw === 'object' && !Array.isArray(raw) ? (raw as RepairStats) : {}
  } catch {
    return {}
  }
}

/**
 * Normalise one repair string into a stable kind: `path → file_path`
 * becomes `key rename`, `parsed number` stays, `unwrapped call envelope`
 * stays. The leading `name: a → b` form is the only noisy one.
 */
export function repairKind(repair: string): string {
  if (/→/.test(repair)) return repair.includes('name:') ? 'tool name resolved' : 'argument key renamed'
  return repair.replace(/`[^`]*`/g, '<x>').trim()
}

/**
 * Merge one run's repair descriptions for `model` into the stats and save.
 * No-op when there were no repairs. Returns the updated stats.
 */
export function recordRepairStats(cwd: string, model: string, repairs: string[]): RepairStats {
  if (repairs.length === 0) return loadRepairStats(cwd)
  const stats = loadRepairStats(cwd)
  const entry = stats[model] ?? { calls: 0, kinds: {}, last_seen: '' }
  entry.calls += 1
  for (const repair of repairs) {
    const kind = repairKind(repair)
    entry.kinds[kind] = (entry.kinds[kind] ?? 0) + 1
  }
  // Bound the kind map: keep the most frequent kinds only.
  const kinds = Object.entries(entry.kinds).sort((a, b) => b[1] - a[1]).slice(0, MAX_KINDS)
  entry.kinds = Object.fromEntries(kinds)
  entry.last_seen = new Date().toISOString()
  stats[model] = entry
  // Bound the model map: keep the most recently seen models.
  const models = Object.entries(stats).sort((a, b) => b[1].last_seen.localeCompare(a[1].last_seen)).slice(0, MAX_MODELS)
  const bounded = Object.fromEntries(models)

  try {
    const dir = join(cwd, '.forgelite')
    mkdirSync(dir, { recursive: true })
    const p = repairStatsPath(cwd)
    const tmp = `${p}.${process.pid}.tmp`
    writeFileSync(tmp, JSON.stringify(bounded, null, 2), 'utf-8')
    renameSync(tmp, p)
  } catch { /* telemetry is an enhancement, never a blocker */ }
  return bounded
}

/**
 * Human report: per model, repaired calls and the top kinds. Empty string
 * when nothing has been recorded yet.
 */
export function formatRepairReport(stats: RepairStats): string {
  const models = Object.entries(stats).sort((a, b) => b[1].calls - a[1].calls)
  if (models.length === 0) return ''
  const lines: string[] = []
  for (const [model, s] of models) {
    const kinds = Object.entries(s.kinds).sort((a, b) => b[1] - a[1]).slice(0, 8)
      .map(([k, n]) => `${n}× ${k}`).join(', ')
    lines.push(`${model}  (${s.calls} repaired calls, last ${s.last_seen.slice(0, 10)})`)
    if (kinds) lines.push(`  ${kinds}`)
  }
  return lines.join('\n')
}
