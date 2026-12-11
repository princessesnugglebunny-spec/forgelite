/**
 * `lsp` tool — compiler-level code intelligence through a language server.
 *
 * One tool, an action enum, so the schema cost stays small: definition,
 * references, diagnostics, hover, symbols. Positional actions accept either
 * an explicit line/character (1-based, as a human counts) or a `symbol` the
 * tool locates in the file. Opt-in (`lsp.enabled` or FORGELITE_LSP=1) and
 * only usable when an allowlisted server is installed; every refusal names
 * the exact missing condition.
 */
import { readFileSync } from 'fs'
import { fileURLToPath } from 'url'
import { confinePath } from './paths.js'
import { loadConfig } from '../config.js'
import { discoverServer, describeUnavailable, lspEnabled, type LspServerSpec } from '../lsp/servers.js'
import { getLspClient, type LspClient, type LspDiagnostic, type LspLocation } from '../lsp/client.js'
import type { Tool, ToolResult } from './types.js'

type Action = 'definition' | 'references' | 'diagnostics' | 'hover' | 'symbols'

interface Input {
  action: Action
  path: string
  symbol?: string
  line?: number
  character?: number
}

const MAX_LOCATIONS = 20

/** 0-based position of `symbol`'s first whole-word occurrence in `text`. */
export function positionOfSymbol(text: string, symbol: string): { line: number; character: number } | null {
  const escaped = symbol.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  const re = new RegExp(`(?<![A-Za-z0-9_$])${escaped}(?![A-Za-z0-9_$])`)
  const match = re.exec(text)
  if (!match) return null
  const before = text.slice(0, match.index)
  const line = before.split('\n').length - 1
  const character = match.index - (before.lastIndexOf('\n') + 1)
  return { line, character }
}

/** Render locations as `path:line:col` lines, capped. */
export function formatLocations(locations: LspLocation[]): string {
  if (locations.length === 0) return 'No locations found.'
  const lines = locations.slice(0, MAX_LOCATIONS).map((loc) => {
    let file = loc.uri
    try {
      file = fileURLToPath(loc.uri)
    } catch { /* non-file uri: show it raw */ }
    return `${file}:${loc.range.start.line + 1}:${loc.range.start.character + 1}`
  })
  const more = locations.length > MAX_LOCATIONS ? `\n… +${locations.length - MAX_LOCATIONS} more` : ''
  return lines.join('\n') + more
}

/** One-line-per-diagnostic render with severity names and 1-based positions. */
export function formatDiagnostics(diagnostics: LspDiagnostic[]): string {
  if (diagnostics.length === 0) return 'No diagnostics.'
  const sev = ['', 'error', 'warning', 'info', 'hint']
  return diagnostics
    .slice(0, MAX_LOCATIONS)
    .map((d) => `${sev[d.severity ?? 1] ?? 'error'} ${d.range.start.line + 1}:${d.range.start.character + 1} ${d.message}${d.source ? ` (${d.source})` : ''}`)
    .join('\n')
}

/** Resolve a position from explicit 1-based line/character or a symbol name. */
function resolvePosition(
  text: string,
  input: Input,
): { line: number; character: number } | { error: string } {
  if (input.symbol) {
    const pos = positionOfSymbol(text, input.symbol)
    if (!pos) return { error: `symbol "${input.symbol}" not found in ${input.path}` }
    return pos
  }
  if (typeof input.line === 'number') {
    return { line: Math.max(0, Math.floor(input.line) - 1), character: Math.max(0, Math.floor(input.character ?? 1) - 1) }
  }
  return { error: 'give either a symbol name or a 1-based line (and optional character)' }
}

/** Format hover contents (string | MarkupContent | MarkedString[]). */
function formatHover(contents: unknown): string {
  if (typeof contents === 'string') return contents
  if (Array.isArray(contents)) return contents.map(formatHover).filter(Boolean).join('\n\n')
  if (contents && typeof contents === 'object') {
    const c = contents as { value?: unknown; kind?: unknown }
    if (typeof c.value === 'string') return c.value
  }
  return ''
}

interface SymbolInfo {
  name?: string
  kind?: number
  location?: { uri: string; range: LspLocation['range'] }
  children?: SymbolInfo[]
}

/** Flatten document symbols (works for both flat and hierarchical responses). */
function flattenSymbols(symbols: SymbolInfo[], out: string[] = []): string[] {
  for (const s of symbols.slice(0, MAX_LOCATIONS)) {
    const line = s.location ? `:${s.location.range.start.line + 1}` : ''
    out.push(`${s.name ?? '(unnamed)'}${line}`)
    if (s.children) flattenSymbols(s.children, out)
  }
  return out
}

