# Changelog

## [0.2.0](https://github.com/princessesnugglebunny-spec/forgelite/compare/forgelite-v0.1.0...forgelite-v0.2.0) (2026-12-13)


### Features

* A1-A5 ops fixes (workflow branches, version 0.1.0, audit fixes, zod 4, Anthropic SDK 1.x) + serve command ([4896471](https://github.com/princessesnugglebunny-spec/forgelite/commit/4896471235bb004cd2af8e23d6385d6562136ccc))
* **commands:** phase 6 — human-approved promotion (lexicon suggest, capability add) ([a1d3b94](https://github.com/princessesnugglebunny-spec/forgelite/commit/a1d3b94b145e8d38bcefe9a835c6e24ad7934d4b))
* ForgeLite merged edition — smallmodel ports, P2 vendoring (Marrow/BoneScript/RAG/bench/packs), API, assets, docs ([a16301f](https://github.com/princessesnugglebunny-spec/forgelite/commit/a16301fb7209d4b239a9bbcaaebf67c1963dfbf3))
* **lsp:** phase 4 — opt-in LSP-first code intelligence (allowlisted servers, JSON-RPC client, lsp tool) ([af5bb2e](https://github.com/princessesnugglebunny-spec/forgelite/commit/af5bb2e12b5a12b464af41478acb3a46fa551248))
* magic 2/5/7/12a — doctor --pair ranking, run_bash bubblewrap sandbox, KV cache-reuse in serve, git pre-commit gate ([3f8a4f3](https://github.com/princessesnugglebunny-spec/forgelite/commit/3f8a4f34658267af3104fa5a050f66242b7e7014))
* magic 3 + docs — eval --mine (history-mined tasks), README for all new commands ([a22f387](https://github.com/princessesnugglebunny-spec/forgelite/commit/a22f387cacddec8d7529d635c24fdded26cf00c1))
* magic 4/8 — repair telemetry aggregator + spec command (Task IR to SPEC.md) ([5d34de6](https://github.com/princessesnugglebunny-spec/forgelite/commit/5d34de6463c540cf187c725afcb27d85fdf62e0e))
* magic 6/10 — ask (cited codebase Q&A) + watch (foreground check/fix loop) ([f6b37af](https://github.com/princessesnugglebunny-spec/forgelite/commit/f6b37af78c2b2b2d575bd7304335a8500f37a750))
* magic 9/11/12b — council + review commands, optional embedding re-rank for ask ([0708b9e](https://github.com/princessesnugglebunny-spec/forgelite/commit/0708b9e8a84955c3059743bd209cdf1db4b4bab1))
* **permissions:** phase 3 — blast-radius tiers (0 read / 1 local write / 2 destructive-external), tier-2 never auto-approved ([cec1763](https://github.com/princessesnugglebunny-spec/forgelite/commit/cec1763fd8a0abd788b6ce791ef669f23b7dbbd6))
* **smallmodel:** phase 1 — offline lexicon grounding, intent pre-flight gate, Task IR ([b06ac2c](https://github.com/princessesnugglebunny-spec/forgelite/commit/b06ac2cc8db9f0d6f5bfd6c69238c7fe5c620bcb))
* **smallmodel:** phase 2 — capability index + turn-1 context bundling (project, tree, lexicon, capabilities) ([0a7d87e](https://github.com/princessesnugglebunny-spec/forgelite/commit/0a7d87e9fb7cf48185484de50ee254bc6a61f7f4))
* **smallmodel:** port smallcode hardening (profiles, routing, budget, trust, dedup, quality, early-stop, evidence, contracts, hybrid search, patch, liquid parser, thinking, env compat) ([c54d376](https://github.com/princessesnugglebunny-spec/forgelite/commit/c54d37631fa419b51f8a8837b310098f1e197fc4))

## Changelog

## Unreleased — ForgeLite merged edition

ForgeLite is a merged product: the ForgeLite terminal agent (TUI + web UI,
plan/fix/rewind workflow, 14+ providers incl. llama.cpp) combined with a
small-model hardening layer ported from the predecessor agent (context budget engine,
two-stage tool routing, forgiving multi-format tool-call parsing, patch-first
editing with semantic merge, model profiles, contracts, hybrid search,
evidence memory, MarrowScript cognition runtime, BoneScript tools, RAG
indexer, benchmark harness).

Pre-merge release history is preserved on the `rebrand/original` branch.
