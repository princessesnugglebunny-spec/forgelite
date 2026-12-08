/**
 * BoneScript tools — one `.bone` file compiled to a full backend project.
 *
 * /`bone_check` executor cases. The
 * compiler itself ships as the optional `bonescript-compiler` dependency;
 * when it is not installed the tools say so plainly (with the install
 * command) instead of pretending to compile. Compilation runs the vendor
 * CLI (`compile`/`check`) against the confined `.bone` path.
 */
import { execFile } from 'child_process'
import { existsSync } from 'fs'
import { join } from 'path'
import { confinePath } from './paths.js'
import type { Tool, ToolResult } from './types.js'

const ALLOWED_TARGETS = new Set(['express', 'nakama', 'prisma', 'sqlite'])

/** Locate the vendor compiler CLI, or null when not installed. */
export function findBoneCompiler(): string | null {
  const candidates = [
    join(process.cwd(), 'node_modules', 'bonescript-compiler', 'dist', 'cli.js'),
  ]
  try {
    const selfDir = new URL('.', import.meta.url).pathname
    candidates.push(join(selfDir, '..', '..', 'node_modules', 'bonescript-compiler', 'dist', 'cli.js'))
  } catch { /* non-file module URL; cwd candidate above still applies */ }
  for (const c of candidates) if (existsSync(c)) return c
  return null
}

/** Run the compiler CLI; resolves {stdout, stderr, code}. */
function runCompiler(cli: string, args: string[]): Promise<{ out: string; code: number }> {
  return new Promise((resolve) => {
    execFile(process.execPath, [cli, ...args], { timeout: 120000, maxBuffer: 4 * 1024 * 1024 }, (err, stdout, stderr) => {
      const code = err && typeof (err as { code?: unknown }).code === 'number' ? (err as { code: number }).code : err ? 1 : 0
      resolve({ out: `${stdout ?? ''}${stderr ?? ''}`.slice(0, 4000), code })
    })
  })
}

function preflight(path: string | undefined): { abs: string } | { error: string } {
  if (!path) return { error: 'A .bone file path is required.' }
  if (!path.endsWith('.bone')) return { error: `Expected a .bone file, got: ${path}` }
  let abs: string
  try {
    abs = confinePath(path)
  } catch (err) {
    return { error: err instanceof Error ? err.message : String(err) }
  }
  if (!existsSync(abs)) return { error: `File not found: ${path}` }
  return { abs }
}

/** One-paragraph BoneScript reference for prompt injection on backend tasks. */
export function getBoneScriptGuide(): string {
  return (
    'BoneScript Quick Reference:\n' +
    '- Write ONE .bone file declaring routes/models/auth/events, then bone_check it, then bone_compile it — the compiler generates the whole backend (routes, auth, DB, migrations, SDK, Docker, CI).\n' +
    '- Use bone_compile/bone_check tools; do not hand-write routes for a new Node.js/TypeScript backend when a .bone declaration fits.\n' +
    '- Targets: express (default), nakama, prisma, sqlite.'
  )
}

/** True when a request looks like Node backend work (.bone or explicit mention). */
export function shouldUseBoneScript(message: string): boolean {
  if (/\.bone\b|bonescript/i.test(message)) return true
  return /\b(node|express|backend|api|rest endpoint|crud)\b/i.test(message) &&
    !/\b(python|django|fastapi|golang|rust|java|spring|rails)\b/i.test(message)
}

const NOT_INSTALLED =
  'BoneScript compiler not installed. Install it with: npm install bonescript-compiler (it is an optional dependency of forgelite).'

interface CompileInput {
  path: string
  target?: string
}

export const bone_compile: Tool<CompileInput> = {
  name: 'bone_compile',
  description:
    'Compile a .bone file into a full Node.js/TypeScript backend (routes, auth, DB, Docker, CI).',
  input_schema: {
    type: 'object',
    properties: {
      path: { type: 'string', description: 'Path to the .bone file' },
      target: { type: 'string', description: 'Target: express (default), nakama, prisma, sqlite', enum: ['express', 'nakama', 'prisma', 'sqlite'] },
    },
    required: ['path'],
  },
  handler: async ({ path, target }): Promise<ToolResult> => {
    const check = preflight(path)
    if ('error' in check) return { content: `bone_compile rejected: ${check.error}`, is_error: true }
    const t = target ?? 'express'
    if (!ALLOWED_TARGETS.has(t)) {
      return { content: `bone_compile: invalid target. Allowed: ${[...ALLOWED_TARGETS].join(', ')}`, is_error: true }
    }
    const cli = findBoneCompiler()
    if (!cli) return { content: NOT_INSTALLED, is_error: true }
    const { out, code } = await runCompiler(cli, ['compile', check.abs, '--target', t])
    return code === 0
      ? { content: `BoneScript compile succeeded (target ${t}).\n${out}` }
      : { content: `BoneScript compile failed:\n${out || '(no output)'}`, is_error: true }
  },
}

export const bone_check: Tool<{ path: string }> = {
  name: 'bone_check',
  description: 'Validate a .bone file (type/constraint errors) without generating code. Run before bone_compile.',
  input_schema: {
    type: 'object',
    properties: { path: { type: 'string', description: 'Path to the .bone file to validate' } },
    required: ['path'],
  },
  handler: async ({ path }): Promise<ToolResult> => {
    const check = preflight(path)
    if ('error' in check) return { content: `bone_check rejected: ${check.error}`, is_error: true }
    const cli = findBoneCompiler()
    if (!cli) return { content: NOT_INSTALLED, is_error: true }
    const { out, code } = await runCompiler(cli, ['check', check.abs])
    return code === 0
      ? { content: `BoneScript check passed.\n${out}` }
      : { content: `BoneScript validation errors:\n${out || '(no output)'}`, is_error: true }
  },
}
