#!/usr/bin/env node
import { render } from 'ink'
import { createElement } from 'react'
import { App, type AppProps } from './ui/App.js'
import { DISABLE as MOUSE_OFF } from './ui/mouse.js'
import { captureFrames } from './ui/selection.js'
import { cleanupSpill } from './tools/spill.js'
import { setProvider, listProviders, providerEntries, apiKeyFor, configError, type Provider } from './config.js'
import { parseHeadlessArgs, readStdin, runHeadless } from './headless.js'
import { settingsProblems, loadSettings } from './settings.js'

// Drop yesterday's spilled tool output before starting. Best-effort.
cleanupSpill()

const args = process.argv.slice(2)

const HELP = `ForgeLite — local AI coding agent

Usage
  ForgeLite                          start the interactive session
  ForgeLite -p "<prompt>"            run one turn and print the answer
  cat file | ForgeLite -p "<task>"   the piped text is prepended to the prompt

Session
  -c, --continue                resume the most recent session
      --resume <id>             resume a specific session

Headless (-p)
      --output-format <fmt>     text (default) | json | stream-json
      --permission-mode <mode>  default | plan | acceptEdits | bypass
      --dangerously-skip-permissions
      --allowed-tools a,b,c     restrict the agent to these tools
      --max-turns <n>           stop after n tool-use turns
      --model <name>            override the configured model

Everywhere
      --provider <name>         use a configured backend for this run
  -v, --version                 print the version
      --help                    this text

Subcommands
  ForgeLite fix [direction]          run the tests, fix what fails, repeat until green
      --check "<cmd>"           the check to make pass (default: inferred, e.g. npm test)
      --max-rounds <n>          fix attempts before giving up (default 5)
      --max-turns <n>           tool-use turns per attempt (default 20)
      --max-stalls <n>          attempts in a row without progress before stopping (default 3)
      --check-timeout <sec>     kill the check after this long (default 600)
      --output-format <fmt>     text (default) | json
      --permission-mode <mode>  acceptEdits (default) | bypass | default
  ForgeLite lexicon suggest         propose lexicon entries from recorded failures (never writes)
  ForgeLite capability add <name>   index a skill/script/lsp/mcp in capabilities.json
      --kind <k>                skill | script | lsp | mcp
      --path <p>                file or directory the capability lives in
      --keywords a,b            trigger keywords
      --description "<text>"    one-line description
  ForgeLite council                multi-role review of the diff (critic, red-team, qa-tester)
      --staged                  review staged changes instead of the working tree
      --roles a,b               roles to run (default: critic,red-team,qa-tester)
      --model <name>            override the configured model
  ForgeLite review                 one-pass review + proposed commit message
      --commit                  commit the staged changes with the generated message
  ForgeLite ask "<question>"      answer from this codebase, with file:line citations
  ForgeLite watch                 re-run the check on every change; fix failures automatically
      --check "<cmd>"           the check (default: detected test command)
      --max-fixes <n>           fix attempts per session (default 3)
      --no-fix                  only report, never fix
  ForgeLite spec "<request>"       compile the request into SPEC.md (scope, lexicon, verification)
      --out <path>              where to write it (default SPEC.md)
      --force                   overwrite an existing file
  ForgeLite repairs                  show which tool-call repairs fire per model
  ForgeLite hook [install|uninstall|status]  git pre-commit gate (typecheck + size by default)
  ForgeLite serve [model]            start llama-server tuned for this machine, then the agent
      --port <n>                server port (default 8080)
      --ctx <n>                 context window (default: sized from RAM)
      --n-cpu-moe <n>           keep n MoE expert layers on CPU (small-VRAM trick)
      --no-run                  just serve; don't launch the agent
  ForgeLite web                      open ForgeLite in your browser (also: ForgeLite --web)
      --port <n>                port to listen on (default 4747, next free one if taken)
      --no-open                 print the link instead of opening a browser
  ForgeLite doctor                   grade your installed models on real tasks
  ForgeLite provider [list|add|remove]
  ForgeLite update                   install the latest release
`

