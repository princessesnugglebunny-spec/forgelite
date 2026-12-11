/**
 * Shared types for the keyboard hook and its extracted modules.
 */
import type { useInput } from 'ink'
import type { Effort, NamedProvider, Provider } from '../../config.js'
import type { SessionMeta } from '../../session/store.js'
import type { McpServerStatus } from '../../mcp/registry.js'
import type { useAgentRunner } from './useAgentRunner.js'

/** The key descriptor ink hands to useInput callbacks. */
export type Key = Parameters<Parameters<typeof useInput>[0]>[1]

export interface KeyboardOptions {
  exit: () => void
  state: string
  setState: (s: any) => void

  // model selection
  models: string[]
  cursor: number
  setCursor: (fn: (i: number) => number) => void
  cfg: { model?: string; provider?: Provider; effort?: Effort }
  setCfg: (fn: (c: any) => any) => void
  setActiveCtx: (n: number) => void
  /** Sets the active context window for a model, fetching it if not yet known. */
  ensureContext: (model: string) => void

  // provider picker
  providers: NamedProvider[]
  pickerQuery: string
  setPickerQuery: (s: string) => void

  // agent runner (streaming, permission, chat actions, refs)
  agent: ReturnType<typeof useAgentRunner>

  // input bar
  input: string
  setInput: (fn: (s: string) => string) => void
  /** Caret column into `input`. */
  caret: number
  setCaret: (fn: (i: number) => number) => void
  paletteCursor: number
  setPaletteCursor: (fn: (i: number) => number) => void
  filePickerCursor: number
  setFilePickerCursor: (fn: (i: number) => number) => void

  // sessions
  sessionId: string
  setSessionId: (id: string) => void
  /** Called when an existing session is resumed; it already has a title. */
  onResumeSession: (id: string) => void
  sessions: SessionMeta[]
  setSessions: (s: SessionMeta[]) => void
  setNotice: (s: string | null) => void
  /** Bumped on /clear and /new to remount the transcript after a hard clear. */
  setLogEpoch: (fn: (n: number) => number) => void

  // provider switching
  switchProvider: (p: Provider) => void

  /** Connected MCP servers, for `/mcp`. */
  mcpServers: McpServerStatus[]
  /** The active model's context window, for `/context`. Null when unreported. */
  activeCtx: number | null
}
