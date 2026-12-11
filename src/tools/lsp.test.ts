import { describe, it, expect } from 'vitest'
import { positionOfSymbol, formatLocations, formatDiagnostics } from './lsp.js'

describe('lsp tool helpers', () => {
  it('locates a whole-word symbol as a 0-based position', () => {
    const text = 'const a = 1\nfunction runAgent() {}\nconst b = runAgent\n'
    expect(positionOfSymbol(text, 'runAgent')).toEqual({ line: 1, character: 9 })
    expect(positionOfSymbol(text, 'run')).toBeNull() // not a whole-word match
    expect(positionOfSymbol(text, 'missing')).toBeNull()
  })

  it('formats locations as 1-based path:line:col and caps the list', () => {
    const loc = (line: number) => ({
      uri: 'file:///tmp/a.ts',
      range: { start: { line, character: 2 }, end: { line, character: 4 } },
    })
    expect(formatLocations([loc(0)])).toContain('a.ts:1:3')
    expect(formatLocations([])).toBe('No locations found.')
    const many = formatLocations(Array.from({ length: 25 }, (_, i) => loc(i)))
    expect(many).toContain('… +5 more')
  })

  it('formats diagnostics with severity and 1-based positions', () => {
    const out = formatDiagnostics([
      { range: { start: { line: 2, character: 4 }, end: { line: 2, character: 9 } }, severity: 1, message: 'type error', source: 'ts' },
      { range: { start: { line: 0, character: 0 }, end: { line: 0, character: 1 } }, severity: 2, message: 'unused' },
    ])
    expect(out).toContain('error 3:5 type error (ts)')
    expect(out).toContain('warning 1:1 unused')
    expect(formatDiagnostics([])).toBe('No diagnostics.')
  })
})
