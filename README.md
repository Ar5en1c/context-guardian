# Context Guardian

[![CI](https://github.com/Ar5en1c/context-guardian/actions/workflows/ci.yml/badge.svg)](https://github.com/Ar5en1c/context-guardian/actions/workflows/ci.yml)

MCP server that indexes code, logs and configs locally and gives coding agents search tools, so they can pull the pieces they need instead of reading a whole dump.

It works with MCP clients such as Claude Code, Cursor, Aider, Cline and Factory Droid. It can also run as an experimental proxy for agents that call the OpenAI or Anthropic APIs directly.

## How search works

1. The agent indexes content with `index_content` or `repo_import`.
2. Context Guardian chunks it and labels each chunk (code, log, error, config and so on) with fast heuristics.
3. Queries run BM25 over the chunk text and file path. If an embedding model is configured, its ranking is merged with BM25 by reciprocal rank fusion. An optional reranker can reorder the top results.
4. The agent gets back ranked chunks or a ranked file list.

No generative model runs when the agent searches. A small local model is only used for two optional features, both off by default and both cached: short file summaries written at index time, and query expansion.

With nothing installed, you get BM25 search. If Ollama is running, the default setup also uses `nomic-embed-text` for embeddings.

## Quick Start (MCP Mode)

```bash
# Zero-config start
npx context-guardian-mcp

# Local stdio mode for process-spawned MCP clients
npx context-guardian-mcp stdio

# Add to your agent's MCP config:
#   URL: http://localhost:9120/mcp
```

That starts the MCP server on `http://localhost:9120/mcp`.

If Ollama answers at `http://localhost:11434`, search adds embeddings from `nomic-embed-text`. If it doesn't, the server still starts and search uses BM25 only.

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

None of these combinations have public quality or latency numbers yet. See [docs/BENCHMARK-PLAN.md](docs/BENCHMARK-PLAN.md) for how they'll be measured.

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

`repo_import` is exposed in MCP mode. In proxy mode it remains opt-in through `config.tools` and `tool_policy.allowed_execute_tools` because it can access local paths or remote repositories.

For local imports, `repo_import` can also run an advisory secret scan. Repomix packs the repo and reports its own suspicious-file summary. If `gitleaks` is installed, it scans the local working tree for hardcoded secrets as well. Without it, you get the Repomix summary only. Remote imports skip the advisory scan because there's no local checkout to inspect.

## Benchmarking

`npm run bench:oss` runs a synthetic mixed-context benchmark that lives in this repo. Treat it as a smoke test. It says little about search quality, for these reasons:

- Its "full mode" arm uses a deterministic stand-in instead of a real model, so full and lite mode score the same.
- Its last recorded run predates the BM25 search path described above.
- Its latency check failed: local overhead was 215x the raw path, against a target under 3x.
- Its Serena arm only used Serena's text search (`search_for_pattern`), not its symbol tools.

Results from that run are in [benchmark/oss/results/RESULTS.md](benchmark/oss/results/RESULTS.md), and the method is in [docs/benchmark-methodology.md](docs/benchmark-methodology.md).

The public evaluation is planned in [docs/BENCHMARK-PLAN.md](docs/BENCHMARK-PLAN.md): file localization Recall@5 on MULocBench and SWE-bench Verified, an embedder and reranker table, p50/p95 latency, Serena with its symbol tools, an index-time summary ablation and a real-agent token A/B. Until it runs, this README makes no accuracy, savings or speed claims.

`bench:droid:internal` and `bench:realworld:internal` are internal experiments and aren't used for public claims.

## Related Tools

- [Serena](https://github.com/oraios/serena) works at the symbol level through language servers and supports editing and refactoring. Context Guardian searches mixed text (logs, configs, docs and code) and doesn't edit.
- [Repomix](https://github.com/yamadashy/repomix) packs a repository into one file. Context Guardian uses it inside `repo_import` and then indexes the result for search.

Notes on both are in [COMPETITIVE_ANALYSIS.md](COMPETITIVE_ANALYSIS.md). The plan for reusing existing open source pieces is in [OSS_ADOPTION_PLAN.md](OSS_ADOPTION_PLAN.md).

## CLI Commands

```bash
context-guardian                # Start MCP server on :9120
context-guardian start          # Start proxy server (port 9119)
context-guardian mcp            # Start MCP server (port 9120)
context-guardian stdio          # Start MCP server over stdio
context-guardian import-repo    # Import a local or remote repository via Repomix, then preview it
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
  │               index: chunk → heuristic labels → embeddings (optional)
  │               query: BM25 ⊕ embeddings (RRF) → reranker (optional)
  │
  └─[Proxy mode]→ Context Guardian proxy ──→ Cloud API (OpenAI/Anthropic)
                   intercept → rewrite → tool loop → response
```

Everything runs locally: chunking, labels, BM25, optional embeddings and cosine search, entity extraction, and session memory in SQLite (sql.js). The proxy also handles OpenAI and Anthropic request formats, a tool loop of up to 10 rounds, SSE streaming and compaction of the tool loop context.

## License

MIT

## Author

Kuldeep Singh, [LinkedIn](https://www.linkedin.com/in/kuldeep-5ingh/)
