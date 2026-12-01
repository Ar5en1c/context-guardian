# Context Guardian

[![CI](https://github.com/Ar5en1c/context-guardian/actions/workflows/ci.yml/badge.svg)](https://github.com/Ar5en1c/context-guardian/actions/workflows/ci.yml)

MCP server that indexes code, logs and configs locally and gives coding agents search tools, so they can pull the pieces they need instead of reading a whole dump.

Version 0.4.0 adds three things for working on a real project:

- `sync_workspace` indexes a folder once, then only re-reads the files that were added, edited or deleted. It follows git, skips what `.gitignore` hides and redacts secrets before they reach the index.
- `search_pack` answers a question in one call. It returns the best evidence packed into a token budget you set, with `file:startLine-endLine` citations and a count of the tokens it saved against reading the whole files.
- `context-guardian doctor` checks your setup and prints the MCP config to paste into your client.

It works with MCP clients such as Claude Code, Cursor, Aider, Cline and Factory Droid. It can also run as an experimental proxy for agents that call the OpenAI or Anthropic APIs directly.

## How search works

1. The agent indexes content with `sync_workspace`, `index_content` or `repo_import`.
2. Context Guardian chunks it and labels each chunk (code, log, error, config and so on) with fast heuristics.
3. Queries run BM25 over the chunk text and file path. If an embedding model is configured, its ranking is merged with BM25 by reciprocal rank fusion. An optional reranker can reorder the top results.
4. The agent gets back ranked chunks or a ranked file list.

No generative model runs when the agent searches. A small local model is only used for two optional features, both off by default and both cached: short file summaries written at index time, and query expansion.

With nothing installed, you get fast BM25 search (`lite` mode is the default for `stdio`). Pass `--backend ollama` if you explicitly want `nomic-embed-text` embeddings.

## Quick Start (MCP Mode)

```bash
# Zero-config start
npx context-guardian-mcp

# Local stdio mode: the command your agent's config launches (Claude Code, Cursor, Codex, .mcp.json)
npx context-guardian-mcp stdio

# Add to your agent's MCP config:
#   URL: http://localhost:9120/mcp
```

The zero-config command starts the MCP server over **HTTP** on `http://localhost:9120/mcp`.

**`mcp` is HTTP, `stdio` is stdio.** If your client spawns the server itself (a `command` plus `args` entry in `.mcp.json` or `claude mcp add`), the command must be `context-guardian stdio`. Pointing such a client at `context-guardian mcp` makes it wait for a stdio handshake that never comes and it times out after about 30 seconds. The HTTP server prints a warning when it notices stdin is not a terminal.

`stdio` defaults to `lite` (BM25 only) so spawned clients start fast and never trigger an unexpected Ollama model download. Pass `--backend ollama` if you want `nomic-embed-text` embeddings when Ollama is running at `http://localhost:11434`.

To check your setup and get the config for your client, run:

```bash
npx context-guardian-mcp doctor
```

Then ask your agent to call `sync_workspace` once and `search_pack` for each question.

## Keeping the index current: sync_workspace

```
sync_workspace { path?, full?, cacheDir? }
```

`cacheDir` moves the sync state (and the embedding cache) out of `<path>/.context-guardian`. Use it for read-only checkouts and for repos you do not want to touch. It must be a new or empty folder, or an existing context-guardian cache; system folders are refused.

The first call indexes the project. Later calls compare the folder with what was indexed and touch only the difference.

- Files come from `git ls-files`, so `.gitignore`, `.git/info/exclude` and your global ignore file all apply. Outside a git repo the folder is walked and `.gitignore` files are read directly.
- A file is re-read when its size or modified time changed, when `git diff` says it moved since the last synced commit, or when it was saved in the same moment as the last sync. Re-read files are hashed. If the bytes are the same, the index is kept.
- Deleted files are dropped from the index. Edited files replace their old chunks.
- Secrets are redacted before chunking. The built-in rules cover private key blocks, AWS, GitHub, Slack, Stripe, Google and npm tokens, JWTs, passwords in URLs and quoted `api_key = "..."` style assignments. If `gitleaks` is installed, every changed file is scanned with it as well. A redacted line keeps its line number, so citations still match the file on disk.
- `*.env`, `.env*` (except `.example`/`.sample`/`.template`), `.envrc`, private keys, `.npmrc`, `.kube/config`, `.docker/config.json`, `*.tfstate`, `*.tfvars`, shell histories, `credentials.json` and similar files are never indexed. Lockfiles, minified bundles, binaries and files over 512 KB are skipped too.
- State lives in `.context-guardian/` (it writes its own `.gitignore`, so your `git status` stays clean). It holds a manifest and a cache of chunk embeddings, so a new session loads an unchanged project without calling the embedder again. The manifest stores the redacted text of lines that held a secret, never the secret.

The same thing is available from a shell, handy in a git hook:

```bash
context-guardian sync            # index or update the current folder
context-guardian sync --full     # rebuild everything
context-guardian sync --json
```

Measured on an Apple M1 (16 GB, Node 25) with Gitleaks 8.30.1 installed. Each repository was cloned to a temp folder first, search was BM25 only, and every figure is wall clock for the whole call:

| | context-guardian (157 files, 918 chunks) | hono (577 files, 2,975 chunks) |
|---|---|---|
| First sync, built-in rules only | 331 ms | 904 ms |
| First sync, with Gitleaks | 638 ms | 1,682 ms |
| Nothing changed, settled (median) | 36.5 ms (built-in) / 36.5 ms (Gitleaks) | 51.4 ms (built-in, immediate) / 39.1 ms (Gitleaks, settled) |
| One file edited, with Gitleaks (median) | 72 ms | 73 ms |
| One file edited, built-in rules only (median) | 40 ms | 45 ms |
| Ten files edited, with Gitleaks (median) | 149 ms | 106 ms |
| New session, index loaded from saved state | 301 ms | 802 ms |
| Forced full re-index, with Gitleaks | 559 ms | 1,511 ms |

An edit costs about 30 ms more with Gitleaks, which starts one process per sync. Full tables and the method are in [benchmark/sync-pack/results/RESULTS.md](benchmark/sync-pack/results/RESULTS.md).

## One call instead of a round of file reads: search_pack

```
search_pack { query, maxTokens?, pathPrefix?, includeSymbols?, path?, autoSync?, cacheDir?, fillBudget? }
```

| Argument | Meaning |
|---|---|
| `query` | What you are looking for, in plain words or identifiers |
| `maxTokens` | Hard ceiling for the whole reply, from 200 to 100,000. Default 4,000 |
| `pathPrefix` | Only files whose path starts with this, for example `src/auth` |
| `includeSymbols` | Label each block with its function or class and add a symbol outline of the symbols declared inside the cited lines |
| `path` | Folder to index and search when `sync_workspace` has not run in this session |
| `autoSync` | Re-sync before searching so edits are never missed. Default true; `false` searches the index as it is |
| `cacheDir` | With `path`: where to keep the sync state, outside the project if you want it untouched |
| `fillBudget` | Spend all of `maxTokens` on every candidate, the earlier behaviour. Default false |

What happens in the call:

1. If the store already knows its workspace (from `sync_workspace`, or `path` on this call), an incremental sync runs first. With nothing changed that is a stat pass: about 35 ms on a 3,000 chunk repo and about 110 ms on 49,000 chunks. A sync that finished less than 500 ms ago is not repeated.
2. Search runs BM25 over chunk text and file path. With an embedder it is fused with embedding similarity by reciprocal rank fusion, and a reranker can reorder the head if you configured one. Before ranking, scores are adjusted by a small policy: test files (`*.test.*`, `*.spec.*`, `__tests__/`, `test/`, `tests/`, `fixtures/`) count 0.35x and markdown or `docs/` files count 0.45x unless the query mentions tests (`test`, `spec`, `mock`, `fixture`, `vitest`, `jest`, `assert`) or docs (`doc`, `readme`, `markdown`, `guide`, `changelog`); a chunk that declares a symbol the query names (`export function`, `class`, `const`, `type`, `def`, `func`, `struct` and so on) counts 1.35x.
3. A query that is only identifiers (`verifyFrameChain`, `where is DRAIN_CANDIDATE_LIMIT defined`) is a symbol lookup. The pack holds the definition plus up to three non-test call sites trimmed to the lines around the use, usually 400 to 1,000 tokens. If the name is not in the index the normal path runs.
4. Ranked chunks are checked against the line ranges already chosen. Overlaps are cut away, and touching ranges in the same file are merged into one block. No line appears twice. One file contributes at most four blocks.
5. Blocks are packed in rank order. After the first three, a block scoring under half of the best BM25 score is skipped, so a precise question gets a short pack. `maxTokens` stays a hard ceiling. A block that does not fit whole is shortened at a blank line or a declaration, never in the middle of a line.
6. Chunks from `sync_workspace` are cut at function, class and heading starts (through ast-grep for JavaScript and TypeScript, simple patterns for Python, Go, Rust and others), so most blocks are whole units.

The reply is plain text. Each block starts with its citation, and the last line is the telemetry:

```
search_pack "set cors allow origin headers and answer preflight requests" bm25
=== src/middleware/cors/index.ts:24-100 (function cors) ===
/**
 * CORS Middleware for Hono.
 ...
 */
export const cors = (options?: CORSOptions): MiddlewareHandler => {
  const opts = {
  ...
--- symbols ---
src/middleware/cors/index.ts: function cors@63
[pack] citations=1 tokensReturned=859 fullFileTokens=1344 tokensSaved=485 savingsPct=36.1 maxTokens=900
```

`tokensReturned` is counted on the rendered reply (telemetry line included) and never exceeds `maxTokens`. `fullFileTokens` is what it would cost to read each cited file in full. `tokensSaved` and `savingsPct` compare the two. That is a stand-in for the reads an agent would otherwise do. It is not a trace of a real agent session. For a tiny file the pack can cost more than the file, and then `tokensSaved` is 0. Tokens are counted with an OpenAI tokenizer, so counts for other models will differ a little.

Measured on the same two repositories, with 12 and 14 hand-written questions (BM25 only, so this is the floor for the default install). "Answer file cited" means one of the files that holds the answer appears in a citation:

| Budget | context-guardian | hono |
|---|---|---|
| 2,000 tokens: answer file cited | 7 of 12 | 12 of 14 |
| 4,000 tokens: answer file cited | 11 of 12 | 12 of 14 |
| 2,000 tokens: mean returned vs whole cited files | 1,957 vs 14,400 (86.4% less) | 1,937 vs 16,281 (88.1% less) |
| 4,000 tokens: mean returned vs whole cited files | 3,946 vs 27,209 (85.5% less) | 3,917 vs 34,747 (88.7% less) |
| Latency, 4,000 tokens (p50 / p95) | 4.9 / 5.6 ms | 5.7 / 9.4 ms |

For comparison, ranking whole files with the same search puts the answer file first for 3 of 12 and 7 of 14 questions. The questions are mine and the sets are small, so read this as a sanity check. BM25 ranks test files high when they share the query words, and a few questions (for example "decide whether a request is big enough to be rewritten by the proxy") miss the answer file entirely. The per-question table is in the results file.

## Doctor

```bash
context-guardian doctor          # human readable
context-guardian doctor --json
```

It checks Node, an in-memory SQLite round trip (sql.js), the session database with `PRAGMA integrity_check`, whether the workspace index is current, git, Ollama and the embedding model (it sends a real embed call and reports the vector size and time), the bundled ast-grep module, the `ast-grep` and `gitleaks` binaries, Repomix and whether the HTTP server is up. Each problem comes with the command that fixes it. It exits with 1 only when something is broken, and missing optional pieces are warnings.

It finishes with snippets you can paste: `claude mcp add` for Claude Code (from npm and from a local checkout), a `.mcp.json` and a Cursor `mcp.json` for stdio, and the HTTP mode setup.

## Search configuration

Settings live under `retrieval` in `guardian.config.json` (create one with `context-guardian init`):

```json
{
  "retrieval": {
    "embedder": { "provider": "auto" },
    "reranker": { "provider": "none" },
    "rrf_k": 60,
    "candidate_pool": 50,
    "index_summaries": false,
    "query_rewrite": false
  }
}
```

Embedder providers:

| `provider` | What it does |
|---|---|
| `auto` (default) | Uses `local_llm.embed_model` through the local backend when it's up, otherwise BM25 only |
| `none` | BM25 only |
| `ollama` | Ollama `/api/embed` |
| `openai-compatible` | Any `/v1/embeddings` endpoint: LM Studio, llama.cpp server, vLLM, TEI |
| `transformers` | Local ONNX model through transformers.js. Needs `npm install @huggingface/transformers`. Model downloads stay off unless you set `allow_download: true` |

Query and document prompts for nomic-embed-text, EmbeddingGemma and Qwen3-Embedding are applied automatically. You can override them with `query_prefix` and `document_prefix`. `dimensions` truncates Matryoshka embeddings, for example to 256.

Example with a local ONNX model:

```json
{
  "retrieval": {
    "embedder": {
      "provider": "transformers",
      "model": "onnx-community/embeddinggemma-300m-ONNX",
      "dtype": "q8",
      "allow_download": true
    }
  }
}
```

The reranker talks to any `/rerank` endpoint in the shape llama.cpp server, vLLM, Jina and Cohere use. It's meant for Qwen3-Reranker-0.6B:

```json
{
  "retrieval": {
    "reranker": { "provider": "http", "endpoint": "http://localhost:8080/v1", "model": "Qwen3-Reranker-0.6B", "top_n": 20 }
  }
}
```

`index_summaries` and `query_rewrite` use the chat model from `local_llm`. Summaries are cached by file content in `.context-guardian/file-summaries.json`, and query expansion only adds terms to the original query.

The embedder and reranker options have no public quality or latency numbers yet. See [docs/BENCHMARK-PLAN.md](docs/BENCHMARK-PLAN.md) for how they'll be measured.

## Local Backends

The local backend supplies the default embedder and the optional chat model. Ollama is the default:

```bash
context-guardian setup
context-guardian mcp
```

An OpenAI-compatible endpoint such as LM Studio, llama.cpp server or vLLM works too:

```bash
context-guardian mcp \
  --backend openai-compatible \
  --endpoint http://localhost:1234/v1 \
  --model qwen3.5-4b \
  --embed-model nomic-embed-text
```

To skip the local backend entirely:

```bash
context-guardian mcp --backend lite
```

## Connecting Your Agent

### Factory Droid
```bash
droid mcp add context-guardian http://localhost:9120/mcp --type http
```

### Claude Code / Cursor / Cline
Add to your MCP settings using either stdio or HTTP.

Stdio:
```json
{
  "mcpServers": {
    "context-guardian": {
      "command": "npx",
      "args": ["context-guardian-mcp", "stdio"]
    }
  }
}
```

HTTP:
```json
{
  "mcpServers": {
    "context-guardian": {
      "url": "http://localhost:9120/mcp"
    }
  }
}
```

## Quick Start (Proxy Mode, experimental)

```bash
# Start the proxy
context-guardian start

# Point your agent to the proxy instead of OpenAI/Anthropic:
export OPENAI_BASE_URL=http://localhost:9119/v1
```

The proxy intercepts requests above the token threshold, rewrites them with RAG tools, runs a multi-round tool loop with the cloud, and returns the final response. Requests below the threshold pass through unchanged. The rewrite step uses the same model-free search as MCP mode. For architecture and caveats, see [docs/proxy-mode.md](docs/proxy-mode.md).

## Requirements

- Node.js 20+
- Optional: Ollama with `nomic-embed-text`, or any OpenAI-compatible `/v1/embeddings` endpoint, for embeddings
- Optional: a chat model such as `qwen3.5:4b` for index-time summaries and query expansion
- Optional: `@huggingface/transformers` for in-process ONNX embeddings

## MCP Tools Exposed

| Tool | Description |
|------|-------------|
| `index_content` | Index raw text (code, logs, configs) into the local store |
| `search` | Ranked search over everything indexed: BM25, plus embeddings and a reranker when configured. Returns passages or a ranked file list |
| `grep` | Regex search across all indexed content with context lines |
| `log_search` | Search logs and errors by query, ranked with BM25 |
| `file_read` | Read a specific indexed file or path |
| `summary` | Extractive overview of indexed content by topic, plus stored file summaries if enabled |
| `repo_map` | Structural map of indexed repository (key files + symbols) |
| `file_tree` | Compact file tree with coverage summary |
| `symbol_find` | Find functions/classes/interfaces across indexed code |
| `git_diff` | Inspect git changes (working/staged/all scope) |
| `test_failures` | Summarize failing tests from logs or run project tests |
| `run_checks` | Run lint/typecheck/test/build validation |
| `repo_import` | Import a local or remote repository via Repomix, preserve per-file paths, and optionally run advisory local secret scanning with Gitleaks |
| `sync_workspace` | Index a local project and keep it current. Only added, changed and deleted files are re-read. Respects `.gitignore` and redacts secrets |
| `search_pack` | Hybrid search packed into a token budget, with line-exact citations and tokens-saved telemetry |

`repo_import` and `sync_workspace` are exposed in MCP mode. In proxy mode they remain opt-in through `config.tools` and `tool_policy.allowed_execute_tools` because they can access local paths. `search_pack` replies are returned as built, without the lite mode footer, so the token ceiling holds.

For local imports, `repo_import` can also run an advisory secret scan. Repomix packs the repo and reports its own suspicious-file summary. If `gitleaks` is installed, it scans the local working tree for hardcoded secrets as well. Without it, you get the Repomix summary only. Remote imports skip the advisory scan because there's no local checkout to inspect.

## Benchmarking

Two benchmarks live in this repo. Both ran on 2026-12-01 at version 0.4.0 on an Apple M1 with 16 GB of RAM.

`npm run bench:sync` measures `sync_workspace` and `search_pack` on cloned repositories. Its numbers are in the sections above, and the full tables are in [benchmark/sync-pack/results/RESULTS.md](benchmark/sync-pack/results/RESULTS.md). The questions are in [benchmark/sync-pack/queries.ts](benchmark/sync-pack/queries.ts). Run it on your own repo with `npm run bench:sync -- --repo name=/path/to/repo` after adding questions for it.

### Real agent runs against plain grep and Read

I ran Claude Haiku through Claude Code on 10 hard questions (5 on a 49,000 chunk app repo, 5 on hono at 2,975 chunks). Each question ran twice per setup, so every row is the mean of 10 runs. The agent got Read, Grep and Glob. The two search_pack setups also got `sync_workspace` and `search_pack` and were told to use them first. "Before" is the 0.4.0 build, "after" is this branch. All runs were BM25 only. Gold files and needle lines were picked by hand with `rg` before looking at any tool output. Tool-result tokens are counted with the OpenAI-family tokenizer.

| Repo | Setup | Turns | Tool-result tokens | Cost | Wall | Gold files named |
|---|---|---|---|---|---|---|
| App repo | grep and Read | 9.0 | 10,807 | $0.0097 | 18.4 s | 1.00 |
| App repo | search_pack before | 6.9 | 5,720 | $0.0074 | 34.8 s | 1.00 |
| App repo | search_pack after | 6.4 | 5,911 | $0.0072 | 33.2 s | 1.00 |
| hono | grep and Read | 4.0 | 2,682 | $0.0045 | 8.2 s | 0.90 |
| hono | search_pack before | 5.3 | 4,415 | $0.0058 | 9.7 s | 0.87 |
| hono | search_pack after | 5.1 | 2,950 | $0.0055 | 9.8 s | 0.95 |

What this says: on the large repo it still wins clearly (about 45% fewer tool-result tokens and 26% lower cost than grep and Read), but the change did not move that number. On hono the pack shrank from about 3,800 to about 2,500 tokens and the total tool-result tokens dropped by a third, which gets it to near parity on tokens. It still costs about 20% more than grep and Read there and takes about one more turn, because the agent spends a turn loading the tool, one on `sync_workspace` and one on the search. It does not beat grep on a small clean repo.

Limits: one cheap model, 20 runs per setup, and gold labels I wrote myself. A single run flipping changes a coverage mean by 0.05 to 0.10. Wall time on the large repo includes the first index of 49,000 chunks.

Static check without an agent, same 10 questions plus 4 exact-symbol lookups (`npm run bench:sync` style, BM25, 4,000 token budget):

| | Before | After |
|---|---|---|
| Mean tokens returned, app repo | 3,940 | 3,677 |
| Mean tokens returned, hono | 3,911 | 2,557 |
| Test-file citations (of 111) | 35 | 0 |
| Doc citations (of 111) | 18 | 0 |
| Exact-symbol lookups, tokens returned | 3,896 to 3,953 | 414 to 513 |
| Exact-symbol lookups, definition found | 4 of 4 | 4 of 4 |

Still weak: a prose question with no identifier in it, such as how the Greenhouse aggregator detects duplicates, can still miss the shared helper file, because BM25 only counts words. The same question asked with `upsertJobSmart` in it finds the definition and call sites in about 770 tokens. The relevance cutoff (0.5) was picked on these 10 questions, and recall started to fall near 0.65, so treat it as tuned on a small set.

Method, scripts and the raw per-run results are in [benchmark/agent-ab](benchmark/agent-ab).

`npm run bench:oss` (or `bench:oss:quick`, which runs 3 scenarios once) is a synthetic mixed-context benchmark. Treat it as a smoke test. It says little about search quality, for these reasons:

- Its "full mode" arm uses a deterministic stand-in instead of a real model, so full and lite mode score the same.
- The scenarios are generated in this repo.
- Its Serena arm needs a running Serena server and was skipped.

What the full run (12 scenarios, 5 repeats) measured:

- Mean token reduction on the large and huge scenarios: 97.2% (95% CI 96.8% to 97.6%).
- Evidence still surfaced compared with the raw context: 0.0 points of difference.
- Lite mode against flat keyword retrieval on the 6 scenarios where it should help: 4.8 points more hits (CI 1.9 to 7.7). The benchmark's bar for "meaningful advantage" is 10 points, so the full mode claim failed it.
- Small and focused prompts were passed through untouched, and large ones were intercepted, in every scenario.
- The latency claim (under 3x the raw path) failed again: 382x on this run. The raw path in this benchmark is a regex over a string, so the ratio says more about how cheap that baseline is than about the absolute time.

Results are in [benchmark/oss/results/RESULTS.md](benchmark/oss/results/RESULTS.md) and [benchmark/oss/results/quick/RESULTS.md](benchmark/oss/results/quick/RESULTS.md). The method is in [docs/benchmark-methodology.md](docs/benchmark-methodology.md).

Not measured yet: embedder and reranker quality, public issue datasets (MULocBench, SWE-bench Verified) and a real-agent token A/B. The plan for them is in [docs/BENCHMARK-PLAN.md](docs/BENCHMARK-PLAN.md). Until they run, this README makes no claims about embedders or about savings in a live agent session.

`bench:droid:internal` and `bench:realworld:internal` are internal experiments and aren't used for public claims.

## Related Tools

- [Serena](https://github.com/oraios/serena) works at the symbol level through language servers and supports editing and refactoring. Context Guardian searches mixed text (logs, configs, docs and code) and doesn't edit.
- [Repomix](https://github.com/yamadashy/repomix) packs a repository into one file. Context Guardian uses it inside `repo_import` and then indexes the result for search.

Notes on both are in [COMPETITIVE_ANALYSIS.md](COMPETITIVE_ANALYSIS.md). The plan for reusing existing open source pieces is in [OSS_ADOPTION_PLAN.md](OSS_ADOPTION_PLAN.md).

## CLI Commands

```bash
context-guardian                # Start MCP server on :9120
context-guardian start          # Start proxy server (port 9119)
context-guardian mcp            # MCP server over HTTP (port 9120). Not for spawned clients
context-guardian stdio          # MCP server over stdio. Use this in .mcp.json and claude mcp add
context-guardian import-repo    # Import a local or remote repository via Repomix, then preview it
context-guardian sync           # Index or update the current folder (only changes are re-read)
context-guardian doctor         # Check the setup and print MCP config snippets
context-guardian setup          # Check backend and pull Ollama models when possible
context-guardian init           # Generate default config file
context-guardian sessions       # List recent proxy sessions
context-guardian compact        # Manual session compaction
context-guardian eval --prompt  # A/B evaluation of a prompt
context-guardian dry-run --file # Preview rewrite without cloud call
context-guardian check          # Verify Ollama + model availability
```

## Configuration

Create `guardian.config.json` with `context-guardian init`, or pass CLI flags:

```bash
context-guardian start \
  --port 9119 \
  --threshold 8000 \      # tokens above this trigger interception
  --budget 4000 \         # max tokens in rewritten request
  --backend ollama \
  --model qwen3.5:4b \
  --endpoint http://localhost:11434 \
  --embed-model nomic-embed-text
```

## Architecture

```
Agent (Claude Code, Cursor, Aider...)
  │
  ├─[MCP mode]─→ Context Guardian MCP server
  │               sync_workspace: git ls-files → stat and hash diff → redact secrets → line-exact chunks
  │               index: chunk → heuristic labels → embeddings (optional)
  │               query: BM25 ⊕ embeddings (RRF) → reranker (optional)
  │               search_pack: dedupe line ranges → pack into maxTokens → citations and savings
  │
  └─[Proxy mode]→ Context Guardian proxy ──→ Cloud API (OpenAI/Anthropic)
                   intercept → rewrite → tool loop → response
```

Everything runs locally: chunking, labels, BM25, optional embeddings and cosine search, entity extraction, and session memory in SQLite (sql.js). The proxy also handles OpenAI and Anthropic request formats, a tool loop of up to 10 rounds, SSE streaming and compaction of the tool loop context.

## License

MIT

## Author

Kuldeep Singh, [LinkedIn](https://www.linkedin.com/in/kuldeep-5ingh/)
