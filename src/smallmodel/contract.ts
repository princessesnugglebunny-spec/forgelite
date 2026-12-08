/**
 * Definition-of-Done contracts — testable assertions a task commits to.
 *
 * Ported from smallcode's `src/session/contract*.js`. The model declares
 * up-front assertions (`contract_create`), records evidence per assertion
 * (`contract_assert_pass|fail|skip`), and the loop's done-gate refuses a
 * final "I'm done" while any assertion is pending or failed. State lives
 * under `.forgelite/contracts/<id>/` (state.json authoritative, log.jsonl
 * append-only) with atomic writes, mirroring the smallcode layout so a
 * migrated project keeps its contracts readable.
 */
import { existsSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'fs'
import { join } from 'path'
import { randomBytes } from 'crypto'

export type AssertionState = 'pending' | 'passed' | 'failed' | 'skipped'
export type ContractStatus = 'draft' | 'active' | 'completed' | 'aborted'

export interface Assertion {
  id: string
  text: string
  state: AssertionState
  evidence: string | null
  last_check: { command?: string; exit_code?: number; observation?: string; timestamp?: string } | null
}

export interface Contract {
  id: string
  title: string
  brief: string
  status: ContractStatus
  assertions: Assertion[]
  created_at: string
}

/** Root contracts dir for `cwd` (SMALLCODE_CONTRACT_DIR legacy override kept). */
export function contractsDir(cwd: string): string {
  const override = process.env.FORGELITE_CONTRACT_DIR ?? process.env.SMALLCODE_CONTRACT_DIR
  return override ? override : join(cwd, '.forgelite', 'contracts')
}

/** Per-contract directory. */
function contractDir(cwd: string, id: string): string {
  return join(contractsDir(cwd), id)
}

/** New contract id: time-descending base36 + random hex (lexicographically sortable). */
export function newContractId(now: Date = new Date()): string {
  const ts = now.getTime().toString(36)
  const rand = randomBytes(3).toString('hex')
  return `c${ts}${rand}`
}

/** Assertion id by position: a01, a02, … */
export function newAssertionId(index: number): string {
  return `a${String(index + 1).padStart(2, '0')}`
}

/** Accept string[] or markdown/plain text lines; returns clean assertion texts. */
export function parseAssertions(input: unknown): string[] {
  const raw: string[] = []
  if (Array.isArray(input)) {
    for (const item of input) if (typeof item === 'string') raw.push(item)
  } else if (typeof input === 'string') {
    raw.push(...input.split('\n'))
  }
  return raw
    .map((s) => s.replace(/^\s*(?:[-*•]|\d+[.)])\s*/, '').trim())
    .filter((s) => s.length > 0)
}

/** Atomic write via tmp+rename, mode 0600 best-effort. */
function writeAtomic(path: string, content: string): void {
  const tmp = `${path}.${process.pid}.tmp`
  writeFileSync(tmp, content, { encoding: 'utf-8', mode: 0o600 })
  renameSync(tmp, path)
}

/** Append one JSONL log line; best-effort (logging never blocks a call). */
function appendLog(cwd: string, id: string, entry: Record<string, unknown>): void {
  try {
    const dir = contractDir(cwd, id)
    mkdirSync(dir, { recursive: true })
    writeFileSync(join(dir, 'log.jsonl'), `${JSON.stringify({ at: new Date().toISOString(), ...entry })}\n`, { flag: 'a' })
  } catch { /* best-effort */ }
}

/** File-backed contract store scoped to one working directory. */
export class ContractStore {
  constructor(private readonly cwd: string) {}

  /** Active contract id from the `.active` pointer, or null. */
  activeId(): string | null {
    const p = join(contractsDir(this.cwd), '.active')
    if (!existsSync(p)) return null
    try {
      const id = readFileSync(p, 'utf-8').trim()
      return id || null
    } catch {
      return null
    }
  }

  /** The active contract, or null when none is pointed at. */
  active(): Contract | null {
    const id = this.activeId()
    return id ? this.get(id) : null
  }

  /** Load one contract by id, or null. */
  get(id: string): Contract | null {
    const p = join(contractDir(this.cwd, id), 'state.json')
    if (!existsSync(p)) return null
    try {
      return JSON.parse(readFileSync(p, 'utf-8')) as Contract
    } catch {
      return null
    }
  }

