/**
 * Liquid-AI tool-call parser — `<|tool_call_start|>[func(kw=val)]<|tool_call_end|>`.
 *
 * Ported from smallcode's `src/tools/liquid_tool_parser.js`. Liquid's LFM2
 * family emits Python-keyword-arg calls that LM Studio/llama.cpp pass
 * through as plain text; without this parser they leak to the user and
 * nothing runs. Conservative on failure: any malformed kwarg drops the
 * whole call (the text stays visible, same as having no extractor).
 */

export interface LiquidCall {
  name: string
  arguments: Record<string, unknown>
}

export interface LiquidParseResult {
  calls: LiquidCall[]
  /** [start, end) spans to strip from the source text after extraction. */
  ranges: Array<[number, number]>
}

const LIQUID_BLOCK_RE =
  /<\|?tool[_\-]?call[_\-]?start\|?>\s*([\s\S]*?)\s*<\|?tool[_\-]?call[_\-]?end\|?>/gi

type ParsedValue = { value: unknown; next: number }

/** Extract Liquid-format calls from `content`, with their source spans. */
export function parseLiquidToolCalls(content: string): LiquidParseResult {
  if (typeof content !== 'string' || !content.includes('tool_call')) {
    return { calls: [], ranges: [] }
  }
  const calls: LiquidCall[] = []
  const ranges: Array<[number, number]> = []
  for (const match of content.matchAll(LIQUID_BLOCK_RE)) {
    const parsed = parseCallList((match[1] ?? '').trim())
    if (parsed.length > 0) {
      calls.push(...parsed)
      ranges.push([match.index, match.index + match[0].length])
    }
  }
  return { calls, ranges }
}

