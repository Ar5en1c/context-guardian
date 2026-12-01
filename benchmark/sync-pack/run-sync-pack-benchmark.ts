#!/usr/bin/env tsx
/**
 * Measures sync_workspace and search_pack on real repositories.
 *
 *   npm run bench:sync -- --repo context-guardian=. --repo hono=/path/to/hono
 *
 * Each repository is cloned into a temp folder first, so the run never edits
 * your working tree. Everything printed here is measured on the machine that
 * runs it.
 */
import { execFileSync } from 'node:child_process';
import { appendFileSync, mkdirSync, mkdtempSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { cpus, tmpdir, totalmem } from 'node:os';
import { join, resolve } from 'node:path';
import { performance } from 'node:perf_hooks';
import { VectorStore } from '../../src/index/store.js';
import { hybridSearch, rankFiles } from '../../src/retrieval/hybrid.js';
import { buildSearchPack } from '../../src/retrieval/pack.js';
import { exactTokens } from '../../src/tokens.js';
import { APP_VERSION } from '../../src/version.js';
import { syncWorkspace } from '../../src/workspace/sync.js';
import { QUERIES, type BenchQuery } from './queries.js';

type SecretsMode = 'auto' | 'builtin';

interface Stat {
  n: number;
  median: number;
  p95: number;
  min: number;
  max: number;
  mean: number;
}

function stat(values: number[]): Stat {
  const sorted = [...values].sort((a, b) => a - b);
  const at = (p: number) => sorted[Math.min(sorted.length - 1, Math.floor(p * sorted.length))];
  return {
    n: values.length,
    median: round(sorted.length % 2 ? sorted[(sorted.length - 1) / 2] : (sorted[sorted.length / 2 - 1] + sorted[sorted.length / 2]) / 2),
    p95: round(at(0.95)),
    min: round(sorted[0]),
    max: round(sorted[sorted.length - 1]),
    mean: round(values.reduce((a, b) => a + b, 0) / values.length),
  };
}

function round(v: number, digits = 1): number {
  const f = 10 ** digits;
  return Math.round(v * f) / f;
}

async function timed<T>(fn: () => Promise<T>): Promise<{ ms: number; value: T }> {
  const start = performance.now();
  const value = await fn();
  return { ms: performance.now() - start, value };
}

function cloneRepo(source: string): string {
  const dir = mkdtempSync(join(tmpdir(), 'cg-bench-'));
  execFileSync('git', ['clone', '-q', '--no-hardlinks', source, dir], { stdio: 'pipe' });
  return dir;
}

function pickEditable(root: string, count: number): string[] {
  const files = execFileSync('git', ['ls-files', '*.ts'], { cwd: root, encoding: 'utf8' }).split('\n').filter(Boolean);
  const sized = files
    .filter((f) => !f.endsWith('.test.ts') && !f.includes('benchmark/'))
    .map((f) => ({ f, size: statSync(join(root, f)).size }))
    .filter(({ size }) => size > 2_000 && size < 40_000)
    .map(({ f }) => f);
  const step = Math.max(1, Math.floor(sized.length / count));
  return Array.from({ length: count }, (_, i) => sized[(i * step) % sized.length]);
}

async function benchSync(root: string, secrets: SecretsMode) {
  const cacheDir = mkdtempSync(join(tmpdir(), 'cg-bench-cache-'));
  const store = new VectorStore();
  const base = { root, cacheDir, secrets } as const;

  const cold = await timed(() => syncWorkspace({ ...base, store }));
  const files = cold.value.counts.trackedFiles;
  const chunks = store.size;

  const noChange: number[] = [];
  for (let i = 0; i < 20; i++) noChange.push((await timed(() => syncWorkspace({ ...base, store }))).ms);

  // Let the racy-timestamp window pass so the no-change numbers above are not dominated by re-hashing.
  await new Promise((r) => setTimeout(r, 2200));
  const settled: number[] = [];
  for (let i = 0; i < 20; i++) settled.push((await timed(() => syncWorkspace({ ...base, store }))).ms);

  const edits = pickEditable(root, 12);
  const oneEdit: number[] = [];
  for (const file of edits.slice(0, 10)) {
    appendFileSync(join(root, file), `\n// bench edit ${Date.now()}\nexport const benchEdit${oneEdit.length} = ${oneEdit.length};\n`);
    const run = await timed(() => syncWorkspace({ ...base, store }));
    if (run.value.modified.length !== 1) throw new Error(`expected 1 modified file, saw ${run.value.modified.length}`);
    oneEdit.push(run.ms);
  }

  const addOne: number[] = [];
  for (let i = 0; i < 5; i++) {
    writeFileSync(join(root, `bench-added-${i}.ts`), `export function benchAdded${i}() {\n  return ${i};\n}\n`);
    const run = await timed(() => syncWorkspace({ ...base, store }));
    if (run.value.added.length !== 1) throw new Error(`expected 1 added file, saw ${run.value.added.length}`);
    addOne.push(run.ms);
  }

  const deleteOne: number[] = [];
  for (let i = 0; i < 5; i++) {
    rmSync(join(root, `bench-added-${i}.ts`));
    const run = await timed(() => syncWorkspace({ ...base, store }));
    if (run.value.deleted.length !== 1) throw new Error(`expected 1 deleted file, saw ${run.value.deleted.length}`);
    deleteOne.push(run.ms);
  }

  const batch: number[] = [];
  for (let round = 0; round < 3; round++) {
    const set = pickEditable(root, 40).slice(round * 10, round * 10 + 10);
    for (const file of set) appendFileSync(join(root, file), `\n// batch edit ${round}\n`);
    const run = await timed(() => syncWorkspace({ ...base, store }));
    if (run.value.modified.length !== set.length) throw new Error(`expected ${set.length} modified, saw ${run.value.modified.length}`);
    batch.push(run.ms);
  }

  const fresh = new VectorStore();
  const hydrate = await timed(() => syncWorkspace({ ...base, store: fresh }));

  const full = await timed(() => syncWorkspace({ ...base, store: new VectorStore(), full: true }));

  rmSync(cacheDir, { recursive: true, force: true });
  return {
    secrets,
    scanners: cold.value.scanners,
    files,
    chunks,
    coldSyncMs: round(cold.ms),
    noChangeJustAfterSyncMs: stat(noChange),
    noChangeMs: stat(settled),
    oneFileEditMs: stat(oneEdit),
    oneFileAddMs: stat(addOne),
    oneFileDeleteMs: stat(deleteOne),
    tenFileEditMs: stat(batch),
    freshSessionLoadMs: round(hydrate.ms),
    freshSessionHydrated: hydrate.value.counts.hydrated,
    forcedFullSyncMs: round(full.ms),
    redactions: cold.value.redactions.count,
    sensitiveSkipped: cold.value.sensitiveSkipped.length,
  };
}

async function benchPack(root: string, name: string, queries: BenchQuery[]) {
  const cacheDir = mkdtempSync(join(tmpdir(), 'cg-bench-cache-'));
  const store = new VectorStore();
  await syncWorkspace({ root, store, cacheDir });

  const hit = (paths: string[], expected: string[]) => paths.some((p) => expected.some((e) => p.startsWith(e)));
  const budgets = [2000, 4000];
  const rows: Array<Record<string, unknown>> = [];
  for (const q of queries) {
    const row: Record<string, unknown> = { query: q.query, expected: q.expected };

    const search = await hybridSearch(store, q.query, { limit: 50, candidatePool: 50 });
    const topFiles = rankFiles(search.hits, 5);
    const topFileTokens = topFiles.reduce((sum, f) => {
      const chunk = store.chunksForSource(f.source)[0];
      return sum + (Number(chunk?.metadata.fileTokens) || 0);
    }, 0);
    row.top5Files = topFiles.map((f) => f.source);
    row.top5FilesHit = hit(topFiles.map((f) => f.source), q.expected);
    row.top5FilesTokens = topFileTokens;
    row.top1FileHit = topFiles[0] ? hit([topFiles[0].source], q.expected) : false;

    for (const budget of budgets) {
      const times: number[] = [];
      let pack = await buildSearchPack({ store }, { query: q.query, maxTokens: budget });
      for (let i = 0; i < 5; i++) {
        pack = await buildSearchPack({ store }, { query: q.query, maxTokens: budget });
        times.push(pack.stats.latencyMs);
      }
      if (pack.tokensReturned > budget || pack.tokensReturned !== exactTokens(pack.text)) {
        throw new Error(`budget or count violated for "${q.query}" at ${budget}`);
      }
      row[`pack${budget}`] = {
        hit: hit(pack.citations.map((c) => c.path), q.expected),
        firstHitRank: pack.citations.findIndex((c) => q.expected.some((e) => c.path.startsWith(e))) + 1 || null,
        citations: pack.citations.map((c) => c.citation),
        tokensReturned: pack.tokensReturned,
        fullFileTokens: pack.fullFileTokens,
        tokensSaved: pack.tokensSaved,
        savingsPct: pack.savingsPct,
        latencyMs: stat(times).median,
      };
    }
    rows.push(row);
  }

  const summary = (budget: number) => {
    const list = rows.map((r) => r[`pack${budget}`] as { hit: boolean; tokensReturned: number; fullFileTokens: number; tokensSaved: number; savingsPct: number; latencyMs: number });
    return {
      budget,
      queries: list.length,
      hitRate: round(list.filter((p) => p.hit).length / list.length, 3),
      meanTokensReturned: round(list.reduce((s, p) => s + p.tokensReturned, 0) / list.length, 0),
      meanFullFileTokens: round(list.reduce((s, p) => s + p.fullFileTokens, 0) / list.length, 0),
      tokensSavedTotalPct: round((1 - list.reduce((s, p) => s + p.tokensReturned, 0) / list.reduce((s, p) => s + p.fullFileTokens, 0)) * 100, 1),
      meanSavingsPct: round(list.reduce((s, p) => s + p.savingsPct, 0) / list.length, 1),
      latencyMs: stat(list.map((p) => p.latencyMs)),
    };
  };
  const top5 = {
    top1FileHitRate: round(rows.filter((r) => r.top1FileHit).length / rows.length, 3),
    top5FilesHitRate: round(rows.filter((r) => r.top5FilesHit).length / rows.length, 3),
    meanTop5FilesTokens: round(rows.reduce((s, r) => s + (r.top5FilesTokens as number), 0) / rows.length, 0),
  };
  rmSync(cacheDir, { recursive: true, force: true });
  return { name, chunks: store.size, summaries: budgets.map(summary), rankedFiles: top5, rows };
}

function parseRepos(argv: string[]): Array<{ name: string; source: string }> {
  const out: Array<{ name: string; source: string }> = [];
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--repo' && argv[i + 1]) {
      const [name, ...rest] = argv[++i].split('=');
      out.push({ name, source: resolve(rest.join('=')) });
    }
  }
  return out.length > 0 ? out : [{ name: 'context-guardian', source: resolve('.') }];
}

