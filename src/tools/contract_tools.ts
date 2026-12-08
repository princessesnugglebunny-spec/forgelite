/**
 * Contract tools — the model's Definition-of-Done surface.
 *
 * Thin Tool adapters over `smallmodel/contract.ts`: create+activate,
 * status, and per-assertion pass/fail/skip with evidence. Every response
 * appends the full status block so the model always sees what remains.
 */
import { ContractStore, formatContractStatus, type Assertion } from '../smallmodel/contract.js'
import type { Tool, ToolResult } from './types.js'

function cwdOf(ctx?: { run?: { cwd: string } }): string {
  return ctx?.run?.cwd ?? process.cwd()
}

function statusResult(store: ContractStore): ToolResult {
  return { content: formatContractStatus(store.active()) }
}

interface CreateInput {
  title?: string
  brief?: string
  assertions?: string[]
}

export const contract_create: Tool<CreateInput> = {
  name: 'contract_create',
  description:
    'Declare a Definition-of-Done: testable assertions for this task. Activates the contract — you cannot finish while assertions are pending; verify each with contract_assert_pass + evidence.',
  input_schema: {
    type: 'object',
    properties: {
      title: { type: 'string', description: 'Short contract title' },
      brief: { type: 'string', description: 'Why these assertions define done' },
      assertions: {
        type: 'array',
        description: 'Testable assertions, e.g. "npm test passes", "GET /health returns 200"',
        items: { type: 'string' },
      },
    },
    required: ['assertions'],
  },
  handler: (input, ctx) => {
    try {
      const store = new ContractStore(cwdOf(ctx))
      const created = store.create({ title: input.title, brief: input.brief, assertions: input.assertions ?? [] })
      store.activate(created.id)
      return { content: `Contract activated (${created.id}).\n${formatContractStatus(store.active())}` }
    } catch (err) {
      return { content: err instanceof Error ? err.message : String(err), is_error: true }
    }
  },
}

export const contract_status: Tool = {
  name: 'contract_status',
  description: 'Show the active Definition-of-Done contract and every assertion state.',
  input_schema: { type: 'object', properties: {} },
  handler: (_input, ctx) => statusResult(new ContractStore(cwdOf(ctx))),
}

function makeAssertTool(
  name: string,
  state: 'passed' | 'failed' | 'skipped',
  label: string,
): Tool {
  return {
    name,
    description: `Mark an assertion ${label}. Always pass evidence (command output, test result).`,
    input_schema: {
      type: 'object',
      properties: {
        assertion_id: { type: 'string', description: 'Assertion id, e.g. a01' },
        evidence: { type: 'string', description: 'What you ran/observed proving the outcome' },
        command: { type: 'string', description: 'Verification command, when applicable' },
        exit_code: { type: 'number', description: 'Exit code of the verification command' },
      },
      required: ['assertion_id', 'evidence'],
    },
    handler: (input, ctx) => {
      try {
        const store = new ContractStore(cwdOf(ctx))
        const args = input as { assertion_id?: unknown; evidence?: unknown; command?: unknown; exit_code?: unknown }
        const id = typeof args.assertion_id === 'string' ? args.assertion_id : ''
        if (!id) return { content: 'assertion_id is required (see contract_status).', is_error: true }
        const lastCheck: Assertion['last_check'] =
          typeof args.command === 'string'
            ? {
                command: args.command,
                exit_code: typeof args.exit_code === 'number' ? args.exit_code : 0,
                timestamp: new Date().toISOString(),
              }
            : null
        store.markAssertion(id, state, {
          evidence: typeof args.evidence === 'string' ? args.evidence : undefined,
          lastCheck,
        })
        return statusResult(store)
      } catch (err) {
        return { content: err instanceof Error ? err.message : String(err), is_error: true }
      }
    },
  }
}

export const contract_assert_pass: Tool = makeAssertTool('contract_assert_pass', 'passed', 'passed with evidence')
export const contract_assert_fail: Tool = makeAssertTool('contract_assert_fail', 'failed', 'failed with evidence')
export const contract_assert_skip: Tool = makeAssertTool('contract_assert_skip', 'skipped', 'skipped as out of scope')