/** Parse `[func(...), func(...)]` or a bare `func(...)`. */
function parseCallList(text: string): LiquidCall[] {
  let s = text.trim()
  if (!s) return []
  if (s.startsWith('[') && s.endsWith(']')) s = s.slice(1, -1).trim()
  if (!s) return []

  const calls: LiquidCall[] = []
  let pos = 0
  while (pos < s.length) {
    while (pos < s.length && /[\s,]/.test(s[pos])) pos++
    if (pos >= s.length) break
    const callStart = pos
    const nameMatch = s.slice(pos).match(/^([A-Za-z_][A-Za-z0-9_]*)\s*\(/)
    if (!nameMatch) return []
    const name = nameMatch[1]
    pos += nameMatch[0].length
    const argsEnd = findMatchingParen(s, pos)
    if (argsEnd === -1) return []
    const args = parseKwargs(s.slice(pos, argsEnd))
    if (args === null) return []
    calls.push({ name, arguments: args })
    pos = argsEnd + 1
    if (pos <= callStart) return calls
  }
  return calls
}

/** Index of the `)` matching the `(` just before `start`, string-aware. */
function findMatchingParen(s: string, start: number): number {
  let depth = 1
  let i = start
  while (i < s.length) {
    const c = s[i]
    if (c === "'" || c === '"') {
      i = skipString(s, i)
      if (i === -1) return -1
      continue
    }
    if (c === '(' || c === '[' || c === '{') depth++
    else if (c === ')' || c === ']' || c === '}') {
      depth--
      if (depth === 0 && c === ')') return i
    }
    i++
  }
  return -1
}

/** Index just past a Python string starting at `start`, or -1 on EOF. */
function skipString(s: string, start: number): number {
  const quote = s[start]
  let i = start + 1
  while (i < s.length) {
    const c = s[i]
    if (c === '\\') { i += 2; continue }
    if (c === quote) return i + 1
    i++
  }
  return -1
}

/** Parse `key=value, ...` kwargs. Null on any malformed pair. */
function parseKwargs(text: string): Record<string, unknown> | null {
  const out: Record<string, unknown> = {}
  let pos = 0
  while (pos < text.length) {
    while (pos < text.length && /\s/.test(text[pos])) pos++
    if (pos >= text.length) break
    const keyMatch = text.slice(pos).match(/^([A-Za-z_][A-Za-z0-9_]*)\s*=\s*/)
    if (!keyMatch) return null
    const key = keyMatch[1]
    pos += keyMatch[0].length
    const v = parseValue(text, pos)
    if (!v) return null
    out[key] = v.value
    pos = v.next
    while (pos < text.length && /\s/.test(text[pos])) pos++
    if (pos < text.length && text[pos] === ',') pos++
  }
  return out
}

/** Parse one Python literal (string/number/bool/None/list/dict). */
function parseValue(text: string, pos: number): ParsedValue | null {
  while (pos < text.length && /\s/.test(text[pos])) pos++
  if (pos >= text.length) return null
  const c = text[pos]
  if (c === "'" || c === '"') return parseString(text, pos)
  if (c === '[') return parseList(text, pos)
  if (c === '{') return parseDict(text, pos)
  const idMatch = text.slice(pos).match(/^(True|False|None)\b/)
  if (idMatch) {
    const map: Record<string, unknown> = { True: true, False: false, None: null }
    return { value: map[idMatch[1]], next: pos + idMatch[0].length }
  }
  const numMatch = text.slice(pos).match(/^[+-]?(\d+\.\d*|\.\d+|\d+)([eE][+-]?\d+)?/)
  if (numMatch) return { value: parseFloat(numMatch[0]), next: pos + numMatch[0].length }
  return null
}

/** Parse a quoted Python string with its escape rules. */
function parseString(text: string, pos: number): ParsedValue | null {
  const quote = text[pos]
  let i = pos + 1
  let out = ''
  while (i < text.length) {
    const c = text[i]
    if (c === '\\') {
      const next = text[i + 1]
      switch (next) {
        case 'n': out += '\n'; i += 2; break
        case 't': out += '\t'; i += 2; break
        case 'r': out += '\r'; i += 2; break
        case '\\': out += '\\'; i += 2; break
        case "'": out += "'"; i += 2; break
        case '"': out += '"'; i += 2; break
        case '0': out += '\0'; i += 2; break
        case 'a': out += '\x07'; i += 2; break
        case 'b': out += '\b'; i += 2; break
        case 'f': out += '\f'; i += 2; break
        case 'v': out += '\v'; i += 2; break
        case 'x': {
          const hex = text.slice(i + 2, i + 4)
          if (/^[0-9a-fA-F]{2}$/.test(hex)) { out += String.fromCharCode(parseInt(hex, 16)); i += 4 }
          else { out += next; i += 2 }
          break
        }
        case 'u': {
          const hex = text.slice(i + 2, i + 6)
          if (/^[0-9a-fA-F]{4}$/.test(hex)) { out += String.fromCharCode(parseInt(hex, 16)); i += 6 }
          else { out += next; i += 2 }
          break
        }
        default: out += '\\' + (next || ''); i += 2
      }
      continue
    }
    if (c === quote) return { value: out, next: i + 1 }
    out += c
    i++
  }
  return null
}

/** Find the matching closer for a bracket opened at `pos`. */
function findMatchingCloser(text: string, pos: number, open: string, close: string): number {
  let depth = 1
  let i = pos + 1
  while (i < text.length && depth > 0) {
    const c = text[i]
    if (c === "'" || c === '"') { i = skipString(text, i); if (i === -1) return -1; continue }
    if (c === '[' || c === '(' || c === '{') depth++
    else if (c === ']' || c === ')' || c === '}') {
      depth--
      if (depth === 0 && c === close) break
    }
    i++
  }
  return depth === 0 ? i : -1
}

/** Parse a `[...]` list literal. */
function parseList(text: string, pos: number): ParsedValue | null {
  const end = findMatchingCloser(text, pos, '[', ']')
  if (end === -1) return null
  const inner = text.slice(pos + 1, end)
  const arr: unknown[] = []
  let p = 0
  while (p < inner.length) {
    while (p < inner.length && /\s/.test(inner[p])) p++
    if (p >= inner.length) break
    const v = parseValue(inner, p)
    if (!v) return null
    arr.push(v.value)
    p = v.next
    while (p < inner.length && /\s/.test(inner[p])) p++
    if (p < inner.length && inner[p] === ',') p++
  }
  return { value: arr, next: end + 1 }
}

/** Parse a `{key: value, ...}` dict literal. */
function parseDict(text: string, pos: number): ParsedValue | null {
  const end = findMatchingCloser(text, pos, '{', '}')
  if (end === -1) return null
  const inner = text.slice(pos + 1, end)
  const obj: Record<string, unknown> = {}
  let p = 0
  while (p < inner.length) {
    while (p < inner.length && /\s/.test(inner[p])) p++
    if (p >= inner.length) break
    const k = parseValue(inner, p)
    if (!k || (typeof k.value !== 'string' && typeof k.value !== 'number')) return null
    p = k.next
    while (p < inner.length && /\s/.test(inner[p])) p++
    if (inner[p] !== ':') return null
    p++
    const v = parseValue(inner, p)
    if (!v) return null
    obj[String(k.value)] = v.value
    p = v.next
    while (p < inner.length && /\s/.test(inner[p])) p++
    if (p < inner.length && inner[p] === ',') p++
  }
  return { value: obj, next: end + 1 }
}
