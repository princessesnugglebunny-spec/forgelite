#!/usr/bin/env node
// Enforce the 666-line file ceiling, with an explicit, reviewed exemption list.
//
// Exemptions are limited to files nobody hand-edits:
//   - package-lock.json            (npm-generated)
//   - docs/index.html              (static published landing page)
//   - packages/marrow-cognition/** (compiled MarrowScript output)
// Anything else over the limit fails with its line count.
import { readdirSync, readFileSync, statSync } from 'fs'
import { join, relative, extname } from 'path'

const LIMIT = 666
const ROOT = process.argv[2] ?? '.'
const SKIP_DIRS = new Set(['.git', 'node_modules', 'dist', 'coverage', '.cache'])
const EXEMPT_DIRS = ['packages/marrow-cognition/']
const EXEMPT_FILES = new Set(['package-lock.json', 'docs/index.html'])
const SOURCE_EXTS = new Set([
  '.ts', '.tsx', '.js', '.jsx', '.mjs', '.cjs', '.json', '.md', '.html',
  '.css', '.py', '.sh', '.ps1', '.yml', '.yaml', '.toml', '.marrow', '.ms',
])

/** Walk `dir`, yield file paths. */
function* walk(dir) {
  for (const entry of readdirSync(dir)) {
    if (SKIP_DIRS.has(entry)) continue
    const full = join(dir, entry)
    const st = statSync(full)
    if (st.isDirectory()) yield* walk(full)
    else yield full
  }
}

/** True for reviewed exemptions (generated, static or lock files). */
function exempt(rel) {
  if (EXEMPT_FILES.has(rel)) return true
  return EXEMPT_DIRS.some((d) => rel.startsWith(d))
}

const violations = []
for (const file of walk(ROOT)) {
  const rel = relative(ROOT, file).split('\\').join('/')
  if (!SOURCE_EXTS.has(extname(file).toLowerCase())) continue
  if (exempt(rel)) continue
  const lines = readFileSync(file, 'utf-8').split('\n').length
  if (lines > LIMIT) violations.push({ file: rel, lines })
}

if (violations.length > 0) {
  violations.sort((a, b) => b.lines - a.lines)
  for (const v of violations) console.error(`${v.file}: ${v.lines} lines (limit ${LIMIT})`)
  console.error(`\n${violations.length} file(s) over the ${LIMIT}-line ceiling. Split them, or add a reviewed exemption in scripts/check-file-size.mjs.`)
  process.exit(1)
}
console.log(`file-size: OK (${LIMIT}-line ceiling, exemptions: lock/static/generated only)`)
