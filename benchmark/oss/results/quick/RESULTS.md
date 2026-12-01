# Context Guardian OSS Benchmark Results

**Date:** 2026-12-01  
**Mode:** local competitive benchmark  
**Repeats:** 1  
**Version:** 0.4.0  
**Scenarios:** 3  
**Competitive arms:** repomix_actual, serena_actual  

## Claims

| Claim | Status | Evidence | Caveats |
|-------|--------|----------|---------|
| Full mode reduces cloud token usage on large contexts | **INSUFFICIENT_DATA** | Only 1 data points | -- |
| Full mode preserves surfaced evidence relative to raw context | **INSUFFICIENT_DATA** | Only 1 data points | -- |
| Full mode surfaces correct evidence more reliably than flat keyword retrieval on mixed large contexts | **INSUFFICIENT_DATA** | Only 1 data points | -- |
| Lite mode outperforms flat keyword retrieval on mixed large contexts | **INSUFFICIENT_DATA** | Only 1 data points | -- |
| Full mode correctly passes through small or already focused prompts (FPR < 20%) | **INSUFFICIENT_DATA** | Only 1 data points | -- |
| Full mode activates on large or noisy contexts when it should (FNR < 10%) | **INSUFFICIENT_DATA** | Only 1 data points | -- |
| Full mode has modest local latency overhead (<3x) | **INSUFFICIENT_DATA** | Only 1 data points | -- |

## Per-Scenario Results

| Scenario | Size | Expected | Tokens | Raw Acc | Full Hit | Lite Hit | Flat Hit | Repomix Hit | Serena Hit | Full Token Reduction | Intercepted |
|----------|------|----------|--------|---------|----------|----------|----------|-------------|------------|----------------------|-------------|
| Small clean bug fix request | small | should_not_help | 74 | 100.0% | 100.0% | 100.0% | 100.0% | 100.0% | n/a | 0.0% | No |
| Medium auth timeout incident | medium | marginal | 3,628 | 100.0% | 100.0% | 100.0% | 83.3% | 83.3% | n/a | 75.5% | Yes |
| Large: auth incident in 30K noise | large | should_help | 30,373 | 100.0% | 100.0% | 100.0% | 83.3% | 83.3% | n/a | 97.1% | Yes |

## Competitive Arms (Actual Tools)

| Scenario | Repomix availability | Serena availability |
|----------|----------------------|---------------------|
| Small clean bug fix request | 1/1 (Packed 2 files (280 chars)) | 0/1 (SERENA_MCP_URL is not configured) |
| Medium auth timeout incident | 1/1 (Packed 2 files (11854 chars)) | 0/1 (SERENA_MCP_URL is not configured) |
| Large: auth incident in 30K noise | 1/1 (Packed 2 files (106321 chars)) | 0/1 (SERENA_MCP_URL is not configured) |

## Methodology

- **1 repeats** per scenario with fresh stores and deterministic noise seeds
- **95% CI** uses Student's t-distribution
- **Questions are natural-language probes**, not raw config keys copied from the source
- **Facts are scattered** through mixed logs, configs, code, and prose rather than planted at the head or tail
- **Routing/token metrics** use the real interceptor + rewriter pipeline in-process
- **Retrieval quality (core claims)** compares three in-process arms on the same indexed context:
  - `context_guardian_full`: semantic embeddings + label-aware routing
  - `context_guardian_lite`: heuristic labels + lexical retrieval
  - `flat_keyword`: keyword-only retrieval with no labels or semantic signal
- **Competitive arms (actual tools)** are reported when available:
  - `repomix_actual`: packs generated repository context through Repomix, then scores retrieved evidence
  - `serena_actual`: calls a live Serena MCP server (`SERENA_MCP_URL`) and scores tool-returned evidence
- **Baseline accuracy** checks whether the raw context contains the required facts at all

## Known Limitations

- Synthetic scenarios authored in-repo; still not an external corpus
- Single-turn only; no multi-turn memory benchmark yet
- Full-mode semantic adapter is deterministic and local to the benchmark, not a real external model
- Retrieval hit rate measures surfaced evidence, not final cloud-model reasoning quality
- Serena arm is skipped unless a reachable `SERENA_MCP_URL` endpoint is provided
- Legacy Droid and realworld scripts remain useful for internal validation, but not for public headline claims
