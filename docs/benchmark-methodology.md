# Benchmark Methodology

This document defines how Context Guardian benchmark claims are produced.

## Public benchmark entrypoint

- `npm run bench:oss -- --repeats 5`
- script: `benchmark/oss/run-oss-benchmark.ts`

## Core claim arms

- `context_guardian_full`
- `context_guardian_lite`
- `flat_keyword`

These three arms are the basis for public claim gating.

## Competitive arms (reported when available)

- `repomix_actual`
- `serena_actual` (requires `SERENA_MCP_URL`)

Competitive arms are reported in output tables and availability sections, but public claim gating remains anchored on the reproducible core arms.

## Scenario design

- Mixed-context artifacts (logs + code + config + output + docs)
- Negative scenarios where CG should not intervene
- Marginal scenarios
- Large and huge noisy scenarios where retrieval quality should matter
- Facts are scattered through context, not front-loaded
- Questions are natural-language probes (not key-copy prompts)

## Statistical treatment

- Default repeats: **5**
- 95% confidence intervals via Student’s t-distribution
- Claim status: `SUPPORTED` / `NOT_SUPPORTED` / `INSUFFICIENT_DATA`
- Claim logic implemented in `benchmark/oss/claims.ts`

## Output artifacts

- Markdown report: `benchmark/oss/results/RESULTS.md`
- JSON report: `benchmark/oss/results/results.json`

## Known limitations

- Synthetic in-repo scenarios
- Single-turn benchmark only
- Competitive Serena arm depends on local endpoint availability
- Retrieval hit-rate measures surfaced evidence, not full downstream model reasoning quality
