# Benchmark plan

This is the plan for a public evaluation of the search path. None of it has run yet. Until it does, the README makes no quality or speed claims for any embedder.

## Why a new benchmark

`npm run bench:oss` still works as a smoke test. It can't answer the questions that matter now:

- Its "full mode" arm uses a deterministic stand-in (`SemanticBenchmarkAdapter` in `benchmark/oss/retrieval.ts`) instead of a real model. Full and lite mode therefore score the same, and the numbers say nothing about any embedder.
- The scenarios are synthetic and live in this repo.
- The "<3x latency" claim was measured at 215x and marked NOT_SUPPORTED. A re-run on 2026-12-01 at version 0.4.0, after the BM25 query path landed, measured 382x and it is still NOT_SUPPORTED. The raw path it compares against is a regex over a string, so the ratio is a weak signal. This plan reports absolute milliseconds instead.
- Serena was only driven through `search_for_pattern`, which is its plain text search. Its symbol tools never ran.

The new benchmark uses public issue datasets, real models and real repositories.

## 1. File localization: Recall@5

Task: given an issue, rank the repository's files. Score the files that the fix touched.

Datasets:

| Dataset | Source | Size | Gold labels |
|---|---|---|---|
| MULocBench | `somethingone/MULocBench` on Hugging Face, paper arXiv 2509.25242 | 1,100 issues from 46 Python projects | files, classes, functions and lines, including non-code files |
| SWE-bench Verified | `princeton-nlp/SWE-bench_Verified`, test split | 500 instances | files changed by the `patch` field |

Protocol:

1. Check out each repository at the issue's base commit. Repos are cloned once and reused across issues with `git worktree`.
2. Index with the same chunker the MCP server uses, through `repo_import` or a direct file walk that produces identical chunks. Record the include and ignore rules.
3. Query with the issue title and body as written. No hand-written hints.
4. Call `search` with `mode: "files"` and read the top 10.
5. Report, per dataset:
   - Recall@1, @5 and @10: the share of gold files found in the top k, averaged over issues.
   - Acc@5: the share of issues where every gold file is in the top 5. This is the number the MULocBench paper reports (its best method reaches 32.5% file-level Acc@5), so we can line up with it.
   - MRR of the first gold file.
6. Report results with and without test files in the gold set, since many patches touch tests the issue never mentions.

Caveat to print next to every number: these repositories are popular, so models (embedders included) have likely seen them in training. SWE-bench Verified is the more exposed of the two.

## 2. Embedder table

Every row runs the same chunks, queries and RRF settings (`rrf_k: 60`, `candidate_pool: 50`). Each row runs twice: without a reranker, and with Qwen3-Reranker-0.6B over the top 20.

| Row | Embedder | How it's served |
|---|---|---|
| A | none (BM25 only) | in process |
| B | nomic-embed-text | Ollama |
| C | EmbeddingGemma 300M (v1) | transformers.js ONNX, or Ollama `embeddinggemma` |
| D | EmbeddingGemma 2, text tower only | transformers.js or sentence-transformers behind an OpenAI-compatible endpoint, if the text tower loads on its own (see the check below) |
| E | Qwen3-Embedding-0.6B | transformers.js ONNX, or vLLM / llama.cpp behind an OpenAI-compatible endpoint |

Columns: Recall@1/@5/@10, Acc@5 and MRR for both datasets, index time per 1,000 chunks, query p50 and p95, peak RSS, and vector size. Rows C, D and E also run at 256 dimensions (Matryoshka truncation, the `dimensions` setting) to see what the smaller index costs in recall.

Prompts follow each model card and are applied by the code (`defaultPromptsFor` in `src/retrieval/embedders.ts`). Any run that overrides them says so in the table.

EmbeddingGemma 2 check: the Hugging Face repo `google/embeddinggemma-2` ships one `model.safetensors` (about 744M parameters, BF16) with every modality in it. Before row D counts, confirm that the text encoder loads by itself, that its memory use is close to the text-only size, and that its embeddings match the full model on 20 text pairs (cosine above 0.999). If it doesn't load alone, row D runs the full model and the table says so.

## 3. Latency

Measured in process on the `search` tool. Each stage is timed on its own: BM25, query embedding, dense scan, rerank, total. Report p50 and p95 over every query in section 1, split into repository size buckets (under 2K chunks, 2K to 20K, over 20K). The dense scan is brute-force cosine over a JS array, so its cost grows with chunk count. These buckets show where that starts to hurt. Indexing throughput (chunks per second) is reported per embedder.

The old "<3x overhead" framing goes away. We report absolute milliseconds.

## 4. Serena with its symbol tools

Two arms, each clearly labeled:

- Serena, scripted: a fixed driver pulls identifiers from the issue text, calls `find_symbol` for each and `get_symbols_overview` on the files it finds, and falls back to `search_for_pattern`. Files are ranked by hit count. It runs on the same Recall@5 tables. It is a lower bound for Serena, since a real agent would choose its own calls.
- Serena, agent driven: Serena's full default toolset inside the agent A/B in section 6. This is the fair comparison.

