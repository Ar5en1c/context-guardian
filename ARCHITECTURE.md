# Context Guardian Architecture

Context Guardian is a dual-mode infrastructure tool designed to sit between autonomous coding agents (like Claude Code, Cursor, Factory Droid) and cloud LLM endpoints (like Anthropic and OpenAI). Its primary purpose is to intercept massive payload dumps (80k+ token codebases) and replace them with precise, MCP-driven semantic retrieval tools, saving developers significant capital in API `cache_creation` and input token costs.

## System Topography

Context Guardian can run in two primary modes:

### 1. Proxy Mode (Transparent Interception)
In this mode, Context Guardian acts as a literal HTTP Proxy holding the OpenAI/Anthropic SDK connection.
1. The Agent sends a standard `POST /v1/messages` (Anthropic) or `POST /v1/chat/completions` (OpenAI).
2. The Proxy intercepts the payload. If the payload is under the configured `--threshold`, it passes through cleanly.
3. If the payload breaches the threshold, the Proxy:
   - Halts the outbound cloud request.
   - Chunks the codebase payload locally.
   - Injects the chunks into local SQLite after embedding them via Ollama (`nomic-embed-text`).
   - Rewrites the prompt to the Cloud LLM, stripping the raw payload and instead injecting an MCP Tool Plan.
   - Enters an **Internal Tool Loop** with the Cloud LLM. The Cloud LLM dynamically requests `grep`, `file_read`, or `symbol_search` against the local database to find its answer.
   - Once the Cloud LLM signals it has the answer, the Proxy streams the final synthesis back to the originating Agent.

### 2. MCP Server Mode
For modern agents that support Anthropic's Model Context Protocol (MCP), Context Guardian acts as a native server.
1. The Agent connects to Context Guardian via SSE (Server-Sent Events) HTTP transport on port `9120`.
2. Context Guardian advertises 11 exact retrieval tools (e.g., `grep`, `file_read`, `index_content`).
3. The Agent natively chooses when to dump context to the indexer, and when to search it.

## Core Components

### `src/server/`
Handles the core network listeners. `proxy.ts` handles the OpenAI/Anthropic request mocking and internal rewrites. `mcp.ts` handles the native Model Context Protocol SSE endpoints and the live HTML dashboard.

### `src/llm/`
Contains the abstraction layers for dealing with Cloud LLMs during the multi-round tool loops. Handles rate limits, timeouts, and streaming output synthesis.

### `src/tools/`
The implementation layer for all contextual retrieval tools available to the Cloud Model. 
- `file-read.ts`: Returns targeted files based on metadata.
- `grep.ts`: Executes local regex searches over the SQLite chunks.
- `summary.ts`: Uses local Ollama (`qwen3.5:4b`) to generate real-time topic summaries without hitting the cloud API.

### `src/store/`
The persistence layer. Uses `sql.js` (SQLite in memory/disk) to store context chunks, their embeddings, and project metadata. Ensures `session_db` correctly tracks the lifecycle of an agent's memory.

## Local LLM Dependency
Context Guardian relies strictly on **Ollama** running locally for two tasks:
1. `nomic-embed-text`: Used to generate fast vector embeddings for cosine-similarity searching.
2. `qwen3.5:4b`: Used for fast intent classification and semantic summarization tasks internally, so these tasks do not bill the cloud API.

## Benchmark Harness
The `/benchmark` directory contains a rigorous A/B testing suite. Because Context Guardian alters how context is delivered to models, any pull request that alters the Retrieval Prompt or vector chunking logic **must** be verifiable via the benchmarks to ensure no accuracy loss occurs on target evaluation datasets.