  /** Persist a contract (state.json authoritative; markdown re-rendered). */
  save(contract: Contract): void {
    const dir = contractDir(this.cwd, contract.id)
    mkdirSync(dir, { recursive: true })
    writeAtomic(join(dir, 'state.json'), JSON.stringify(contract, null, 2))
    writeAtomic(join(dir, 'contract.md'), `# ${contract.title}\n\n${contract.brief}\n`)
    const lines = contract.assertions.map(
      (a) => `- [${a.state}] ${a.id} ${a.text}${a.evidence ? ` — evidence: ${a.evidence.slice(0, 240)}` : ''}`,
    )
    writeAtomic(join(dir, 'assertions.md'), `# Assertions\n\n${lines.join('\n')}\n`)
  }

  /** Create a contract from title/brief/assertions. Throws on zero assertions. */
  create(input: { title?: string; brief?: string; assertions: unknown }): Contract {
    const texts = parseAssertions(input.assertions)
    if (texts.length === 0) throw new Error('contract_create needs at least one assertion')
    const contract: Contract = {
      id: newContractId(),
      title: (input.title ?? '').trim() || 'Untitled contract',
      brief: (input.brief ?? '').trim(),
      status: 'draft',
      assertions: texts.map((text, i) => ({
        id: newAssertionId(i),
        text,
        state: 'pending' as AssertionState,
        evidence: null,
        last_check: null,
      })),
      created_at: new Date().toISOString(),
    }
    this.save(contract)
    appendLog(this.cwd, contract.id, { event: 'create', title: contract.title })
    return contract
  }

  /** Promote a draft to active and point `.active` at it. */
  activate(id: string): Contract {
    const c = this.get(id)
    if (!c) throw new Error(`contract not found: ${id}`)
    if (c.status === 'draft') {
      c.status = 'active'
      this.save(c)
    }
    mkdirSync(contractsDir(this.cwd), { recursive: true })
    writeAtomic(join(contractsDir(this.cwd), '.active'), id)
    appendLog(this.cwd, id, { event: 'activate' })
    return c
  }

  /** Clear the active pointer. */
  deactivate(): void {
    const p = join(contractsDir(this.cwd), '.active')
    try { if (existsSync(p)) unlinkSync(p) } catch { /* best-effort */ }
  }

  /** Record an assertion outcome; auto-completes the contract when done. */
  markAssertion(
    assertionId: string,
    state: Exclude<AssertionState, 'pending'>,
    opts: { contractId?: string; evidence?: string; lastCheck?: Assertion['last_check'] } = {},
  ): Contract {
    const contract = opts.contractId ? this.get(opts.contractId) : this.active()
    if (!contract) throw new Error('no active contract')
    const a = contract.assertions.find((x) => x.id === assertionId)
    if (!a) throw new Error(`no assertion ${assertionId} in contract ${contract.id}`)
    a.state = state
    a.evidence = (opts.evidence ?? '').slice(0, 200) || null
    a.last_check = opts.lastCheck ?? null
    appendLog(this.cwd, contract.id, { event: 'assert', assertion: assertionId, state })
    if (isDone(contract) && contract.status === 'active') contract.status = 'completed'
    this.save(contract)
    if (contract.status === 'completed') this.deactivate()
    return contract
  }

  /** Abort the active (or named) contract with a reason. */
  abort(reason = '', contractId?: string): Contract {
    const contract = contractId ? this.get(contractId) : this.active()
    if (!contract) throw new Error('no active contract to abort')
    contract.status = 'aborted'
    this.save(contract)
    appendLog(this.cwd, contract.id, { event: 'abort', reason })
    if (this.activeId() === contract.id) this.deactivate()
    return contract
  }
}

/** True when every assertion is passed or skipped (and there is ≥1). */
export function isDone(contract: Contract): boolean {
  return (
    contract.assertions.length > 0 &&
    contract.assertions.every((a) => a.state === 'passed' || a.state === 'skipped')
  )
}

/** Pending + failed assertions — the done-gate's blocker list. */
export function blockers(contract: Contract): Assertion[] {
  return contract.assertions.filter((a) => a.state === 'pending' || a.state === 'failed')
}

/** Human-readable status block listing every assertion and its state. */
export function formatContractStatus(contract: Contract | null): string {
  if (!contract) return 'No active contract. Create one with contract_create.'
  const lines = contract.assertions.map(
    (a) => `- ${a.id} [${a.state}] ${a.text}${a.evidence ? ` (evidence: ${a.evidence})` : ''}`,
  )
  const b = blockers(contract)
  return (
    `Contract "${contract.title}" (${contract.id}) — status ${contract.status}\n` +
    lines.join('\n') +
    (b.length > 0
      ? `\nBlocked by ${b.length}: ${b.map((x) => x.id).join(', ')}. Verify each with evidence, then contract_assert_pass with the evidence.`
      : '\nAll assertions resolved.')
  )
}
