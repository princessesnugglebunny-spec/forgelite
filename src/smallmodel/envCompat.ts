/**
 * SmallCode compatibility reader — old env vars and config files still work.
 *
 * Users migrating from smallcode carry `SMALLCODE_MODEL`,
 * `SMALLCODE_BASE_URL`, a project `.env`, and `smallcode.toml`. The merger
 * promise (PLAN §6) is one release of read-only aliases: ForgeLite reads
 * the new `FORGELITE_*` names first, then the `SMALLCODE_*` legacy names,
 * plus the legacy config files. Nothing legacy is ever written.
 */
import { existsSync, readFileSync } from 'fs'
import { join } from 'path'

export interface LegacyModelConfig {
  model?: string
  baseUrl?: string
  highWater?: boolean
}

/** First set value among `keys` in `env`, else undefined. */
function firstEnv(env: Record<string, string | undefined>, keys: string[]): string | undefined {
  for (const k of keys) {
    const v = env[k]
    if (v !== undefined && v.trim() !== '') return v.trim()
  }
  return undefined
}

/** Model from FORGELITE_MODEL / SMALLCODE_MODEL, new name winning. */
export function compatModel(env: Record<string, string | undefined> = process.env): string | undefined {
  return firstEnv(env, ['FORGELITE_MODEL', 'SMALLCODE_MODEL'])
}

/** Base URL from FORGELITE_BASE_URL / SMALLCODE_BASE_URL, new name winning. */
export function compatBaseUrl(env: Record<string, string | undefined> = process.env): string | undefined {
  return firstEnv(env, ['FORGELITE_BASE_URL', 'SMALLCODE_BASE_URL'])
}

/** Parse `KEY=value` lines from a `.env` body (comments and blanks skipped). */
export function parseDotEnv(body: string): Record<string, string> {
  const out: Record<string, string> = {}
  for (const line of body.split('\n')) {
    const trimmed = line.trim()
    if (!trimmed || trimmed.startsWith('#')) continue
    const eq = trimmed.indexOf('=')
    if (eq === -1) continue
    const key = trimmed.slice(0, eq).trim()
    let value = trimmed.slice(eq + 1).trim()
    if (
      (value.startsWith('"') && value.endsWith('"')) ||
      (value.startsWith("'") && value.endsWith("'"))
    ) {
      value = value.slice(1, -1)
    }
    if (key) out[key] = value
  }
  return out
}

/**
 * Minimal TOML reader for the `[model]` section of `smallcode.toml` /
 * `forgelite.toml`: `name = "..."` and `baseUrl = "..."` string keys.
 * Deliberately subset-only — enough for the legacy file, no parser dep.
 */
export function parseModelToml(body: string): LegacyModelConfig {
  const out: LegacyModelConfig = {}
  let inModel = false
  for (const rawLine of body.split('\n')) {
    const line = rawLine.trim()
    if (line.startsWith('[')) {
      inModel = line.toLowerCase() === '[model]'
      continue
    }
    if (!inModel) continue
    const m = line.match(/^([A-Za-z_]+)\s*=\s*"([^"]*)"/)
    if (!m) continue
    if (m[1] === 'name' && m[2]) out.model = m[2]
    if (m[1] === 'baseUrl' && m[2]) out.baseUrl = m[2]
  }
  return out
}

/**
 * Read legacy model config for `cwd`: project `.env` first, then
 * `smallcode.toml`, then their `forgelite.toml` successors (successors win
 * on conflict because they are checked last). Env-process values are NOT
 * consulted here — config.ts layers those separately.
 */
export function readLegacyModelConfig(cwd: string): LegacyModelConfig {
  const out: LegacyModelConfig = {}
  const dotEnvPath = join(cwd, '.env')
  if (existsSync(dotEnvPath)) {
    try {
      const env = parseDotEnv(readFileSync(dotEnvPath, 'utf-8'))
      out.model ??= env.SMALLCODE_MODEL ?? env.FORGELITE_MODEL
      out.baseUrl ??= env.SMALLCODE_BASE_URL ?? env.FORGELITE_BASE_URL
    } catch { /* unreadable legacy file never blocks startup */ }
  }
  for (const name of ['smallcode.toml', 'forgelite.toml']) {
    const path = join(cwd, name)
    if (!existsSync(path)) continue
    try {
      const parsed = parseModelToml(readFileSync(path, 'utf-8'))
      if (parsed.model) out.model = parsed.model
      if (parsed.baseUrl) out.baseUrl = parsed.baseUrl
      out.highWater = true
    } catch { /* see above */ }
  }
  return out
}