/** Run one LSP action against `client` for an opened document. */
async function runAction(
  client: LspClient,
  uri: string,
  input: Input,
  position: { line: number; character: number },
): Promise<ToolResult> {
  const textDocument = { uri }
  switch (input.action) {
    case 'diagnostics': {
      const diagnostics = await client.waitForDiagnostics(uri)
      return { content: `${input.path}: ${formatDiagnostics(diagnostics)}` }
    }
    case 'definition': {
      const result = await client.request('textDocument/definition', { textDocument, position })
      return { content: formatLocations(asLocations(result)) }
    }
    case 'references': {
      const result = await client.request('textDocument/references', {
        textDocument,
        position,
        context: { includeDeclaration: true },
      })
      return { content: formatLocations(asLocations(result)) }
    }
    case 'hover': {
      const result = await client.request('textDocument/hover', { textDocument, position })
      const hover = result as { contents?: unknown } | null
      const body = formatHover(hover?.contents)
      return { content: body || 'No hover information.' }
    }
    case 'symbols': {
      const result = await client.request('textDocument/documentSymbol', { textDocument })
      const symbols = Array.isArray(result) ? (result as SymbolInfo[]) : []
      const lines = flattenSymbols(symbols)
      return { content: lines.length > 0 ? lines.join('\n') : 'No symbols reported.' }
    }
    default:
      return { content: `unknown action ${String(input.action)}`, is_error: true }
  }
}

/** Normalise Location | Location[] | LocationLink[] | null. */
function asLocations(result: unknown): LspLocation[] {
  if (!result) return []
  if (Array.isArray(result)) {
    return result.flatMap((r) => asLocations(r))
  }
  const r = result as Record<string, unknown>
  // LocationLink uses targetUri/targetRange instead of uri/range.
  if (typeof r.targetUri === 'string' && r.targetRange) {
    return [{ uri: r.targetUri, range: r.targetRange as LspLocation['range'] }]
  }
  if (typeof r.uri === 'string' && r.range) {
    return [{ uri: r.uri, range: r.range as LspLocation['range'] }]
  }
  return []
}

/** Resolve the server for this call or explain exactly why none applies. */
function serverFor(path: string): { spec: LspServerSpec; languageId: string; root: string } | ToolResult {
  const cwd = process.cwd()
  const found = discoverServer(cwd, path)
  if (!found) return { content: `lsp unavailable: ${describeUnavailable(cwd, path)}`, is_error: true }
  return found
}

export const lsp: Tool<Input> = {
  name: 'lsp',
  description:
    'Language-server intelligence: exact definition, references, diagnostics, hover and document symbols (compiler truth, far cheaper than reading whole files). Actions: definition|references|diagnostics|hover|symbols. Give path + symbol, or path + line/character (1-based).',
  input_schema: {
    type: 'object',
    properties: {
      action: { type: 'string', description: 'definition | references | diagnostics | hover | symbols', enum: ['definition', 'references', 'diagnostics', 'hover', 'symbols'] },
      path: { type: 'string', description: 'File path (relative to the project)' },
      symbol: { type: 'string', description: 'Symbol name to locate in the file (alternative to line/character)' },
      line: { type: 'number', description: '1-based line number' },
      character: { type: 'number', description: '1-based column (default 1)' },
    },
    required: ['action', 'path'],
  },
  handler: async (input): Promise<ToolResult> => {
    try {
      const cfg = loadConfig()
      if (!lspEnabled(cfg.lsp?.enabled)) {
        return {
          content:
            'lsp is disabled. Enable it with "lsp": { "enabled": true } in ~/.forgelite/config.json, or FORGELITE_LSP=1.',
          is_error: true,
        }
      }
      const abs = confinePath(input.path)
      const text = readFileSync(abs, 'utf-8')
      const found = serverFor(input.path)
      if ('content' in found) return found
      const position = resolvePosition(text, input)
      if ('error' in position) return { content: position.error, is_error: true }

      const client = await getLspClient(found.spec, found.root)
      const uri = input.action === 'diagnostics'
        ? client.syncDocument(abs, found.languageId)
        : client.openDocument(abs, found.languageId)
      return await runAction(client, uri, input, position)
    } catch (err) {
      return { content: err instanceof Error ? err.message : String(err), is_error: true }
    }
  },
}
