// node static.mjs <distDir> <tag> [repos]   -- same metrics as the reality-check run.mjs, BM25 only, 4k default
import fs from 'node:fs';
import path from 'node:path';
const [DIST, TAG, REPOS = 'JAT,hono'] = process.argv.slice(2);
const SP = path.dirname(new URL(import.meta.url).pathname);
const { VectorStore } = await import(`${DIST}/index/store.js`);
const { syncWorkspace } = await import(`${DIST}/workspace/sync.js`);
const { buildSearchPack } = await import(`${DIST}/retrieval/pack.js`);
const ROOTS = { JAT: process.env.BENCH_LARGE_REPO || '/path/to/large-repo', hono: process.env.BENCH_HONO_REPO || '/tmp/claude-501/bench/repos/hono' };
const repos = REPOS.split(',');
const isTest = (p) => /(^|\/)(__tests__|tests?|e2e|fixtures)\/|\.(test|spec)\.[a-z]+$/i.test(p);
const isDoc = (p) => /\.(md|mdx)$/i.test(p);
const stores = {};
for (const r of repos) {
  const store = new VectorStore();
  const cacheDir = `/tmp/cg-eval-cache-v2/${TAG}-${r}`;
  fs.mkdirSync(cacheDir, { recursive: true });
  const rep = await syncWorkspace({ root: ROOTS[r], store, cacheDir, secrets: 'builtin' });
  console.error(`${TAG} synced ${r}: ${rep.timingMs.total}ms chunks=${store.size}`);
  stores[r] = store;
}
const out = { tag: TAG, queries: [], symbols: [] };
const extra = JSON.parse(process.env.PACK_OPTS || '{}');
for (const q of JSON.parse(fs.readFileSync(`${SP}/queries.json`, 'utf8')).filter((q) => repos.includes(q.repo))) {
  const pack = await buildSearchPack({ store: stores[q.repo] }, { query: q.q, maxTokens: 4000, ...extra });
  const files = new Set(pack.citations.map((c) => c.path));
  const body = pack.text.split('\n').slice(1).join('\n');
  out.queries.push({
    id: q.id, tokens: pack.tokensReturned, citations: pack.citations.length,
    fileRecall: q.gold.filter((g) => files.has(g.file)).length / q.gold.length,
    needleRecall: q.gold.filter((g) => body.includes(g.needle)).length / q.gold.length,
    tests: pack.citations.filter((c) => isTest(c.path)).length, docs: pack.citations.filter((c) => isDoc(c.path)).length,
    cites: pack.citations.map((c) => `${c.path.split('/').slice(-2).join('/')}:${c.startLine}-${c.endLine}`), mode: pack.stats?.mode, relDropped: pack.stats?.relevanceDropped,
  });
}
const sym = JSON.parse(fs.readFileSync(`${SP}/symbols.json`, 'utf8'));
for (const s of sym.filter((s) => repos.includes(s.repo))) {
  const pack = await buildSearchPack({ store: stores[s.repo] }, { query: s.q, maxTokens: 4000, ...extra });
  const body = pack.text.split('\n').slice(1).join('\n');
  out.symbols.push({ q: s.q, tokens: pack.tokensReturned, foundDef: body.includes(s.gold[0].needle), cites: pack.citations.map((c) => `${c.path.split('/').slice(-2).join('/')}:${c.startLine}-${c.endLine}`), mode: pack.stats?.mode });
}
fs.writeFileSync(`${SP}/static-${TAG}.json`, JSON.stringify(out, null, 1));
const m = (k) => (out.queries.reduce((a, b) => a + b[k], 0) / out.queries.length).toFixed(2);
for (const r of ['all']) console.log(TAG, 'meanTokens', m('tokens'), 'fileRecall', m('fileRecall'), 'needleRecall', m('needleRecall'), 'tests', out.queries.reduce((a, b) => a + b.tests, 0), 'docs', out.queries.reduce((a, b) => a + b.docs, 0), 'cites', out.queries.reduce((a, b) => a + b.citations, 0));