function gitInfo(dir: string) {
  const run = (...args: string[]) => execFileSync('git', args, { cwd: dir, encoding: 'utf8' }).trim();
  return { head: run('rev-parse', 'HEAD'), date: run('log', '-1', '--format=%cI') };
}

function markdown(report: ReturnType<typeof buildReport> extends Promise<infer R> ? R : never): string {
  const m = report.machine;
  const lines: string[] = [
    '# sync_workspace and search_pack benchmark',
    '',
    `Version ${report.version}, run on ${report.generatedAt.slice(0, 10)}. ${m.cpu}, ${m.memoryGb} GB RAM, Node ${m.node}, ${m.platform}.`,
    `Search was BM25 only, with no embedder or reranker. Every number below comes from this run. Timings are wall clock for the whole call, git spawns and disk reads included.`,
    '',
  ];
  for (const repo of report.repos) {
    lines.push(`## ${repo.name}`, '', `Cloned at ${repo.git.head.slice(0, 10)} (${repo.git.date.slice(0, 10)}). ${repo.pack.chunks} chunks.`, '');
    lines.push('### sync_workspace', '', '| Step | secrets: auto | secrets: builtin only |', '|---|---|---|');
    const [a, b] = repo.sync;
    const row = (label: string, pick: (s: typeof a) => string) => lines.push(`| ${label} | ${pick(a)} | ${pick(b)} |`);
    row('Files / chunks', (s) => `${s.files} / ${s.chunks}`);
    row('Scanners', (s) => s.scanners.join(' + '));
    row('First sync, empty index', (s) => `${s.coldSyncMs} ms`);
    row('No changes, right after a sync (median, p95)', (s) => `${s.noChangeJustAfterSyncMs.median} ms, ${s.noChangeJustAfterSyncMs.p95} ms`);
    row('No changes, settled (median, p95)', (s) => `${s.noChangeMs.median} ms, ${s.noChangeMs.p95} ms`);
    row('One file edited (median, p95, n=10)', (s) => `${s.oneFileEditMs.median} ms, ${s.oneFileEditMs.p95} ms`);
    row('One file added (median, n=5)', (s) => `${s.oneFileAddMs.median} ms`);
    row('One file deleted (median, n=5)', (s) => `${s.oneFileDeleteMs.median} ms`);
    row('Ten files edited (median, n=3)', (s) => `${s.tenFileEditMs.median} ms`);
    row('New session, index loaded from saved state', (s) => `${s.freshSessionLoadMs} ms`);
    row('Forced full re-index', (s) => `${s.forcedFullSyncMs} ms`);
    lines.push('', '### search_pack', '');
    lines.push('| Budget | Queries | Answer file cited | Mean tokens returned | Mean tokens of the cited whole files | Tokens saved overall | Latency p50 / p95 |', '|---|---|---|---|---|---|---|');
    for (const s of repo.pack.summaries) {
      lines.push(`| ${s.budget} | ${s.queries} | ${(s.hitRate * 100).toFixed(1)}% | ${s.meanTokensReturned} | ${s.meanFullFileTokens} | ${s.tokensSavedTotalPct}% | ${s.latencyMs.median} ms / ${s.latencyMs.p95} ms |`);
    }
    const r = repo.pack.rankedFiles;
    lines.push('', `For comparison, ranking whole files with the same search: the answer file is first in ${(r.top1FileHitRate * 100).toFixed(1)}% of queries and in the top 5 in ${(r.top5FilesHitRate * 100).toFixed(1)}%. Reading all five costs ${r.meanTop5FilesTokens} tokens on average.`, '');
    lines.push('<details><summary>Per query</summary>', '', '| Query | Cited | Tokens returned | Whole files | Saved |', '|---|---|---|---|---|');
    for (const q of repo.pack.rows) {
      const p = q.pack4000 as { hit: boolean; tokensReturned: number; fullFileTokens: number; savingsPct: number };
      lines.push(`| ${q.query} | ${p.hit ? 'yes' : 'no'} | ${p.tokensReturned} | ${p.fullFileTokens} | ${p.savingsPct}% |`);
    }
    lines.push('', '</details>', '');
  }
  lines.push('## Method', '',
    '- Each repository is cloned into a temp folder. Edits, adds and deletes happen in the clone.',
    '- Edits append a few lines to existing TypeScript files. Adds and deletes use one small file each.',
    '- Tokens are counted with gpt-tokenizer (an OpenAI tokenizer), so they approximate other models.',
    '- "Tokens of the cited whole files" is what reading those files in full would cost. It is the baseline for the saved figure, and it is not an agent trace.',
    '- Questions and answer files are hand written by the maintainer (see benchmark/sync-pack/queries.ts). The sets are small and are a sanity check, not a leaderboard.',
    '- Search was BM25 only. Embeddings and a reranker were not part of this run, so these numbers are the floor for the default install.',
  );
  return lines.join('\n');
}