Serena runs from `uvx --from git+https://github.com/oraios/serena`, with the Python language server it bundles. The commit hash used goes in the results.

## 5. Ablation: index-time summaries

`retrieval.index_summaries: true` makes a small Gemma model write a short summary of each file at index time. The summary is stored as an extra searchable entry; queries never call the model. Measure:

- Recall@5 and Acc@5 change against the same embedder row with summaries off (rows A and the best of B to E).
- Summary cost: seconds per file and total index time.
- Cache size, and a second run to confirm the cache gives zero model calls.

Model: Gemma 4 E2B as the main candidate, with the smallest available Gemma as a second point if time allows. The exact tags get pinned at download time.

## 6. Real-agent token A/B

On 30 SWE-bench Verified tasks, picked at random with a fixed seed and stratified by repository:

| Arm | Setup |
|---|---|
| Baseline | agent with no MCP server |
| CG, BM25 | Context Guardian with `embedder.provider: none` |
| CG, best | the best embedder and reranker from section 2 |
| Serena | Serena MCP, full toolset |

Three repeats per task and arm. Metrics: input and output tokens from API usage, cache reads counted apart, wall time, tool call count, and whether the patch passes the instance tests in the SWE-bench Docker evaluation. Report medians with bootstrap 95% intervals. This section costs real API money, so its budget gets approved before it runs.

## Where each part runs

The Windows PC with an RTX 5070 (under WSL2 Ubuntu, downloads allowed there) can run sections 1 to 5 this week:

- Node 20+ in WSL runs the benchmark scripts and the MCP code unchanged.
- Ollama with CUDA serves nomic-embed-text, EmbeddingGemma and the Gemma summary model.
- vLLM or llama.cpp serves Qwen3-Embedding-0.6B and Qwen3-Reranker-0.6B on the GPU through OpenAI-compatible `/embeddings` and `/rerank` endpoints. For vLLM, Qwen3-Reranker needs the sequence-classification override from the vLLM docs. llama.cpp needs `--embedding` or `--reranking` and a GGUF build.
- transformers.js runs on the CPU via onnxruntime-node. It's mainly there to confirm that the in-process path gives the same scores as the served one on a sample.
- Serena runs under `uv` in WSL.

Section 6 needs an agent CLI with an API key plus Docker for the SWE-bench evaluation. It can run on the PC too, but it goes last and waits for a spending go-ahead.

The Mac only runs unit tests and small local checks. No model downloads happen there without approval.

## Downloads for a real run

Sizes come from the Hugging Face file listings on 2026-11-01, except where marked as approximate.

| Item | Source | Size | License |
|---|---|---|---|
| nomic-embed-text | `ollama pull nomic-embed-text` | about 274 MB (approximate) | Apache 2.0 |
| EmbeddingGemma 300M v1, ONNX | `onnx-community/embeddinggemma-300m-ONNX`: `model_quantized.onnx_data` (q8) or `model.onnx_data` (fp32) | 309 MB q8, 1.23 GB fp32 | Gemma Terms of Use (base repo `google/embeddinggemma-300m` is gated) |
| EmbeddingGemma 2 | `google/embeddinggemma-2`: `model.safetensors` | about 1.49 GB (744M parameters, BF16) | Apache 2.0, not gated |
| Qwen3-Embedding-0.6B | `Qwen/Qwen3-Embedding-0.6B`: `model.safetensors` | 1.19 GB | Apache 2.0 |
| Qwen3-Embedding-0.6B, ONNX | `onnx-community/Qwen3-Embedding-0.6B-ONNX`: `model_int8.onnx` or `model_fp16.onnx_data` | 614 MB int8, 1.20 GB fp16 | Apache 2.0 |
| Qwen3-Reranker-0.6B | `Qwen/Qwen3-Reranker-0.6B`: `model.safetensors` | 1.19 GB | Apache 2.0 |
| Gemma summary model | Gemma 4 E2B, tag pinned at download | to be confirmed | Gemma terms or Apache 2.0, depending on the release |
| `@huggingface/transformers` 4.3.2 | npm (optional dependency, not in the lockfile yet) | about 10 MB unpacked, plus onnxruntime-node 1.30.0 and sharp | Apache 2.0 |
| Serena | `uvx --from git+https://github.com/oraios/serena serena` | small; pulls Python language servers | MIT |
| SWE-bench Verified | `princeton-nlp/SWE-bench_Verified`, test parquet | 2.1 MB download | not stated on the dataset card; check before publishing |
| MULocBench | `somethingone/MULocBench`: `all_data_card.jsonl` | 4.28 MB | check the dataset card before publishing |
| Repository checkouts | GitHub, at each issue's base commit | several GB in total | per repository |

## What gets published

- The benchmark code under `benchmark/localization/` (not written yet) with a lockfile of dataset revisions, model revisions and serving flags.
- Raw per-issue rankings as JSONL, so anyone can recompute the metrics.
- One results page with the tables above. Every number links to the run that produced it.
