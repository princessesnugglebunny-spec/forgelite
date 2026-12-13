import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import { mkdtempSync, rmSync, writeFileSync } from 'fs'
import { join } from 'path'
import { tmpdir } from 'os'
import {
  estimateServeContext, serveArgs, waitForHealth, firstServerModel,
  findLlamaServer, modelLabel, SERVE_ALIAS,
} from './run.js'

type Res = { ok: boolean; status?: number; json?: () => Promise<unknown> }

/** A fetch stub that fails `failures` times, then succeeds. */
function flakyFetch(failures: number, body?: unknown) {
  let calls = 0
  return async (_url: string): Promise<Res> => {
    calls++
    if (calls <= failures) throw new Error('connection refused')
    return { ok: true, status: 200, json: async () => body ?? {} }
  }
}

describe('serve', () => {
  let dir: string
  beforeEach(() => { dir = mkdtempSync(join(tmpdir(), 'forgelite-serve-')) })
  afterEach(() => rmSync(dir, { recursive: true, force: true }))

  it('sizes context from RAM with sane bounds', () => {
    const GB = 1024 ** 3
    expect(estimateServeContext(8 * GB)).toBe(8192)
    expect(estimateServeContext(24 * GB)).toBe(16384)
    expect(estimateServeContext(48 * GB)).toBe(32768)
    expect(estimateServeContext(128 * GB)).toBe(65536)
  })

  it('builds server args: -m for a local gguf, -hf for a repo id, always --jinja', () => {
    const gguf = join(dir, 'model.gguf')
    writeFileSync(gguf, '')
    const local = serveArgs({ model: gguf, port: 8080, ctx: 16384 })
    expect(local.slice(0, 2)).toEqual(['-m', gguf])
    expect(local).toContain('--jinja')
    expect(local).toContain('--alias')
    expect(local).toContain(SERVE_ALIAS)
    expect(local[local.indexOf('--port') + 1]).toBe('8080')
    expect(local[local.indexOf('-c') + 1]).toBe('16384')
    expect(local[local.indexOf('--cache-reuse') + 1]).toBe('256')
    // An explicit cache-reuse in extra wins (no duplicate flag).
    const tuned = serveArgs({ model: gguf, port: 8080, ctx: 8192, extra: ['--cache-reuse', '0'] })
    expect(tuned.filter((a) => a === '--cache-reuse')).toHaveLength(1)
    expect(tuned[tuned.indexOf('--cache-reuse') + 1]).toBe('0')

    const remote = serveArgs({ model: 'org/repo-GGUF:Q4_K_M', port: 9090, ctx: 8192, extra: ['--n-cpu-moe', '20'] })
    expect(remote.slice(0, 2)).toEqual(['-hf', 'org/repo-GGUF:Q4_K_M'])
    expect(remote).toContain('--n-cpu-moe')
    expect(remote[remote.indexOf('--n-cpu-moe') + 1]).toBe('20')
  })

  it('waits for health through transient failures and gives up on timeout', async () => {
    await expect(waitForHealth('http://x', 5000, flakyFetch(2), 1)).resolves.toBe(true)
    await expect(waitForHealth('http://x', 20, flakyFetch(100), 5)).resolves.toBe(false)
  })

  it('reads the first model id, tolerating bad payloads', async () => {
    const ok = async (): Promise<Res> => ({ ok: true, json: async () => ({ data: [{ id: 'm1' }, { id: 'm2' }] }) })
    expect(await firstServerModel('http://x', ok)).toBe('m1')
    const bad = async (): Promise<Res> => ({ ok: true, json: async () => ({ data: [] }) })
    expect(await firstServerModel('http://x', bad)).toBeNull()
    const broken = async (): Promise<Res> => { throw new Error('down') }
    expect(await firstServerModel('http://x', broken)).toBeNull()
  })

  it('prefers the explicit llama-server override', () => {
    expect(findLlamaServer({ FORGELITE_LLAMA_SERVER: '/opt/llama-server' })).toBe('/opt/llama-server')
  })

  it('labels local models by file name', () => {
    expect(modelLabel('/models/qwen3-8b.gguf')).toBe('qwen3-8b.gguf')
    expect(modelLabel('qwen3:8b')).toBe('qwen3:8b')
  })
})