/**
 * `--provider` is read before anything dispatches, because every path below —
 * headless, the TUI, `doctor` — needs the backend already selected. `-P` is the
 * short form; `-p` belongs to --print, which is what a script reaches for far
 * more often than a one-off backend switch.
 */
for (let i = 0; i < args.length; i++) {
  if ((args[i] === '--provider' || args[i] === '-P') && i + 1 < args.length) {
    const p = args[i + 1] as Provider
    if (listProviders().includes(p)) setProvider(p)
  }
}

/** The first bare word that isn't the value of a flag — the subcommand, if any. */
function firstCommand(argv: string[]): string | undefined {
  const takesValue = new Set(['--provider', '-P', '--port', '--model', '--resume', '--output-format', '--permission-mode', '--max-turns', '--allowed-tools', '--allowedTools'])
  for (let i = 0; i < argv.length; i++) {
    if (takesValue.has(argv[i])) { i++; continue }
    if (argv[i].startsWith('-')) continue
    return argv[i]
  }
  return undefined
}

if (args.includes('--help') || args.includes('-h')) {
  process.stdout.write(HELP)
  process.exit(0)
}

const cmd = firstCommand(args)

if (cmd === 'version' || args.includes('--version') || args.includes('-v')) {
  const { createRequire } = await import('module')
  const pkg = createRequire(import.meta.url)('../package.json') as { version: string }
  console.log(pkg.version)
  process.exit(0)
} else if (cmd === 'update' || args.includes('--update') || args.includes('-u')) {
  const { spawnSync } = await import('child_process')
  console.log('Updating forgelite…')
  const r = spawnSync('npm', ['i', '-g', 'forgelite@latest'], { stdio: 'inherit', shell: process.platform === 'win32' })
  process.exit(r.status ?? 1)
} else if (cmd === 'provider' || cmd === 'providers') {
  // Manage backends without launching the TUI, so a provider can be added from
  // a setup script or a Dockerfile.
  const { addByName, removeByName, describePresets } = await import('./llm/manage.js')
  const rest = args.slice(args.indexOf(cmd) + 1)
  const [verb, ...verbArgs] = rest
  if (verb === 'add') {
    const res = addByName(verbArgs)
    console[res.ok ? 'log' : 'error'](res.message)
    process.exit(res.ok ? 0 : 1)
  } else if (verb === 'remove' || verb === 'rm') {
    const res = removeByName(verbArgs[0])
    console[res.ok ? 'log' : 'error'](res.message)
    process.exit(res.ok ? 0 : 1)
  } else if (verb === 'list' || verb === undefined) {
    if (verbArgs.includes('--all')) {
      console.log('Providers you can add by name:\n' + describePresets())
    } else {
      const active = listProviders()
      const width = Math.max(...active.map((n) => n.length))
      for (const p of providerEntries()) {
        // A local server's key is optional, so an unset env var there is not a
        // problem worth flagging — only remote providers actually need one.
        const key = apiKeyFor(p.entry)
          ? 'key ✓'
          : p.kind === 'api' && p.entry.apiKeyEnv
            ? `needs $${p.entry.apiKeyEnv}`
            : '—'
        console.log(`  ${p.name.padEnd(width)}  ${p.kind.padEnd(5)}  ${p.entry.baseUrl}  ${key}`)
      }
      console.log('\nAdd one with: ForgeLite provider add <name> [apiKey]   (ForgeLite provider list --all to see names)')
    }
    process.exit(0)
  } else {
    console.error('usage: ForgeLite provider [list [--all] | add <name> [baseUrl] [apiKey] | remove <name>]')
    process.exit(1)
  }
} else if (cmd === 'fix') {
  const { parseFixArgs, runFix } = await import('./fix/run.js')
  const parsed = parseFixArgs(args.slice(args.indexOf(cmd) + 1))
  if (!parsed.options) {
    console.error(`ForgeLite: ${parsed.error}`)
    process.exit(2)
  }
  process.exit(await runFix(parsed.options))
} else if (cmd === 'lexicon' || cmd === 'capability') {
  // Grow/Learn promotion: human-run commands that propose lexicon entries
  // from the evidence log or index one verified capability. Never agent-run.
  const rest = args.slice(args.indexOf(cmd) + 1)
  const { suggestLexiconEntries, formatSuggestions, addCapability } = await import('./commands/promotion.js')
  if (cmd === 'lexicon') {
    const [verb] = rest
    if (verb !== 'suggest') {
      console.error('usage: ForgeLite lexicon suggest   (proposes entries from .forgelite/evidence.jsonl; never writes)')
      process.exit(1)
    }
    console.log(formatSuggestions(suggestLexiconEntries(process.cwd())))
    process.exit(0)
  }
  const [verb, name] = rest
  if (verb !== 'add' || !name) {
    console.error('usage: ForgeLite capability add <name> [--kind skill|script|lsp|mcp] [--path P] [--keywords a,b] [--description D]')
    process.exit(1)
  }
  const flag = (name: string): string | undefined => {
    const i = rest.indexOf(name)
    return i !== -1 ? rest[i + 1] : undefined
  }
  const kindRaw = flag('--kind') ?? 'skill'
  const kind = ['skill', 'script', 'lsp', 'mcp'].includes(kindRaw)
    ? (kindRaw as 'skill' | 'script' | 'lsp' | 'mcp')
    : undefined
  if (!kind) {
    console.error(`ForgeLite: unknown --kind "${kindRaw}" (skill|script|lsp|mcp)`)
    process.exit(1)
  }
  const keywords = (flag('--keywords') ?? '').split(',').map((s) => s.trim()).filter(Boolean)
  try {
    const count = addCapability(process.cwd(), {
      name,
      kind,
      ...(flag('--path') ? { path: flag('--path') } : {}),
      ...(flag('--description') ? { description: flag('--description') } : {}),
      ...(keywords.length ? { triggers: { keywords } } : {}),
    })
    console.log(`Added capability "${name}" (${count} total in capabilities.json).`)
    process.exit(0)
  } catch (err) {
    console.error(`ForgeLite: ${err instanceof Error ? err.message : String(err)}`)
    process.exit(1)
  }
} else if (cmd === 'council' || cmd === 'review') {
  // Multi-role diff review (council) / single-pass review with commit message.
  const rest = args.slice(args.indexOf(cmd) + 1)
  const flag = (name: string): string | undefined => {
    const i = rest.indexOf(name)
    return i !== -1 ? rest[i + 1] : undefined
  }
  const model = flag('--model')
  const staged = rest.includes('--staged')
  if (cmd === 'council') {
    const { runCouncil } = await import('./council/run.js')
    const rolesIdx = rest.indexOf('--roles')
    const roles = rolesIdx !== -1 ? (rest[rolesIdx + 1] ?? '').split(',').map((s) => s.trim()).filter(Boolean) : undefined
    process.exit(await runCouncil({ cwd: process.cwd(), ...(model ? { model } : {}), staged, ...(roles ? { roles } : {}) }))
  } else {
    const { runReview } = await import('./council/run.js')
    process.exit(await runReview({ cwd: process.cwd(), ...(model ? { model } : {}), staged, commit: rest.includes('--commit') }))
  }
} else if (cmd === 'ask') {
  // One-call codebase Q&A from local retrieval, with citations.
  const { runAsk } = await import('./ask/run.js')
  const rest = args.slice(args.indexOf(cmd) + 1)
  const modelIdx = rest.indexOf('--model')
  const model = modelIdx !== -1 ? rest[modelIdx + 1] : undefined
  const question = rest.filter((a, i) => !a.startsWith('-') && (modelIdx === -1 || i !== modelIdx + 1)).join(' ')
  if (!question.trim()) {
    console.error('ForgeLite: ask needs a question. Example: ForgeLite ask "where are permissions checked?"')
    process.exit(2)
  }
  process.exit(await runAsk({ question, cwd: process.cwd(), ...(model ? { model } : {}) }))
} else if (cmd === 'watch') {
  // Foreground watch: check on change, optionally hand failures to the fix loop.
  const { runWatch } = await import('./watch/run.js')
  const rest = args.slice(args.indexOf(cmd) + 1)
  const flag = (name: string): string | undefined => {
    const i = rest.indexOf(name)
    return i !== -1 ? rest[i + 1] : undefined
  }
  const { detectBootstrap } = await import('./smallmodel/bootstrap.js')
  const check = flag('--check') ?? detectBootstrap(process.cwd()).testCommand
  if (!check) {
    console.error('ForgeLite: watch needs a check. Pass --check "<cmd>" (no test command was detected).')
    process.exit(2)
  }
  const maxFixesRaw = flag('--max-fixes')
  process.exit(await runWatch({
    cwd: process.cwd(),
    check,
    fix: !rest.includes('--no-fix'),
    ...(maxFixesRaw ? { maxFixes: Math.max(0, Number(maxFixesRaw) || 0) } : {}),
  }))
} else if (cmd === 'spec') {
  // Compile a request into a deterministic SPEC.md (no model call).
  const { writeSpec } = await import('./spec/run.js')
  const rest = args.slice(args.indexOf(cmd) + 1)
  const force = rest.includes('--force')
  const outIdx = rest.indexOf('--out')
  const out = outIdx !== -1 ? rest[outIdx + 1] : undefined
  const request = rest.filter((a, i) => !a.startsWith('-') && (outIdx === -1 || i !== outIdx + 1)).join(' ')
  if (!request.trim()) {
    console.error('ForgeLite: spec needs a request. Example: ForgeLite spec "fix the token rotation in src/auth.ts"')
    process.exit(2)
  }
  const result = writeSpec({ request, cwd: process.cwd(), ...(out !== undefined ? { out } : {}), force })
  console[result.ok ? 'log' : 'error'](result.message)
  if (result.ok) {
    console.log(`Review it, then implement:\n  ForgeLite -p "implement SPEC.md"\n  ForgeLite fix --check "<the verification command in the spec>"`)
  }
  process.exit(result.ok ? 0 : 1)
} else if (cmd === 'repairs') {
  const { loadRepairStats, formatRepairReport } = await import('./smallmodel/repairStats.js')
  const report = formatRepairReport(loadRepairStats(process.cwd()))
  console.log(report || 'No repair telemetry yet — run a few sessions and this shows which repairs fire per model.')
  process.exit(0)
} else if (cmd === 'hook') {
  // Git-native workflow: install/remove a marked pre-commit gate.
  const { installGitHook, uninstallGitHook, hookStatus, DEFAULT_HOOK_CHECKS } = await import('./tools/gitHooks.js')
  const rest = args.slice(args.indexOf(cmd) + 1)
  const [verb, ...checks] = rest
  if (verb === 'install') {
    const result = installGitHook(process.cwd(), checks.length > 0 ? checks : DEFAULT_HOOK_CHECKS)
    console[result.ok ? 'log' : 'error'](result.message)
    process.exit(result.ok ? 0 : 1)
  } else if (verb === 'uninstall' || verb === 'remove' || verb === 'rm') {
    const result = uninstallGitHook(process.cwd())
    console[result.ok ? 'log' : 'error'](result.message)
    process.exit(result.ok ? 0 : 1)
  } else if (verb === 'status' || verb === undefined) {
    const status = hookStatus(process.cwd())
    console.log(
      status.installed
        ? `pre-commit gate installed${status.hasForeignContent ? ' (alongside your own hook code)' : ''}.`
        : status.isGitRepo
          ? 'No ForgeLite pre-commit gate. Install with: ForgeLite hook install'
          : 'Not a git repository.',
    )
    process.exit(0)
  } else {
    console.error('usage: ForgeLite hook [install [checks...] | uninstall | status]')
    process.exit(1)
  }
} else if (cmd === 'serve') {
  // One command from GGUF to working agent: start llama-server tuned for this
  // machine, register it, then (on a TTY) run ForgeLite against it.
  const { runServe, estimateServeContext, DEFAULT_SERVE_PORT } = await import('./serve/run.js')
  const rest = args.slice(args.indexOf(cmd) + 1)
  const flag = (name: string): string | undefined => {
    const i = rest.indexOf(name)
    return i !== -1 ? rest[i + 1] : undefined
  }
  const { loadConfig } = await import('./config.js')
  let model: string | undefined
  for (let i = 0; i < rest.length; i++) {
    const a = rest[i]
    if (a === '--port' || a === '--ctx' || a === '--n-cpu-moe') { i++; continue }
    if (a === '--no-run' || a.startsWith('-')) continue
    model = a
    break
  }
  model ??= loadConfig().model
  if (!model) {
    console.error('ForgeLite: serve needs a model. Pass a .gguf path or a Hugging Face repo id: ForgeLite serve <model>')
    process.exit(2)
  }
  const portRaw = flag('--port')
  const port = portRaw ? Number(portRaw) : DEFAULT_SERVE_PORT
  if (!Number.isFinite(port) || port <= 0 || port > 65535) {
    console.error(`ForgeLite: invalid --port "${portRaw}"`)
    process.exit(2)
  }
  const ctxRaw = flag('--ctx')
  const ctx = ctxRaw ? Number(ctxRaw) : estimateServeContext()
  if (!Number.isFinite(ctx) || ctx < 512) {
    console.error(`ForgeLite: invalid --ctx "${ctxRaw}"`)
    process.exit(2)
  }
  const moe = flag('--n-cpu-moe')
  process.exit(await runServe({
    model,
    port,
    ctx,
    noRun: rest.includes('--no-run') || args.includes('--no-run'),
    extra: moe ? ['--n-cpu-moe', moe] : [],
  }))
} else if (cmd === 'web' || args.includes('--web')) {
  const { runWeb } = await import('./web/run.js')
  process.exit(await runWeb(args))
} else if (cmd === 'doctor' || cmd === 'eval') {
  const rest = args.filter((a) => a !== cmd)
  const { runEval } = await import('../eval/run.js')
  process.exit(await runEval(rest))
} else {
  const headless = parseHeadlessArgs(args)
  if (headless.error) {
    console.error(`ForgeLite: ${headless.error}`)
    process.exit(2)
  }

  if (headless.options) {
    // Piped input becomes context above the prompt rather than replacing it, so
    // `git diff | ForgeLite -p "review this"` has both the diff and the instruction.
    // With no prompt flag argument at all, the piped text IS the prompt.
    const piped = (await readStdin()).trim()
    const opts = headless.options
    const prompt = piped
      ? opts.prompt
        ? `${opts.prompt}\n\n<stdin>\n${piped}\n</stdin>`
        : piped
      : opts.prompt
    if (!prompt.trim()) {
      console.error('ForgeLite: -p needs a prompt, as an argument or on stdin')
      process.exit(2)
    }
    process.exit(await runHeadless({ ...opts, prompt }))
  }

  // Warn about a malformed config BEFORE Ink mounts — once the TUI owns the
  // terminal, a raw stderr write gets scrambled or painted over.
  const cfgErr = configError()
  if (cfgErr) console.error(cfgErr)
  // Before the first loadSettings(), which caches: a yes here has to be seen by it.
  const { confirmTrust, untrustedNotice } = await import('./trust.js')
  if (!(await confirmTrust())) {
    const notice = untrustedNotice()
    if (notice) console.error(notice)
  }
  loadSettings()
  for (const problem of settingsProblems()) {
    console.error(`ForgeLite: ignoring ${problem.path} (${problem.message})`)
  }

  const resumeIdx = args.indexOf('--resume')
  const resumeId = resumeIdx !== -1 ? args[resumeIdx + 1] : undefined
  const continueLast = args.includes('--continue') || args.includes('-c')

  // Restore the terminal tab title on any exit path (Ink's unmount cleanup
  // can be skipped on a hard signal).
  // Mouse reporting gets the same treatment: a terminal left in click/wheel
  // tracking mode swallows selection in whatever shell inherits it.
  process.on('exit', () => {
    if (process.stdout.isTTY) process.stdout.write(`\x1b]2;\x07${MOUSE_OFF}`)
  })
  // Ink renders through a recording wrapper so a mouse drag can be turned back
  // into the text on screen (selection.ts).
  const stdout = process.stdout.isTTY ? captureFrames(process.stdout) : process.stdout
  render(createElement(App, { resumeId, continueLast } satisfies AppProps), { stdout })
}
