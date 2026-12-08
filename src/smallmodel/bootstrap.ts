/**
 * Bootstrap detection + test-runner discovery — project facts up front.
 *
 * Ported from smallcode's `src/session/bootstrap.js` and
 * `src/tools/test_runner.js`. The first thing a small model does with a
 * fresh repo is spend 3–5 tool calls figuring out what kind of project it
 * is. Detecting the runtime, package manager, framework, entry point and
 * test command from config files — and injecting one compact summary into
 * the system prompt — gives that information for free. Pure filesystem
 * reads, capped output, never throws: a detection failure returns ''.
 */
import { existsSync, readFileSync } from 'fs'
import { join } from 'path'

export interface BootstrapInfo {
  /** One-paragraph summary for the system prompt, or '' when nothing matched. */
  summary: string
  /** Detected test command, when one was found. */
  testCommand: string | null
  /** Detected build command, when one was found. */
  buildCommand: string | null
}

/** Read a small text file, returning '' on any failure. */
function readSmall(path: string, maxChars = 8192): string {
  try {
    return readFileSync(path, 'utf-8').slice(0, maxChars)
  } catch {
    return ''
  }
}

/** Package-manager scripts test/build commands from a package.json body. */
function npmCommands(pkgBody: string): { test: string | null; build: string | null } {
  try {
    const pkg = JSON.parse(pkgBody) as { scripts?: Record<string, string> }
    const s = pkg.scripts ?? {}
    return {
      test: s.test ? `npm test` : null,
      build: s.build ? `npm run build` : null,
    }
  } catch {
    return { test: null, build: null }
  }
}

/**
 * Scan `cwd` for project markers and return the bootstrap summary plus
 * detected test/build commands. Covers Node, Python, Rust, Go, Ruby, Java.
 */
export function detectBootstrap(cwd: string): BootstrapInfo {
  const facts: string[] = []
  let testCommand: string | null = null
  let buildCommand: string | null = null

  const pkgBody = readSmall(join(cwd, 'package.json'))
  if (pkgBody) {
    facts.push('Node.js project (package.json present)')
    const cmds = npmCommands(pkgBody)
    testCommand = cmds.test
    buildCommand = cmds.build
    if (/next/i.test(pkgBody)) facts.push('framework looks like Next.js')
    else if (/express/i.test(pkgBody)) facts.push('framework looks like Express')
    else if (/react/i.test(pkgBody)) facts.push('framework looks like React')
    if (existsSync(join(cwd, 'package-lock.json'))) facts.push('package manager: npm')
    else if (existsSync(join(cwd, 'yarn.lock'))) facts.push('package manager: yarn')
    else if (existsSync(join(cwd, 'pnpm-lock.yaml'))) facts.push('package manager: pnpm')
    if (existsSync(join(cwd, 'tsconfig.json'))) facts.push('TypeScript')
    if (existsSync(join(cwd, 'src', 'cli.tsx')) || existsSync(join(cwd, 'src', 'cli.ts'))) {
      facts.push('CLI entry point under src/')
    } else if (existsSync(join(cwd, 'src', 'index.ts')) || existsSync(join(cwd, 'src', 'index.js'))) {
      facts.push('entry point under src/')
    }
  }

  if (existsSync(join(cwd, 'pyproject.toml')) || existsSync(join(cwd, 'setup.py'))) {
    facts.push('Python project')
    testCommand ??= 'pytest'
  } else if (existsSync(join(cwd, 'pytest.ini'))) {
    facts.push('Python project (pytest)')
    testCommand ??= 'pytest'
  }
  if (existsSync(join(cwd, 'Cargo.toml'))) {
    facts.push('Rust project (Cargo)')
    testCommand ??= 'cargo test'
    buildCommand ??= 'cargo build'
  }
  if (existsSync(join(cwd, 'go.mod'))) {
    facts.push('Go project')
    testCommand ??= 'go test ./...'
    buildCommand ??= 'go build ./...'
  }
  if (existsSync(join(cwd, 'Gemfile'))) facts.push('Ruby project (Bundler)')
  const pom = readSmall(join(cwd, 'pom.xml'), 2048)
  if (pom) {
    facts.push('Java project (Maven)')
    testCommand ??= 'mvn test'
  }

  if (facts.length === 0) return { summary: '', testCommand, buildCommand }
  const lines = facts.map((f) => `- ${f}`)
  if (testCommand) lines.push(`- test command: ${testCommand}`)
  if (buildCommand) lines.push(`- build command: ${buildCommand}`)
  return {
    summary: `# Project (auto-detected)\n${lines.join('\n')}`,
    testCommand,
    buildCommand,
  }
}
