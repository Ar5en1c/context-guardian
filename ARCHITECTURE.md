# Context Guardian Architecture

Context Guardian sits between coding agents (Claude Code, Cursor, Aider, Factory Droid) and the code they work on. It indexes content locally and answers search calls, so the agent pulls the few passages it needs instead of reading whole files. It can also run as an experimental HTTP proxy in front of the OpenAI and Anthropic APIs.

## Two modes

### MCP server mode

The agent connects over stdio (`context-guardian stdio`) or HTTP (`context-guardian mcp`, port 9120, `POST /mcp`). Both transports share one service, `src/mcp/service.ts`, which owns the in-memory store and exposes 15 tools: `index_content`, `search`, `grep`, `log_search`, `file_read`, `summary`, `repo_map`, `file_tree`, `symbol_find`, `git_diff`, `test_failures`, `run_checks`, `repo_import`, `sync_workspace` and `search_pack`.

A typical coding session needs two of them. `sync_workspace` indexes the project and later refreshes only what changed. `search_pack` answers a question with cited evidence inside a token budget.

### Proxy mode (experimental)

The agent points its OpenAI or Anthropic base URL at `context-guardian start`. Requests under the token threshold pass through. Larger ones are chunked and indexed locally, rewritten to carry a tool plan instead of the raw dump, and run through a tool loop of up to 10 rounds against the cloud model. The final answer is streamed back. Details are in [docs/proxy-mode.md](docs/proxy-mode.md).

## Source layout

| Folder | Role |
|---|---|
| `src/mcp/` | MCP service, HTTP transport (Hono) and stdio transport |
| `src/proxy/` | Proxy server, request interception, rewriting, task profiling, compaction, provider adapters |
| `src/tools/` | One file per tool. Each registers itself in `registry.ts`, and `register-all.ts` imports them |
| `src/retrieval/` | BM25, reciprocal rank fusion, hybrid search, embedders, reranker, `pack.ts` (token-budgeted packing) |
| `src/workspace/` | Incremental sync: git snapshot, ignore rules, secret redaction, line-exact chunker, embedding cache, `sync.ts` |
| `src/index/` | In-memory `VectorStore` (BM25 plus dense vectors), legacy text chunker, session database (sql.js) |
| `src/local-llm/` | Ollama and OpenAI-compatible adapters, lite mode, heuristic classification |
| `src/security/` | Gitleaks provider used by `repo_import` |
| `src/pack/` | Repomix provider used by `repo_import` |
| `src/symbols/` | Symbol extraction for `symbol_find` and `repo_map` (ast-grep, regex fallback) |
| `src/doctor.ts` | The `doctor` command |

## Search path

Queries are deterministic. No generative model runs when an agent searches.

1. BM25 over `source path + chunk text`, with a tokenizer that splits camelCase and snake_case.
2. If an embedder is configured, dense cosine search over chunk vectors. Both rankings are fused with reciprocal rank fusion (`rrf_k` 60 by default).
3. An optional reranker reorders the head of the fused list.
4. `search` returns chunks or a ranked file list. `search_pack` goes further, see below.

The store (`src/index/store.ts`) keeps entries in an array with a BM25 index beside it. Removing a source leaves an empty slot so document ids stay aligned, and the store compacts itself once most slots are empty.

## sync_workspace

`src/workspace/sync.ts` turns a folder into store entries and keeps them current.

1. Candidate files come from `git ls-files --cached --others --exclude-standard`, which applies every ignore rule git knows. Outside a repository, `walkWorkspace` reads `.gitignore` files with the matcher in `ignore.ts`.
2. Every candidate is `lstat`ed. A file is read only when its size or mtime differs from the manifest, when `git diff` says it moved between the last synced HEAD and the current one, or when its mtime sits within two seconds of the last sync (the racy timestamp case).
3. Read files are hashed with SHA-1. An identical hash only refreshes the manifest entry.
4. Changed content is redacted (`secrets.ts`): built-in rules always, Gitleaks as well when it is installed. Line counts never change, so line numbers stay true. Sensitive file names are never read into the index.
5. `chunker.ts` cuts the text into whole-line chunks at function, class and heading starts, then a blank line, then a hard cut. Chunks carry `startLine`, `endLine`, symbols and the token count of the whole file.
6. Chunk vectors are looked up in an on-disk cache keyed by a hash of the chunk text. Only misses go to the embedder.
7. Each changed file's old chunks are removed and the new ones added. Deleted files are removed.
8. State is written to `.context-guardian/workspace-manifest.json`. For lines that held a secret, the manifest stores the redacted line text, so a fresh session rebuilds the same redacted index without running a scanner.

Syncs of the same folder run one at a time.

## search_pack

`src/retrieval/pack.ts` runs `hybridSearch`, then:

1. Converts each hit to a line range and subtracts the ranges already chosen.
2. Fills a token budget in rank order, with at most four blocks per file. A block that does not fit is shortened at a boundary.
3. Merges touching ranges in the same file.
4. Renders the text and settles the `tokensReturned` figure in its own telemetry line, so the number matches a recount of the returned string. If the text is still over `maxTokens`, the lowest ranked block is dropped.

Token counts come from `src/tokens.ts`, which uses `gpt-tokenizer` at every size.

## Local model dependency

Nothing is required. With no local backend the server runs in lite mode and search is BM25 only. If Ollama answers, `nomic-embed-text` provides embeddings. A chat model such as `qwen3.5:4b` is only used for two optional, off-by-default features (index-time file summaries and query expansion) and, in proxy mode, for intent extraction and compaction.

## Benchmarks

`benchmark/` holds the harnesses. Any change to chunking or ranking should be checked against them.

- `npm run bench:sync` measures `sync_workspace` and `search_pack` on cloned repositories.
- `npm run bench:oss` is the synthetic mixed-context benchmark. Treat it as a smoke test.

Results and caveats are in the README.
