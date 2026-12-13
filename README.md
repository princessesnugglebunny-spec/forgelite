<h1 align="center">ForgeLite — local-first coding agent for small models</h1>

<p align="center">
  <strong>An open-source alternative to Claude Code, Cursor and GitHub Copilot.</strong><br>
  It plans, edits, runs and tests code. Use any model: Claude, GPT, Gemini, DeepSeek,<br>
  or run it 100% offline with Ollama, LM Studio, llama.cpp or vLLM.
</p>

<p align="center">
  <a href="https://www.npmjs.com/package/forgelite"><img src="https://img.shields.io/npm/v/forgelite" alt="forgelite npm version"></a>
  <a href="https://nodejs.org"><img src="https://img.shields.io/badge/node-%3E%3D18-brightgreen" alt="requires Node 18 or newer"></a>
  <img src="https://img.shields.io/badge/providers-14%2B-8A2BE2" alt="14+ LLM providers">
  <img src="https://img.shields.io/badge/llama.cpp-native-7c3aed" alt="llama.cpp native">
</p>

<p align="center"><em>Local-first coding agent for small models — llama.cpp-native, works offline.</em></p>

## Why ForgeLite?

- **Free and open source.** No account, subscription or paid tier. You only pay your model provider — or nothing with a local model.
- **Any LLM, one CLI.** 14+ providers, switchable mid-session with `/provider`.
- **Private by default.** With a local model your code never leaves `localhost`. No telemetry.
- **Built for small local models.** ForgeLite merges a polished terminal agent with a hardening layer for 8B–35B models on consumer hardware: budgeted context, forgiving tool-call parsing, patch-first editing, and a fix-until-green loop — so a model served from llama.cpp on your own GPU can actually finish tasks.

## Quick start

```bash
npm i -g forgelite
```

**Local, offline LLM (free):**

```bash
ollama pull qwen3-coder:30b
forgelite
```

**llama.cpp directly:**

```bash
llama-server -hf unsloth/Qwen3-Coder-30B-A3B-Instruct-GGUF:Q4_K_M \
  --alias qwen3-coder:a3b --host 127.0.0.1 --port 8080 -c 65536 --jinja
forgelite   # then /provider add llamacpp, model qwen3-coder:a3b
```

**Hosted model (keys you already have):**

```bash
forgelite provider add gemini
forgelite
```

Then ask it to do things:

```
> refactor the auth module to use async/await
> @src/server.ts add rate limiting to all POST routes
> why are my tests failing in utils/parser.ts
```

**Prefer a browser?** `forgelite web` opens a desktop-style chat UI with the same agent, sessions and permission rules. It only listens on `localhost` and needs a one-time key to connect.

> **Windows:** `npm i -g forgelite` (needs Node 18+), or run `install.ps1` from a checkout.

## Supported LLM providers

| Hosted (bring your own API key) | Local (free, offline) |
| :--- | :--- |
| Anthropic Claude · OpenAI GPT · Google Gemini · DeepSeek · Mistral · Groq · Cerebras · xAI Grok · OpenRouter · Together | Ollama · LM Studio · llama.cpp · vLLM |

Tool calling is what makes an agent usable. `qwen3-coder` and `devstral` are trained for it; ForgeLite additionally repairs malformed tool calls (near-miss names, renamed fields, stringified numbers, Liquid/Hermes/fenced formats) instead of burning a turn on them.

## Features

