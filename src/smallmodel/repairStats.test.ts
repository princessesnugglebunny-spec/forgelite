import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import { mkdtempSync, rmSync } from 'fs'
import { join } from 'path'
import { tmpdir } from 'os'
import {
  recordRepairStats, loadRepairStats, repairKind, formatRepairReport,
} from './repairStats.js'

describe('repair stats', () => {
  let dir: string
  beforeEach(() => { dir = mkdtempSync(join(tmpdir(), 'forgelite-repairs-')) })
  afterEach(() => rmSync(dir, { recursive: true, force: true }))

  it('normalises noisy repair strings to stable kinds', () => {
    expect(repairKind('name: readFile → read_file')).toBe('tool name resolved')
    expect(repairKind('file_path → path')).toBe('argument key renamed')
    expect(repairKind('parsed number')).toBe('parsed number')
    expect(repairKind('unwrapped call envelope')).toBe('unwrapped call envelope')
  })

  it('aggregates per model across runs and persists atomically', () => {
    recordRepairStats(dir, 'qwen3:8b', ['parsed number', 'name: x → read_file'])
    recordRepairStats(dir, 'qwen3:8b', ['parsed number'])
    recordRepairStats(dir, 'gemma-4', ['unwrapped call envelope'])
    recordRepairStats(dir, 'gemma-4', []) // no-op
    const stats = loadRepairStats(dir)
    expect(stats['qwen3:8b'].calls).toBe(2)
    expect(stats['qwen3:8b'].kinds['parsed number']).toBe(2)
    expect(stats['qwen3:8b'].kinds['tool name resolved']).toBe(1)
    expect(stats['gemma-4'].calls).toBe(1)
  })

  it('formats a report, empty when nothing recorded', () => {
    expect(formatRepairReport({})).toBe('')
    recordRepairStats(dir, 'qwen3:8b', ['parsed number'])
    const report = formatRepairReport(loadRepairStats(dir))
    expect(report).toContain('qwen3:8b')
    expect(report).toContain('1× parsed number')
  })

  it('tolerates a corrupt stats file', () => {
    const stats = loadRepairStats(dir)
    expect(stats).toEqual({})
  })
})
