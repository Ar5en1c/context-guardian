# Context Guardian

[![CI](https://github.com/Ar5en1c/context-guardian/actions/workflows/ci.yml/badge.svg)](https://github.com/Ar5en1c/context-guardian/actions/workflows/ci.yml)

MCP server that gives coding agents a brain for mixed context, not just a grep.

Works with MCP-compatible agents like Claude Code, Cursor, Aider, Cline, and Factory Droid. It can also run as an **advanced/experimental** transparent proxy for agents that call OpenAI or Anthropic APIs directly.

By default, `context-guardian` starts the MCP server. If Ollama or another local backend is not available, it falls back to **lite mode** instead of failing to start.

## How It Works

1. Your agent sends a mixed context dump: code, logs, configs, stack traces
2. Context Guardian chunks and indexes that material locally
3. Instead of forwarding the whole dump, it gives the model retrieval tools
4. The model pulls back only the slices it actually needs

In **full mode**, a local model handles intent extraction, classification, embeddings, and compaction. In **lite mode**, Context Guardian still works with heuristic classification and keyword retrieval, so onboarding does not block on local model setup.

## Before vs After (mixed log + code context)

**Flat retrieval (grep-style only):**
- pulls many partial matches across noisy logs
- misses cross-artifact links (error -> config -> code path)
- higher chance of shallow answers

**Context Guardian full mode:**
- classifies artifacts (log/error/code/config/output)
- routes retrieval using intent + entity hints
- surfaces tighter evidence before the cloud model reasons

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

If Ollama is running at `http://localhost:11434`, Context Guardian starts in full mode automatically. If not, it starts in lite mode and prints the commands needed to enable full mode.

## Full Mode Backends

Default full mode uses Ollama:

```bash
context-guardian setup
context-guardian mcp
```

You can also point it at an OpenAI-compatible local endpoint such as LM Studio, llama.cpp server, or vLLM:

```bash
context-guardian mcp \
  --backend openai-compatible \
  --endpoint http://localhost:1234/v1 \
  --model qwen3.5-4b \
  --embed-model nomic-embed-text
```

To force heuristic-only mode:

```bash
context-guardian mcp --backend lite
```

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

## Quick Start (Proxy Mode — advanced/experimental)

```bash
# Start the proxy
context-guardian start

# Point your agent to the proxy instead of OpenAI/Anthropic:
export OPENAI_BASE_URL=http://localhost:9119/v1
```

The proxy intercepts requests above the token threshold, rewrites them with RAG tools, runs a multi-round tool loop with the cloud, and returns the final response. Requests below the threshold pass through unchanged. For architecture and caveats, see [docs/proxy-mode.md](docs/proxy-mode.md).

## Requirements

- **Node.js 20+**
- **Optional for full mode:** a local backend
  - **Ollama** with `qwen3.5:4b` and `nomic-embed-text`
  - or an **OpenAI-compatible** `/v1` endpoint with chat + embeddings

## MCP Tools Exposed

| Tool | Description |
|------|-------------|
| `index_content` | Index raw text (code, logs, configs) into the local store |
| `grep` | Regex search across all indexed content with context lines |
| `log_search` | Search logs/errors by query with relevance scoring |
| `file_read` | Read a specific indexed file or path |
| `summary` | Get a summary of indexed content by topic |
| `repo_map` | Structural map of indexed repository (key files + symbols) |
| `file_tree` | Compact file tree with coverage summary |
| `symbol_find` | Find functions/classes/interfaces across indexed code |
| `git_diff` | Inspect git changes (working/staged/all scope) |
| `test_failures` | Summarize failing tests from logs or run project tests |
| `run_checks` | Run lint/typecheck/test/build validation |
| `repo_import` | Import a local or remote repository via Repomix, preserve per-file paths, and optionally run advisory local secret scanning with Gitleaks |

`repo_import` is exposed in MCP mode. In proxy mode it remains opt-in through `config.tools` and `tool_policy.allowed_execute_tools` because it can access local paths or remote repositories.

For local imports, `repo_import` now supports an advisory secret scan path:

- **Repomix** remains the packer and still surfaces its own suspicious-file summary
- **Gitleaks** is used opportunistically when installed to scan the imported local working tree for hardcoded secrets
- if `gitleaks` is not installed, Context Guardian degrades cleanly and keeps the Repomix summary
- remote imports skip the advisory scan because there is no local checkout to inspect

## Benchmarking

The public benchmark is:

```bash
npm run bench:oss -- --repeats 5
```

It measures two things in a reproducible local run:

- **Rewrite behavior**: raw context vs. Context Guardian full mode for token reduction, routing, and evidence preservation
- **Retrieval quality**: Context Guardian **full mode**, **lite mode**, and a **flat keyword retrieval** baseline on the same mixed-context scenarios

The OSS benchmark is designed to avoid the main failure modes of toy MCP benchmarks:

- questions are phrased in natural language rather than exact config keys
- facts are scattered through noise instead of planted at the head or tail
- negative scenarios are included where Context Guardian should stay out of the way
- the scoring model checks what each retrieval arm actually surfaces, not just what it indexed

Generated results live in [benchmark/oss/results/RESULTS.md](benchmark/oss/results/RESULTS.md).

Legacy scripts such as `bench:droid` and `bench:realworld` remain useful for internal validation, but they are not the public headline benchmark.

### Snapshot (latest local OSS run, 5 repeats)

| Metric | Result |
|---|---:|
| Mean token reduction on should-help scenarios | 97.2% |
| Full vs flat retrieval hit-rate delta | +7.4pp |
| Lite vs flat retrieval hit-rate delta | +7.4pp |
| False positive rate (should-not-help scenarios) | 0.0% |
| False negative rate (should-help scenarios) | 0.0% |

Use this as a directional snapshot; always treat `benchmark/oss/results/RESULTS.md` as the source of truth. Detailed methodology and claim gating live in [docs/benchmark-methodology.md](docs/benchmark-methodology.md).

## Competitive Position

Context Guardian is not trying to replace symbol-aware IDE agents like Serena or repo packers like Repomix.

- Compared with **Serena**, Context Guardian is stronger on mixed code/log/config context reduction and measured token savings, while Serena is stronger on symbol-level editing and refactoring.
- Compared with **Repomix**, Context Guardian is stronger as an interactive retrieval/runtime layer, while Repomix is stronger at one-shot repository packing and remote repo export flows.

The current competitive snapshot and the implemented response live in [COMPETITIVE_ANALYSIS.md](COMPETITIVE_ANALYSIS.md).

The build-vs-buy roadmap for replacing custom infrastructure with existing OSS lives in [OSS_ADOPTION_PLAN.md](OSS_ADOPTION_PLAN.md).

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
  ├─[MCP mode]─→ Context Guardian MCP Server ──→ Local backend (optional)
  │               index_content / grep / search    ↓
  │               ←── tool results ────────────── chunks + embeddings
  │
  └─[Proxy mode]→ Context Guardian Proxy ──→ Cloud API (OpenAI/Anthropic)
                   intercept → rewrite → tool loop → response
```

**Local processing:** Chunking, classification, optional embeddings, cosine similarity search, entity extraction, session memory with SQLite persistence.

**Cloud forwarding:** OpenAI and Anthropic format detection, multi-round tool call loop (up to 10 rounds), streaming SSE synthesis, auto-compaction of tool loop context.

## License

MIT

## Author

Kuldeep Singh — [LinkedIn](https://www.linkedin.com/in/kuldeep-5ingh/)
