/**
 * Patch-first editing — search-and-replace as the primary edit primitive.
 *
 * Ported from smallcode's `patch` tool. Small models cannot reliably
 * reproduce whole files (they truncate and drift), so the safe primitive
 * is an exact old_str→new_str replacement — which is exactly ForgeLite's
 * `edit_file`, here exposed under smallcode's name and augmented with the
 * semantic-merge fallback: when `old_str` no longer exists (the file moved
 * since the model read it), ask the model to merge the intended change
 * into the current file content instead of hard-failing.
 */
import { edit_file } from './edit_file.js'
import { readTextShell } from './shellFs.js'
import { confinePath } from './paths.js'
import { chat } from '../llm/client.js'
import type { Tool, ToolResult } from './types.js'

interface Input {
  path: string
  old_str: string
  new_str: string
  replace_all?: boolean
}

/**
 * Extract a full file body wrapped in <<<FILE>>>…<<<END>>> markers.
 * Returns null when the markers are absent or the body is empty.
 */
export function extractMarkedFile(text: string): string | null {
  const m = text.match(/<<<FILE>>>\n?([\s\S]*?)\n?<<<END>>>/)
  if (!m) return null
  return m[1].length > 0 ? m[1] : null
}

/** True when an edit_file result looks like a plain not-found failure. */
export function isNotFoundResult(content: string): boolean {
  return /couldn't find that text/i.test(content)
}

/**
 * Semantic merge: given the current file and an intended edit that no
 * longer matches, ask the model for the full merged file. Returns the
 * merged body, or null when the model output cannot be used.
 */
export async function semanticMerge(
  model: string,
  current: string,
  oldStr: string,
  newStr: string,
  signal?: AbortSignal,
): Promise<string | null> {
  const prompt =
    'You are merging an intended edit into a file that has changed since the edit was written.\n\n' +
    '=== CURRENT FILE ===\n' + current + '\n=== END CURRENT FILE ===\n\n' +
    '=== INTENDED EDIT ===\nReplace this:\n' + oldStr + '\nWith this:\n' + newStr + '\n=== END INTENDED EDIT ===\n\n' +
    'Output ONLY the complete merged file between the markers <<<FILE>>> and <<<END>>>. ' +
    'Apply the intent of the edit to the current file content. Do not add commentary.'
  let out = ''
  try {
    for await (const chunk of chat(model, [{ role: 'user', content: prompt }], undefined, {
      temperature: 0.2,
      num_predict: 8192,
      ...(signal ? { signal } : {}),
    })) {
      if (chunk.content) out += chunk.content
    }
  } catch {
    return null
  }
  return extractMarkedFile(out)
}

export const patch: Tool<Input> = {
  name: 'patch',
  description:
    'Replace exact text in a file. Prefer over write_file for existing files. If old_str no longer matches, the change is auto-merged into the current content.',
  input_schema: {
    type: 'object',
    properties: {
      path: { type: 'string', description: 'File path' },
      old_str: { type: 'string', description: 'Exact text to replace, unique in the file' },
      new_str: { type: 'string', description: 'Replacement text' },
      replace_all: { type: 'boolean', description: 'Replace every occurrence' },
    },
    required: ['path', 'old_str', 'new_str'],
  },
  handler: async (input, ctx): Promise<ToolResult> => {
    const first = await edit_file.handler(
      { path: input.path, old_str: input.old_str, new_str: input.new_str, replace_all: input.replace_all },
      ctx,
    )
    if (!first.is_error || !isNotFoundResult(first.content)) return first

    // Semantic merge fallback: the file moved since the model read it.
    const model = ctx?.run?.model
    if (!model) return first
    try {
      const abs = confinePath(input.path)
      const current = readTextShell(abs)
      const merged = await semanticMerge(model, current, input.old_str, input.new_str, ctx?.signal)
      if (merged === null || merged === current) return first
      const writeResult = await edit_file.handler(
        { path: input.path, old_str: current, new_str: merged },
        ctx,
      )
      if (!writeResult.is_error) {
        return { ...writeResult, content: `${writeResult.content} (applied via semantic merge: old_str no longer matched, so the change was merged into the current file.)` }
      }
      return first
    } catch {
      return first
    }
  },
}