async function buildReport(repos: Array<{ name: string; source: string }>) {
  const out = [];
  for (const repo of repos) {
    const queries = QUERIES[repo.name];
    if (!queries) throw new Error(`No queries for "${repo.name}". Add them to benchmark/sync-pack/queries.ts.`);
    console.log(`\n== ${repo.name} (${repo.source})`);
    const git = gitInfo(repo.source);
    const sync = [];
    for (const secrets of ['auto', 'builtin'] as const) {
      const clone = cloneRepo(repo.source);
      console.log(`  sync benchmark, secrets=${secrets}`);
      sync.push(await benchSync(clone, secrets));
      rmSync(clone, { recursive: true, force: true });
    }
    const clone = cloneRepo(repo.source);
    console.log('  search_pack benchmark');
    const pack = await benchPack(clone, repo.name, queries);
    rmSync(clone, { recursive: true, force: true });
    out.push({ name: repo.name, source: repo.source, git, sync, pack });
  }
  return {
    version: APP_VERSION,
    generatedAt: new Date().toISOString(),
    machine: { cpu: cpus()[0]?.model ?? 'unknown', cores: cpus().length, memoryGb: Math.round(totalmem() / 1024 ** 3), node: process.version, platform: `${process.platform} ${process.arch}` },
    embeddings: 'off',
    repos: out,
  };
}

async function main() {
  const repos = parseRepos(process.argv.slice(2));
  const report = await buildReport(repos);
  const outDir = resolve(import.meta.dirname ?? '.', 'results');
  mkdirSync(outDir, { recursive: true });
  writeFileSync(join(outDir, 'results.json'), JSON.stringify(report, null, 2));
  writeFileSync(join(outDir, 'RESULTS.md'), `${markdown(report)}\n`);
  console.log(`\nWrote ${join(outDir, 'RESULTS.md')}`);
}

void main();