- **Plan mode.** `/plan` researches your code read-only and proposes a plan. Nothing is written until you approve it.
- **Fix until green.** `forgelite fix` runs your tests, fixes what fails and repeats until they pass. Attempts that don't help are rolled back.
- **Definition-of-Done contracts.** `contract_create` declares testable assertions up front; the agent cannot finish while any are pending — each must be verified with evidence.
- **Turn receipts.** Each turn ends with a coloured diffstat and the test result, plus a running total of changes.
- **Rewind and checkpoints.** Undo the agent's file changes and the conversation together.
- **Mid-turn steering.** Type corrections while the agent runs; it picks them up on its next step.
- **Subagents, MCP and hooks.** Delegate searches, connect external tools over MCP, run shell hooks on tool events.
- **Headless mode for CI.** `forgelite -p "prompt"` scripts it, pipes in `git diff`, or runs in CI/CD.
- **Lint-free permissions.** Every file write and shell command asks first (configurable), files are confined to the working directory, and a read-before-write guard stops stale edits.

### Small-model hardening (automatic for local models)

Detected per model and applied only where they help (disable any via `~/.forgelite/config.json` → `smallmodel`, or `FORGELITE_*` env vars):

- **Context budget engine** — tool results capped head+tail, old results shed as the window fills, auto-compaction between turns.
- **Two-stage tool routing** — on small windows only the tools for the request's category are advertised (read/search/write/run/plan), with a core-only set under 8k context.
- **Forgiving tool-call parser** — native calls plus Liquid (`<|tool_call_start|>…`), Hermes `<tool_call>`, fenced JSON, and bare JSON salvaged from prose; reasoning-content fallback when visible content is empty.
- **Patch-first editing** — exact search-and-replace first, semantic merge when the file moved since the model read it.
- **Model profiles + thinking budgets** — per-family context/tool-format defaults and caps on hidden reasoning so small windows aren't spent thinking.
- **Guards** — read-before-write with staleness stamps, per-tool trust decay, read-only call dedup, quality monitor, read/read-loop and patch-spiral early-stop.
- **Evidence memory** — each run folds into a searchable evidence log (`.forgelite/evidence.jsonl`); later sessions are reminded of past failures that match the new request.
- **Bootstrap + knowledge + skills** — project runtime/test command auto-detected into the prompt; keyword-matched knowledge notes and skills (`.forgelite/skills/`, `.agents/skills/`, `.claude/skills/`, plus bundled packs) listed for the model.
- **Lexicon grounding** — `lexicon.json` defines domain terms with `means`, `does_not_mean` and `signals`; only terms matched in your request are injected, and a scoped sense conflict is surfaced before the model is called.
- **Intent pre-flight** — vague verbs with no target ("fix it") and lexicon ties produce 2–3 bounded questions; in headless mode set `FORGELITE_STRICT_INTENT=1` to refuse instead of proceeding. Shorthand macros (`!strict`, `@scope:auth`, `/no-deps`, from `macros.json`) expand into explicit constraints.
- **Capability index** — `capabilities.json` lists skills/scripts/LSPs/MCPs with triggers (extensions, repo markers, keywords); matched entries are bundled into the first turn. Add one with `forgelite capability add <name> --kind skill --keywords a,b`.
- **Contracts, quality and early-stop** — `contract_create` declares a Definition-of-Done the agent cannot finish past unverified; quality monitor, trust decay, read/patch-loop detection and evidence memory (` .forgelite/evidence.jsonl`) run alongside. `forgelite lexicon suggest` proposes lexicon refinements from recorded failures (it never writes them).
- **LSP-first intelligence (opt-in)** — when a language server is installed, the `lsp` tool answers definition/references/diagnostics/hover/symbols with compiler truth. Enable with `"lsp": { "enabled": true }` in config or `FORGELITE_LSP=1`.
- **Hybrid search** — `hybrid_search` answers "where is the code that does X" offline (exact + BM25/vector ranking), no downloads.
- **Optional extras** — MarrowScript cognition runtime (`packages/marrow-cognition/`), BoneScript `bone_compile`/`bone_check` tools (optional `bonescript-compiler` dep), RAG indexer (`npm run rag:index`), persistent shell sessions (`FORGELITE_SHELL_PERSIST=1`).

Migrating from SmallCode? `SMALLCODE_*` env vars, `.env` keys and `smallcode.toml` are still read (deprecated aliases, one release).

