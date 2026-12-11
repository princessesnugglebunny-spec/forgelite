/**
 * Web protocol: the message/event shapes the browser UI speaks, plus the
 * pure transforms between agent history and web messages.
 *
 * Split out of session.ts (SRP: protocol vs. the WebAgent runtime). Every
 * name is re-exported from session.ts so existing imports keep working.
 */
import type { ForgeLiteMessage } from '../agent/types.js'
import type { FileDiff } from '../diff.js'
import type { TurnSummary } from '../ui/types.js'
import type { PermissionMode } from '../permissions/policy.js'
import type { Effort } from '../config.js'
import type { SessionMeta } from '../session/store.js'
import { describeTool } from '../ui/toolLabel.js'
import { toDisplayMessages } from '../session/store.js'

export const FLUSH_MS = 60
/**
 * Tool output shown in the browser is capped. The model saw all of it; a person
 * skimming a transcript does not need a 2 MB `npm ls` pushed down a socket on
 * every repaint.
 */
export const MAX_RESULT_CHARS = 20_000

export interface WebTool {
  id: string
  name: string
  input: Record<string, unknown>
  /** "Running the tests" — the sentence the transcript leads with. */
  label: string
  /** `Bash(npm test)` — the exact call, shown when the row is opened. */
  technical: string
  result?: { content: string; is_error?: boolean; diff?: FileDiff }
}

export interface WebMessage {
  id: number
  /** `notice` is ForgeLite talking, not the model: a mode change, a report, a hook warning. */
  role: 'user' | 'assistant' | 'notice'
  content: string
  thinking?: string
  tools?: WebTool[]
  /** Images attached to a user message — the count, not the bytes. */
  images?: number
  /** On a user message: the history index it starts at — what `rewind` takes to drop back to before it. */
  turn?: number
  /** Still streaming. */
  live?: boolean
  tokens?: { prompt: number; eval: number }
  duration?: number
  /** On a turn's last message: what it changed, and whether its tests passed. */
  summary?: TurnSummary
}

export interface PendingPermission {
  id: number
  toolName: string
  input: unknown
  label: string
  /**
   * The globs an "always" answer would persist, one per part of the command not
   * already allowed, so the option can name them, as the terminal prompt does.
   */
  rules: string[]
  plan?: string
}

export interface WebState {
  cwd: string
  sessionId: string
  title: string
  busy: boolean
  status?: string
  mode: PermissionMode
  model?: string
  provider: string
  effort: Effort
  ctx: number | null
  usedTokens: number
  totals: { input: number; output: number; turns: number; ms: number }
  queued: string[]
  pending: PendingPermission | null
  error: string | null
}

export type WebEvent =
  | { type: 'state'; state: WebState }
  | { type: 'message'; message: WebMessage }
  | { type: 'messages'; messages: WebMessage[] }
  | { type: 'sessions'; sessions: SessionMeta[] }
  | { type: 'toast'; text: string }

export interface Hello {
  state: WebState
  messages: WebMessage[]
  sessions: SessionMeta[]
  commands: Array<{ name: string; description: string }>
  modes: Array<{ mode: PermissionMode; label: string; hint: string }>
}

export type Answer = 'yes' | 'no' | 'always'

export function clip(s: string): string {
  return s.length > MAX_RESULT_CHARS
    ? `${s.slice(0, MAX_RESULT_CHARS)}\n… ${s.length - MAX_RESULT_CHARS} more characters not shown`
    : s
}

export function webTool(id: string, name: string, input: Record<string, unknown>): WebTool {
  const d = describeTool(name, input)
  return { id, name, input, label: d.text, technical: d.technical }
}

/** Resumed history → web messages. Thinking and timings are not stored, so they are absent. */
export function historyToWeb(history: ForgeLiteMessage[], nextId: () => number): WebMessage[] {
  // toDisplayMessages keeps exactly the user entries that carry text, in order,
  // so their history indices line up with its user messages one for one.
  const turns = history.flatMap((m, i) => (m.role === 'user' && userText(m).trim() ? [i] : []))
  let u = 0
  return toDisplayMessages(history).map((m) => {
    if (m.role === 'user') return { id: nextId(), role: m.role, content: m.content, ...(turns[u] !== undefined ? { turn: turns[u++] } : {}) }
    const results = new Map((m.tool_results ?? []).map((r) => [r.tool_use_id, r]))
    const tools = m.tool_uses?.map((u) => {
      const t = webTool(u.id, u.name, u.input)
      const r = results.get(u.id)
      if (r) t.result = { content: clip(r.content), is_error: r.is_error, diff: r.diff }
      return t
    })
    return { id: nextId(), role: m.role, content: m.content, ...(tools?.length ? { tools } : {}) }
  })
}

export function userText(m: ForgeLiteMessage): string {
  if (typeof m.content === 'string') return m.content
  return m.content.map((b) => (b.type === 'text' ? b.text : '')).join('')
}

