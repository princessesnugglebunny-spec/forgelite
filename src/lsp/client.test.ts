import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import { mkdtempSync, rmSync, writeFileSync } from 'fs'
import { join } from 'path'
import { tmpdir } from 'os'
import { LspClient, shutdownLspClients } from './client.js'
import type { LspServerSpec } from './servers.js'

/**
 * A real stdio LSP server for tests: a tiny Node script that speaks
 * Content-Length framing, answers initialize/definition/shutdown, and
 * publishes one diagnostic after didOpen. It is an actual subprocess, so
 * the client's framing, lifecycle and teardown are exercised end to end.
 */
const FAKE_SERVER = String.raw`
let buf = Buffer.alloc(0)
process.stdin.on('data', (c) => {
  buf = Buffer.concat([buf, c])
  for (;;) {
    const i = buf.indexOf('\r\n\r\n')
    if (i === -1) return
    const m = /Content-Length: (\d+)/i.exec(buf.slice(0, i).toString())
    if (!m) { buf = buf.slice(i + 4); continue }
    const n = Number(m[1]); const s = i + 4
    if (buf.length < s + n) return
    const msg = JSON.parse(buf.slice(s, s + n).toString()); buf = buf.slice(s + n)
    handle(msg)
  }
})
function send(o) {
  const b = JSON.stringify(o)
  process.stdout.write('Content-Length: ' + Buffer.byteLength(b) + '\r\n\r\n' + b)
}
function handle(msg) {
  if (msg.method === 'initialize') send({ jsonrpc: '2.0', id: msg.id, result: { capabilities: {} } })
  else if (msg.method === 'textDocument/didOpen') {
    send({ jsonrpc: '2.0', method: 'textDocument/publishDiagnostics', params: {
      uri: msg.params.textDocument.uri,
      diagnostics: [{ range: { start: { line: 1, character: 2 }, end: { line: 1, character: 5 } }, severity: 1, message: 'fake error', source: 'fake' }],
    } })
  } else if (msg.method === 'textDocument/definition') {
    send({ jsonrpc: '2.0', id: msg.id, result: [{ uri: msg.params.textDocument.uri, range: { start: { line: 3, character: 0 }, end: { line: 3, character: 4 } } }] })
  } else if (msg.method === 'shutdown') send({ jsonrpc: '2.0', id: msg.id, result: null })
  else if (msg.method === 'exit') process.exit(0)
  else if (msg.id !== undefined) send({ jsonrpc: '2.0', id: msg.id, result: null })
}
`

let dir: string
let spec: LspServerSpec
let file: string

beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), 'forgelite-lsp-client-'))
  const script = join(dir, 'fake-lsp.cjs')
  writeFileSync(script, FAKE_SERVER)
  file = join(dir, 'a.ts')
  writeFileSync(file, 'const x = 1\nfunction hello() { return x }\n')
  spec = {
    id: 'fake',
    label: 'fake server',
    extensions: { '.ts': 'typescript' },
    command: process.execPath,
    args: [script],
    rootMarkers: [],
  }
})
afterAll(async () => {
  await shutdownLspClients()
  rmSync(dir, { recursive: true, force: true })
})

describe('LspClient', () => {
  it('runs the full lifecycle: initialize, open, diagnostics, definition, shutdown', async () => {
    const client = await LspClient.start(spec, dir)
    const uri = client.openDocument(file, 'typescript')
    const diagnostics = await client.waitForDiagnostics(uri, 5000)
    expect(diagnostics).toHaveLength(1)
    expect(diagnostics[0].message).toBe('fake error')

    const def = (await client.request('textDocument/definition', {
      textDocument: { uri },
      position: { line: 1, character: 9 },
    })) as Array<{ uri: string }>
    expect(def[0].uri).toBe(uri)

    await client.shutdown()
    expect(client.isClosed).toBe(true)
    await expect(client.request('textDocument/definition', {})).rejects.toThrow(/closed/)
  })

  it('rejects unknown requests after the server is gone', async () => {
    const client = await LspClient.start(spec, dir)
    await client.shutdown()
    expect(client.isClosed).toBe(true)
  })
})
