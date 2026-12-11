/**
 * Machine-readable schemas for the small-model data contracts.
 *
 * Single source of truth for the shapes of `lexicon.json`,
 * `capabilities.json` and the compiled `Task IR` (PLAN v2 phases 1–2).
 * Runtime parsers validate against these with zod (already a dependency),
 * so types, validation and docs cannot drift apart.
 */
import { z } from 'zod'

/** One domain term with its disambiguation boundaries. */
export const LexiconTermSchema = z.object({
  term: z.string().min(1),
  aliases: z.array(z.string().min(1)).optional(),
  /** Path prefixes/globs (e.g. "src/auth/") this sense applies to. */
  scope: z.array(z.string()).optional(),
  /** Terse operational definition. */
  means: z.string().min(1),
  /** Generic meanings the model must reject in this domain. */
  does_not_mean: z.array(z.string()).optional(),
  /** Co-occurring keywords/paths that select this sense. */
  signals: z.array(z.string()).optional(),
})

/** Project lexicon file (`lexicon.json`). */
export const LexiconFileSchema = z.object({
  $schema: z.string().optional(),
  terms: z.array(LexiconTermSchema),
})

/** Compiled task intermediate representation. */
export const TaskIRSchema = z.object({
  objective: z.string().min(1),
  scope: z.array(z.string()),
  out_of_scope: z.array(z.string()),
  lexicon: z.array(
    z.object({
      term: z.string(),
      means: z.string(),
      does_not_mean: z.array(z.string()),
    }),
  ),
  verification: z.array(z.string()),
  risk: z.enum(['low', 'medium', 'high']),
})

/** One indexed capability (skill/script/lsp/mcp). */
export const CapabilitySchema = z.object({
  name: z.string().min(1),
  kind: z.enum(['skill', 'script', 'lsp', 'mcp']),
  path: z.string().optional(),
  description: z.string().optional(),
  triggers: z
    .object({
      extensions: z.array(z.string()).optional(),
      repo_markers: z.array(z.string()).optional(),
      keywords: z.array(z.string()).optional(),
      lexicon_terms: z.array(z.string()).optional(),
    })
    .optional(),
  risk: z.enum(['read', 'write', 'exec', 'network']).optional(),
  load: z.enum(['always', 'on_match', 'manual']).optional(),
})

/** Project capability index (`capabilities.json`). */
export const CapabilitiesFileSchema = z.object({
  $schema: z.string().optional(),
  capabilities: z.array(CapabilitySchema),
})

export type TaskIR = z.infer<typeof TaskIRSchema>
export type Capability = z.infer<typeof CapabilitySchema>
export type LexiconTerm = z.infer<typeof LexiconTermSchema>
