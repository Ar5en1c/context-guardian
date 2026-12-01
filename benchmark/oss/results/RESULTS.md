# Context Guardian OSS Benchmark Results

**Date:** 2026-12-01  
**Mode:** local competitive benchmark  
**Repeats:** 5  
**Version:** 0.4.0  
**Scenarios:** 12  
**Competitive arms:** repomix_actual, serena_actual  

## Claims

| Claim | Status | Evidence | Caveats |
|-------|--------|----------|---------|
| Full mode reduces cloud token usage on large contexts | **SUPPORTED** | 97.2% mean reduction [96.8%, 97.6%] 95% CI | N=30; 5 repeats |
| Full mode preserves surfaced evidence relative to raw context | **SUPPORTED** | 0.0pp delta [0.0pp, 0.0pp] 95% CI | N=30; 5 repeats; 12 scenarios |
| Full mode surfaces correct evidence more reliably than flat keyword retrieval on mixed large contexts | **NOT_SUPPORTED** | 4.8pp hit-rate delta, CI lower bound 1.9pp | -- |
| Lite mode outperforms flat keyword retrieval on mixed large contexts | **SUPPORTED** | 4.8pp hit-rate delta [1.9pp, 7.7pp] 95% CI | 6 should-help scenarios |
| Full mode correctly passes through small or already focused prompts (FPR < 20%) | **SUPPORTED** | 0.0% [0.0%, 0.0%] 95% CI | 4 relevant scenarios |
| Full mode activates on large or noisy contexts when it should (FNR < 10%) | **SUPPORTED** | 0.0% [0.0%, 0.0%] 95% CI | 6 relevant scenarios |
| Full mode has modest local latency overhead (<3x) | **NOT_SUPPORTED** | 382.16x mean, CI upper 444.68x | -- |

## Per-Scenario Results

| Scenario | Size | Expected | Tokens | Raw Acc | Full Hit | Lite Hit | Flat Hit | Repomix Hit | Serena Hit | Full Token Reduction | Intercepted |
|----------|------|----------|--------|---------|----------|----------|----------|-------------|------------|----------------------|-------------|
| Small clean bug fix request | small | should_not_help | 74 | 100.0% | 100.0% | 100.0% | 100.0% | 100.0% | n/a | 0.0% | No |
| Small focused config question | small | should_not_help | 98 | 100.0% | 100.0% | 100.0% | 100.0% | 100.0% | n/a | 0.0% | No |
| Single focused TypeScript file review | medium | should_not_help | 386 | 100.0% | 100.0% | 100.0% | 100.0% | 100.0% | n/a | 0.0% | No |
| Adversarial: many error keywords but focused content | medium | should_not_help | 195 | 100.0% | 100.0% | 100.0% | 100.0% | 100.0% | n/a | 0.0% | No |
| Medium auth timeout incident | medium | marginal | 3,628 | 100.0% | 100.0% | 100.0% | 83.3% | 83.3% | n/a | 75.5% | Yes |
| Medium memory leak triage | medium | marginal | 3,606 | 100.0% | 100.0% | 100.0% | 100.0% | 100.0% | n/a | 75.3% | Yes |
| Large: auth incident in 30K noise | large | should_help | 30,373 | 100.0% | 100.0% | 100.0% | 83.3% | 83.3% | n/a | 97.1% | Yes |
| Large: API migration spec in mixed artifacts | large | should_help | 23,830 | 100.0% | 100.0% | 100.0% | 100.0% | 100.0% | n/a | 96.3% | Yes |
| Large: data analysis across mixed artifacts | large | should_help | 19,512 | 100.0% | 100.0% | 100.0% | 100.0% | 100.0% | n/a | 95.6% | Yes |
| Huge: full repo dump architecture question | huge | should_help | 81,227 | 100.0% | 100.0% | 100.0% | 88.0% | 88.0% | n/a | 98.9% | Yes |
| Huge: CI pipeline failure with full build log | huge | should_help | 59,447 | 100.0% | 100.0% | 100.0% | 100.0% | 100.0% | n/a | 98.5% | Yes |
| Large: memory leak in deployment noise | large | should_help | 29,264 | 100.0% | 100.0% | 100.0% | 100.0% | 100.0% | n/a | 96.9% | Yes |

## Competitive Arms (Actual Tools)

| Scenario | Repomix availability | Serena availability |
|----------|----------------------|---------------------|
| Small clean bug fix request | 5/5 (Packed 2 files (280 chars)) | 0/5 (SERENA_MCP_URL is not configured) |
| Small focused config question | 5/5 (Packed 2 files (320 chars)) | 0/5 (SERENA_MCP_URL is not configured) |
| Single focused TypeScript file review | 5/5 (Packed 2 files (1680 chars)) | 0/5 (SERENA_MCP_URL is not configured) |
| Adversarial: many error keywords but focused content | 5/5 (Packed 2 files (921 chars)) | 0/5 (SERENA_MCP_URL is not configured) |
| Medium auth timeout incident | 5/5 (Packed 2 files (11854 chars)) | 0/5 (SERENA_MCP_URL is not configured) |
| Medium memory leak triage | 5/5 (Packed 2 files (11718 chars)) | 0/5 (SERENA_MCP_URL is not configured) |
| Large: auth incident in 30K noise | 5/5 (Packed 2 files (106321 chars)) | 0/5 (SERENA_MCP_URL is not configured) |
| Large: API migration spec in mixed artifacts | 5/5 (Packed 2 files (83419 chars)) | 0/5 (SERENA_MCP_URL is not configured) |
| Large: data analysis across mixed artifacts | 5/5 (Packed 2 files (68305 chars)) | 0/5 (SERENA_MCP_URL is not configured) |
| Huge: full repo dump architecture question | 5/5 (Packed 2 files (284309 chars)) | 0/5 (SERENA_MCP_URL is not configured) |
| Huge: CI pipeline failure with full build log | 5/5 (Packed 2 files (208080 chars)) | 0/5 (SERENA_MCP_URL is not configured) |
| Large: memory leak in deployment noise | 5/5 (Packed 2 files (102437 chars)) | 0/5 (SERENA_MCP_URL is not configured) |

## Methodology

- **5 repeats** per scenario with fresh stores and deterministic noise seeds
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
