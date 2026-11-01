# OSS Adoption Plan

Context Guardian should keep its own IP focused on:

- local-LLM routing and intent extraction
- mixed-context classification
- rewrite ROI decisions
- session memory and compaction policy
- orchestration across retrieval engines

It should stop rebuilding commodity infrastructure that strong OSS projects already provide.

## Design Rule

Do not absorb large external projects into the codebase unless there is no clean interface.

Prefer this order:

1. Compose with an existing MCP server or CLI.
2. Wrap an existing library behind a small provider interface.
3. Build custom code only for Context Guardian-specific orchestration.

## What To Adopt

### 1. Symbol-aware code retrieval and editing

Use:

- [Serena](https://github.com/oraios/serena) as a peer MCP server for code-native tasks
- [ast-grep](https://github.com/ast-grep/ast-grep) as the in-process structural search engine inside Context Guardian

Why:

- Serena already provides symbol-level retrieval, editing, and refactoring through MCP.
- ast-grep already provides structural search and rewriting over Tree-sitter ASTs.

What this replaces in Context Guardian:

- the regex-only symbol extraction in `src/index/repo-map.ts`
- the current `symbol_find`, `repo_map`, and parts of `file_tree` heuristics

Recommended architecture:

- Context Guardian stays the mixed-context brain.
- Serena handles symbol-aware editing and refactoring.
- ast-grep becomes the default local structural search backend when Serena is not present.

Do not build:

- your own language parser stack
- your own symbol graph extractor across multiple languages
- your own structural rewrite engine

## 2. Repository packing, remote repo ingestion, and compression

Use:

- [Repomix](https://github.com/yamadashy/repomix)

Why:

- Repomix already packs repositories into AI-friendly artifacts.
- It already supports remote repository processing.
- It already includes Tree-sitter-based compression.
- It already ships an MCP server mode.

What this replaces in Context Guardian:

- any future custom remote-repo ingest logic
- any custom repository packing/export flow
- any custom code compression mode for large repositories

Recommended architecture:

- Context Guardian should call Repomix as an import backend.
- Repomix handles remote fetch, packing, and optional compression.
- Context Guardian ingests the packed output, classifies it, and uses the local LLM to route retrieval.

Do not build:

- your own git clone plus remote repo normalization flow
- your own Tree-sitter compression pipeline
- your own repo export format

## 3. Sensitive-file and secret scanning

Use:

- Repomix security checks for pack/import flows
- [Gitleaks](https://github.com/gitleaks/gitleaks) for local repo and git-history scanning

Why:

- Repomix already integrates Secretlint-based security checks for suspicious files.
- Gitleaks already supports scanning git repos, directories, and stdin.

What this replaces in Context Guardian:

- any future custom secret scanner
- any handwritten suspicious-file detection rules beyond a thin warning layer

Recommended architecture:

- run a scanner before indexing or after packing
- return warnings to the user and to the local LLM
- keep the scan advisory by default, not blocking

Do not build:

- regex-based secret detection from scratch
- git-history secret scanning from scratch

## 4. Vector search backend

Use:

- keep the in-memory store for small runs
- switch to [sqlite-vec](https://github.com/asg017/sqlite-vec) or [LanceDB](https://github.com/lancedb/lancedb) when store size becomes material

Why:

- the current `VectorStore` is a linear JS cosine scan
- this is fine for small local contexts
- it is not the right long-term foundation for larger corpora

What this replaces in Context Guardian:

- custom brute-force vector ranking in `src/index/store.ts`

Recommended architecture:

- define a `VectorBackend` interface
- keep `memory` as the default backend
- add `sqlite-vec` as the first persistent local backend
- consider LanceDB only if filtering, hybrid search, or larger corpora justify the dependency

Do not build:

- your own ANN index
- your own disk-backed vector engine

## 5. MCP transport and ecosystem compatibility

Use:

- the official [Model Context Protocol SDK](https://github.com/modelcontextprotocol/typescript-sdk)

Why:

- transport compatibility is not your moat
- the SDK should own protocol details while Context Guardian owns tool semantics

What this replaces in Context Guardian:

- bespoke protocol handling where the SDK already covers the transport

## Provider Architecture

Context Guardian should evolve toward provider interfaces instead of feature-specific implementations:

- `SymbolProvider`: `builtin | ast-grep | serena`
- `PackProvider`: `none | repomix`
- `SecurityProvider`: `none | repomix-secretlint | gitleaks`
- `VectorBackend`: `memory | sqlite-vec | lancedb`

The local LLM should decide which provider to use. Context Guardian's job is selecting and orchestrating the provider, not replacing it.

## Suggested Order

1. Replace regex symbol extraction with an `ast-grep` provider and keep the current regex path as fallback.
2. Add a Repomix-backed import tool for remote repos and compressed pack ingestion.
3. Add an advisory security scan step using Repomix security checks or Gitleaks.
4. Introduce a `VectorBackend` abstraction and migrate off the JS-only store when the corpus size justifies it.
5. Keep Serena as a peer MCP integration rather than vendoring its functionality.

## Current Code Targets

The first places to stop reinventing the wheel are:

- `src/index/repo-map.ts`
- `src/tools/symbol-find.ts`
- `src/tools/repo-map.ts`
- `src/tools/file-tree.ts`
- `src/index/store.ts`

These are the parts of the system where you are currently paying custom-code costs for functionality that mature OSS projects already provide.
