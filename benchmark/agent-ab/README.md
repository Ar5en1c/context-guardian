# Agent A/B: grep and Read vs search_pack

Real `claude -p --model haiku` runs on 10 questions (`queries.json`), 2 repetitions per setup, 3 in parallel. Setups: `N` grep and Read only, `B` search_pack from the 0.4.0 build, `A` search_pack from this branch. MCP servers ran as `context-guardian stdio --backend lite` so every run is BM25 only. Without `--backend lite` the stdio server picks Ollama and pulls `nomic-embed-text`.

- `runs.json` holds all 60 runs (turns, tool-result tokens, cost, wall time, gold coverage, tokens of each search_pack reply). Final answers are left out to keep it small.
- `static-before.json` and `static-after.json` are the no-agent pack measurements from `static.mjs`.
- The scripts contain paths from the machine they ran on (clones, the 0.4.0 build, `/tmp/cg-eval-cache-v2`). Edit the constants at the top before reusing them.
- Gold files and needle lines were chosen by hand with `rg` before any tool output was read. "Gold files named" checks the answer text for the gold file's basename.
