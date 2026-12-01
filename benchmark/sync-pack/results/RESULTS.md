# sync_workspace and search_pack benchmark

Version 0.4.0, run on 2026-12-01. Apple M1, 16 GB RAM, Node v25.0.0, darwin arm64.
Search was BM25 only, with no embedder or reranker. Every number below comes from this run. Timings are wall clock for the whole call, git spawns and disk reads included.

## context-guardian

Cloned at d00abf9425 (2026-12-01). 918 chunks.

### sync_workspace

| Step | secrets: auto | secrets: builtin only |
|---|---|---|
| Files / chunks | 157 / 918 | 157 / 918 |
| Scanners | builtin + gitleaks | builtin |
| First sync, empty index | 638.2 ms | 330.5 ms |
| No changes, right after a sync (median, p95) | 36.4 ms, 53.6 ms | 37.1 ms, 59.5 ms |
| No changes, settled (median, p95) | 36.5 ms, 62.7 ms | 34.8 ms, 65 ms |
| One file edited (median, p95, n=10) | 72.2 ms, 107.8 ms | 40.1 ms, 46.2 ms |
| One file added (median, n=5) | 72.6 ms | 31.6 ms |
| One file deleted (median, n=5) | 46.5 ms | 32.5 ms |
| Ten files edited (median, n=3) | 149 ms | 70.9 ms |
| New session, index loaded from saved state | 301.1 ms | 280.8 ms |
| Forced full re-index | 558.6 ms | 327.3 ms |

### search_pack

| Budget | Queries | Answer file cited | Mean tokens returned | Mean tokens of the cited whole files | Tokens saved overall | Latency p50 / p95 |
|---|---|---|---|---|---|---|
| 2000 | 12 | 58.3% | 1957 | 14400 | 86.4% | 3.4 ms / 4.1 ms |
| 4000 | 12 | 91.7% | 3946 | 27209 | 85.5% | 4.9 ms / 5.6 ms |

For comparison, ranking whole files with the same search: the answer file is first in 25.0% of queries and in the top 5 in 58.3%. Reading all five costs 14095 tokens on average.

<details><summary>Per query</summary>

| Query | Cited | Tokens returned | Whole files | Saved |
|---|---|---|---|---|
| rank files by reciprocal rank fusion of bm25 and dense results | yes | 3944 | 15816 | 75.1% |
| redact secrets with gitleaks before anything is indexed | yes | 3902 | 20686 | 81.1% |
| split a source file into chunks at function boundaries | yes | 3947 | 32765 | 88% |
| decide whether a request is big enough to be rewritten by the proxy | no | 3972 | 37725 | 89.5% |
| embedding provider that calls the ollama embed endpoint | yes | 3957 | 29753 | 86.7% |
| summarize failing tests from a test run | yes | 3958 | 29578 | 86.6% |
| import a repository with repomix and index each file | yes | 3958 | 30018 | 86.8% |
| okapi bm25 scoring with inverse document frequency | yes | 3950 | 26796 | 85.3% |
| compact old tool results into core memory | yes | 3923 | 23124 | 83% |
| start the mcp server over stdio | yes | 3935 | 33617 | 88.3% |
| sqlite session database tables for chunks and entities | yes | 3947 | 23799 | 83.4% |
| classify the task and build a profile from the user prompt | yes | 3958 | 22826 | 82.7% |

</details>

## hono

Cloned at 717dc17cb8 (2026-11-27). 2975 chunks.

### sync_workspace

| Step | secrets: auto | secrets: builtin only |
|---|---|---|
| Files / chunks | 577 / 2975 | 577 / 2975 |
| Scanners | builtin + gitleaks | builtin |
| First sync, empty index | 1681.9 ms | 904.2 ms |
| No changes, right after a sync (median, p95) | 40.4 ms, 56.4 ms | 51.4 ms, 75.4 ms |
| No changes, settled (median, p95) | 39.1 ms, 91.1 ms | 37.4 ms, 87.6 ms |
| One file edited (median, p95, n=10) | 73.4 ms, 78.6 ms | 45.4 ms, 51.3 ms |
| One file added (median, n=5) | 63 ms | 38.5 ms |
| One file deleted (median, n=5) | 37.7 ms | 41.3 ms |
| Ten files edited (median, n=3) | 106.1 ms | 65.2 ms |
| New session, index loaded from saved state | 802.1 ms | 808.5 ms |
| Forced full re-index | 1510.9 ms | 977.2 ms |

### search_pack

| Budget | Queries | Answer file cited | Mean tokens returned | Mean tokens of the cited whole files | Tokens saved overall | Latency p50 / p95 |
|---|---|---|---|---|---|---|
| 2000 | 14 | 85.7% | 1937 | 16281 | 88.1% | 3.8 ms / 6.4 ms |
| 4000 | 14 | 85.7% | 3917 | 34747 | 88.7% | 5.7 ms / 9.4 ms |

For comparison, ranking whole files with the same search: the answer file is first in 50.0% of queries and in the top 5 in 85.7%. Reading all five costs 21089 tokens on average.

<details><summary>Per query</summary>

| Query | Cited | Tokens returned | Whole files | Saved |
|---|---|---|---|---|
| verify a jwt signature and check the expiry claim | yes | 3864 | 35649 | 89.2% |
| reject a request when the body is larger than a maximum size | yes | 3884 | 59674 | 93.5% |
| set cors allow origin headers and answer preflight requests | yes | 3923 | 18540 | 78.8% |
| compose middleware handlers into a chain that calls next | yes | 3929 | 18229 | 78.4% |
| parse the cookie header into name and value pairs | yes | 3941 | 37869 | 89.6% |
| throw an http error with a status code and a custom response | yes | 3943 | 87051 | 95.5% |
| match url paths with a trie based router | yes | 3900 | 7515 | 48.1% |
| read the username and password from the basic authorization header | yes | 3922 | 15462 | 74.6% |
| store responses with the cache api and respect cache control | yes | 3943 | 23520 | 83.2% |
| attach a unique request id header to every request | yes | 3944 | 49806 | 92.1% |
| compress the response body with gzip or deflate | yes | 3889 | 29130 | 86.6% |
| send content security policy and x frame options headers | yes | 3920 | 17948 | 78.2% |
| stream server sent events to the client | no | 3895 | 29972 | 87% |
| context helpers that build json and text responses | no | 3934 | 56098 | 93% |

</details>

## Method

- Each repository is cloned into a temp folder. Edits, adds and deletes happen in the clone.
- Edits append a few lines to existing TypeScript files. Adds and deletes use one small file each.
- Tokens are counted with gpt-tokenizer (an OpenAI tokenizer), so they approximate other models.
- "Tokens of the cited whole files" is what reading those files in full would cost. It is the baseline for the saved figure, and it is not an agent trace.
- Questions and answer files are hand written by the maintainer (see benchmark/sync-pack/queries.ts). The sets are small and are a sanity check, not a leaderboard.
- Search was BM25 only. Embeddings and a reranker were not part of this run, so these numbers are the floor for the default install.