<details>
<summary><strong>Slash commands</strong></summary>

`/plan` · `/models` · `/provider` · `/agents` · `/mcp` · `/permissions` · `/rewind` ·
`/sessions` · `/memory` · `/context` · `/compact` · `/cost` · `/review` · `/init` ·
`/export` · `/copy` · `/settings` · `/vim` · `/new` · `/clear`
</details>

## Pick a local model for your GPU

| VRAM | Model | Size |
| :--- | :--- | :--- |
| < 4 GB | `qwen2.5-coder:3b` | 1.9 GB |
| 8 GB | `qwen2.5-coder:7b` | 4.7 GB |
| 12–16 GB | `qwen2.5-coder:14b` | 9.0 GB |
| 24 GB+ | `qwen3-coder:30b` ⭐ | 18.6 GB |

Apple Silicon works well, since unified memory counts as VRAM. Give the agent at least 32k (ideally 64k) of context: `llama-server -c 65536 --jinja`, or `OLLAMA_CONTEXT_LENGTH=64000 ollama serve`.

## Library use

```ts
import { ForgeLite } from 'forgelite'

const agent = new ForgeLite({ model: 'qwen3-coder:a3b', baseUrl: 'http://127.0.0.1:8080/v1' })
agent.on('tool_start', ({ tool }) => console.log('→', tool))
const result = await agent.run('fix the failing test in parser.ts')
console.log(result.success, result.filesEdited, result.tokens)
```

## Benchmarks / evals

```bash
npm run bench:smoke     # 5 trivial tasks against a local model
npm run bench:polyglot  # 19 multi-language tasks
npm run bench:tools     # 10 multi-step tool-use tasks
npm run bench:diff -- bench/baselines/main bench/baselines/feature
npm run eval            # scenario eval harness (eval/)
forgelite eval --mine   # replay fix commits from your own history as tasks
forgelite eval --pair   # rank model pairings (pass rate, tokens, time, repairs)
```

## More commands

```bash
forgelite serve <model>       # start llama-server tuned for this machine, then the agent
forgelite ask "where is X?"    # codebase Q&A with file:line citations (optional embedding re-rank)
forgelite watch               # re-run the check on every change; fix failures automatically
forgelite spec "<request>"     # compile the request into SPEC.md (scope, lexicon, verification)
forgelite council             # multi-role review of the diff (critic, red-team, qa-tester)
forgelite review [--commit]    # one-pass review + proposed commit message
forgelite repairs             # which tool-call repairs fire per model
forgelite hook install        # git pre-commit gate (typecheck + size by default)
```

`forgelite serve` also enables llama.cpp KV cache reuse (`--cache-reuse`) by default. `run_bash` can run inside bubblewrap when enabled (`"sandbox": { "enabled": true }` in config, or `FORGELITE_SANDBOX=1`) — project writable, system read-only, network off unless `allowNetwork`. Set `FORGELITE_EMBED_MODEL` to an embedding model served by llama.cpp to improve `ask` retrieval.

## FAQ

<details>
<summary><strong>Is ForgeLite free?</strong></summary>

Yes. No subscription or paid tier. You only pay your model provider, or nothing if you run a local model.
</details>

<details>
<summary><strong>Does it work offline?</strong></summary>

Yes. With Ollama, LM Studio, llama.cpp or vLLM everything stays on your machine — air-gapped work, code under NDA, or a flight with no wifi.
</details>

<details>
<summary><strong>Can it break my repo?</strong></summary>

Every write and shell command asks for approval first, file tools are confined to the working directory, edits require a prior read (with staleness detection), and `/rewind` restores both files and conversation.
</details>

<details>
<summary><strong>Do I need a GPU?</strong></summary>

No. Any laptop works with a hosted provider. For local models a GPU helps: `qwen2.5-coder:3b` runs on a CPU, but slowly.
</details>
