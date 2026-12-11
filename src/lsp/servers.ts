/**
 * LSP server manifest and discovery.
 *
 * Which language server handles a file is decided deterministically: the
 * file extension picks the candidate servers, and a root marker present in
 * the project directory confirms it. Nothing is installed or downloaded
 * here — a server is only used when its binary is already on PATH, so the
 * dependency budget stays untouched (LSP servers are user-installed
 * external processes, not npm dependencies).
 */
import { existsSync } from 'fs'
import { join } from 'path'
import { accessSync, constants } from 'fs'
import { delimiter } from 'path'

export interface LspServerSpec {
  /** Stable id used for client caching and messages. */
  id: string
  /** Human label. */
  label: string
  /** LSP languageId per file extension. */
  extensions: Record<string, string>
  /** Binary to spawn (must be on PATH). */
  command: string
  args: string[]
  /** Any one of these in the project root confirms the server applies. */
  rootMarkers: string[]
}

/** Allowlisted servers. Pinned commands only; no dynamic registry search. */
export const LSP_SERVERS: LspServerSpec[] = [
  {
    id: 'typescript',
    label: 'TypeScript language server',
    extensions: { '.ts': 'typescript', '.tsx': 'typescriptreact', '.js': 'javascript', '.jsx': 'javascriptreact', '.mjs': 'javascript', '.cjs': 'javascript' },
    command: 'typescript-language-server',
    args: ['--stdio'],
    rootMarkers: ['tsconfig.json', 'jsconfig.json', 'package.json'],
  },
  {
    id: 'pyright',
    label: 'Pyright language server',
    extensions: { '.py': 'python' },
    command: 'pyright-langserver',
    args: ['--stdio'],
    rootMarkers: ['pyproject.toml', 'setup.py', 'requirements.txt', 'setup.cfg'],
  },
  {
    id: 'gopls',
    label: 'gopls',
    extensions: { '.go': 'go' },
    command: 'gopls',
    args: [],
    rootMarkers: ['go.mod'],
  },
  {
    id: 'rust-analyzer',
    label: 'rust-analyzer',
    extensions: { '.rs': 'rust' },
    command: 'rust-analyzer',
    args: [],
    rootMarkers: ['Cargo.toml'],
  },
  {
    id: 'clangd',
    label: 'clangd',
    extensions: { '.c': 'c', '.h': 'c', '.cpp': 'cpp', '.hpp': 'cpp', '.cc': 'cpp' },
    command: 'clangd',
    args: [],
    rootMarkers: ['compile_commands.json', 'CMakeLists.txt'],
  },
]

/** True when `command` is an executable file somewhere on PATH. */
export function isOnPath(command: string, env: Record<string, string | undefined> = process.env): boolean {
  const path = env.PATH ?? ''
  for (const dir of path.split(delimiter)) {
    if (!dir) continue
    try {
      accessSync(join(dir, command), constants.X_OK)
      return true
    } catch {
      /* keep looking */
    }
  }
  return false
}

/**
 * The LSP languageId for `filePath`, or null when no allowlisted server
 * handles its extension.
 */
export function languageIdFor(filePath: string): { spec: LspServerSpec; languageId: string } | null {
  const lower = filePath.toLowerCase()
  for (const spec of LSP_SERVERS) {
    for (const [ext, languageId] of Object.entries(spec.extensions)) {
      if (lower.endsWith(ext)) return { spec, languageId }
    }
  }
  return null
}

/**
 * The server to use for `filePath` in `cwd`: extension match, a root marker
 * present, and the binary actually installed. Null otherwise (the tool then
 * says exactly which condition failed).
 */
export function discoverServer(
  cwd: string,
  filePath: string,
  env: Record<string, string | undefined> = process.env,
): { spec: LspServerSpec; languageId: string; root: string } | null {
  const lang = languageIdFor(filePath)
  if (!lang) return null
  if (!lang.spec.rootMarkers.some((m) => existsSync(join(cwd, m)))) return null
  if (!isOnPath(lang.spec.command, env)) return null
  return { spec: lang.spec, languageId: lang.languageId, root: cwd }
}

/** One-line diagnosis of why no server applies (for actionable tool errors). */
export function describeUnavailable(cwd: string, filePath: string, env: Record<string, string | undefined> = process.env): string {
  const lang = languageIdFor(filePath)
  if (!lang) return `no allowlisted language server handles ${filePath}`
  const markers = lang.spec.rootMarkers.filter((m) => existsSync(join(cwd, m)))
  if (markers.length === 0) {
    return `${lang.spec.label} needs one of these in the project root: ${lang.spec.rootMarkers.join(', ')}`
  }
  if (!isOnPath(lang.spec.command, env)) {
    return `${lang.spec.label} is not installed (${lang.spec.command} not on PATH)`
  }
  return `no language server available for ${filePath}`
}

/** LSP is opt-in: config `lsp.enabled` or FORGELITE_LSP=1. Off by default. */
export function lspEnabled(configEnabled?: boolean, env: Record<string, string | undefined> = process.env): boolean {
  return configEnabled === true || env.FORGELITE_LSP === '1' || env.FORGELITE_LSP === 'true'
}
