# Competitive Analysis

This file tracks where Context Guardian leads, where it trails, and what has been implemented in response.

## Market Reference Points

### Serena

Official source: [oraios/serena](https://github.com/oraios/serena)

Key capabilities called out in the official README:

- Symbol-level retrieval, editing, and refactoring rather than line-oriented search
- Works with MCP clients through either a launch command or HTTP mode
- Language-server backend with support for 40+ languages
- Long-lived memory system for agent workflows

What that means competitively:

- Serena is strongest when the task is code-native and symbol-aware
- Serena is not primarily positioned around mixed log/config/code context reduction

### Repomix

Official source: [yamadashy/repomix](https://github.com/yamadashy/repomix)

Key capabilities called out in the official README:

- Packs a repository into a single AI-friendly artifact
- Can process remote repositories directly
- Supports compression via Tree-sitter-based structural extraction
- Includes built-in security checks for suspicious or sensitive files

What that means competitively:

- Repomix is strongest as a packaging and export layer
- It is not an interactive retrieval/runtime system in the same way Context Guardian is

## Context Guardian Position

Context Guardian is strongest when:

- the input is mixed context rather than pure code
- the prompt is too large to safely stuff into the cloud model
- the agent needs retrieval tools instead of a one-shot packed dump
- cost and context-window pressure matter

Evidence so far:

- The only numbers are from the synthetic OSS benchmark in [benchmark/oss/results/RESULTS.md](benchmark/oss/results/RESULTS.md). Its "full mode" arm used a deterministic stand-in rather than a real model, its Serena arm only used `search_for_pattern`, and it failed its own latency check (215x against a target under 3x). Treat it as a smoke test.
- The public evaluation that replaces it is planned in [docs/BENCHMARK-PLAN.md](docs/BENCHMARK-PLAN.md).

## Current Gaps

Against Serena:

- Context Guardian still lacks Serena's symbol-aware editing/refactoring depth
- Context Guardian does not yet benchmark directly against Serena on the same tasks

Against Repomix:

- Context Guardian does not yet offer remote-repository packing/export flows
- Context Guardian does not yet include a security check comparable to Repomix's pack-time scan

Cross-cutting:

- No public multi-turn benchmark yet
- No public external-corpus benchmark yet

## Implemented Response

Shipped in this iteration:

- Added first-class MCP `stdio` transport via `context-guardian stdio`
- Added `mcp --transport stdio` for clients that prefer process-spawned MCP servers
- Updated README examples so local MCP clients can use either HTTP or stdio

Why this matters:

- It closes a real onboarding gap versus Serena-style launch-command setups
- It makes Context Guardian easier to use in Claude Code, Codex, Cursor, and other local MCP clients

## Recommended Next Competitive Moves

1. Add a direct Serena comparison arm to the benchmark suite using the same task set.
2. Add a remote-repo ingestion mode so Context Guardian can compete with Repomix on pre-analysis workflows.
3. Add a light secret/sensitive-file warning pass during indexing.
4. Add a public multi-turn benchmark to prove the value of session memory and compaction.
