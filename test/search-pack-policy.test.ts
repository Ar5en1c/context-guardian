import { existsSync, readdirSync, readFileSync, mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { VectorStore } from '../src/index/store.js';
import { buildSearchPack } from '../src/retrieval/pack.js';
import { analyzeQuery, isDocPath, isTestPath, scoreMultiplier } from '../src/retrieval/rank-policy.js';
import { BM25_ONLY_RUNTIME } from '../src/retrieval/runtime.js';
import { createMCPService } from '../src/mcp/service.js';
import { LiteAdapter } from '../src/local-llm/lite.js';
import { exactTokens } from '../src/tokens.js';
import { checkCacheDirArg, syncWorkspace } from '../src/workspace/sync.js';
import { createProject, sampleModule, type TempProject } from './helpers/workspace.js';

const projects: TempProject[] = [];
const scratch: string[] = [];
afterEach(() => {
  while (projects.length > 0) projects.pop()!.cleanup();
  while (scratch.length > 0) rmSync(scratch.pop()!, { recursive: true, force: true });
});

async function synced(files: Record<string, string>) {
  const p = createProject({ git: true, files });
  projects.push(p);
  const store = new VectorStore();
  await syncWorkspace({ root: p.root, store });
  return { p, store };
}

function filler(count: number): Record<string, string> {
  return Object.fromEntries(Array.from({ length: count }, (_, i) => [`src/mod${i}.ts`, sampleModule(`mod${i}`, 8)]));
}

describe('rank policy: query analysis', () => {
  it('finds identifiers by shape and treats identifier-only queries as lookups', () => {
    expect(analyzeQuery('verifyFrameChain').identifiers).toEqual(['verifyFrameChain']);
    expect(analyzeQuery('DRAIN_CANDIDATE_LIMIT').lookup).toBe(true);
    expect(analyzeQuery('JwtTokenExpired').lookup).toBe(true);
    expect(analyzeQuery('where is parse_body defined').lookup).toBe(true);
    expect(analyzeQuery('find "compose" callers').lookup).toBe(true);
    expect(analyzeQuery('How does SmartRouter pick a router when one throws').lookup).toBe(false);
    expect(analyzeQuery('How does the Greenhouse aggregator dedupe jobs').identifiers).toEqual([]);
  });

  it('detects when the query asks for tests or docs', () => {
    expect(analyzeQuery('login flow').wantsTests).toBe(false);
    expect(analyzeQuery('login flow vitest mock').wantsTests).toBe(true);
    expect(analyzeQuery('runTests helper').wantsTests).toBe(false);
    expect(analyzeQuery('login readme').wantsDocs).toBe(true);
    expect(analyzeQuery('login changelog').wantsDocs).toBe(true);
    expect(analyzeQuery('login flow').wantsDocs).toBe(false);
  });

  it('classifies test and doc paths', () => {
    for (const p of ['src/a.test.ts', 'src/a.spec.tsx', 'src/__tests__/a.ts', 'test/a.ts', 'pkg/tests/a.py', 'x/fixtures/a.json', 'a_test.go', 'tests/test_a.py']) {
      expect(isTestPath(p), p).toBe(true);
    }
    for (const p of ['src/a.ts', 'src/latest/a.ts', 'src/contest.ts', 'src/testing-utils.ts']) expect(isTestPath(p), p).toBe(false);
    for (const p of ['README.md', 'docs/a.ts', 'a/b.mdx']) expect(isDocPath(p), p).toBe(true);
    expect(isDocPath('src/a.ts')).toBe(false);
  });

  it('applies 0.35x to tests, 0.45x to docs and 1.35x to definitions', () => {
    const chunk = (source: string, text = 'noise') => ({ id: source, text, label: 'code', startOffset: 0, endOffset: 1, metadata: { source } });
    const plain = analyzeQuery('session refresh');
    expect(scoreMultiplier(chunk('src/a.ts'), plain)).toBe(1);
    expect(scoreMultiplier(chunk('src/a.test.ts'), plain)).toBeCloseTo(0.35);
    expect(scoreMultiplier(chunk('docs/a.md'), plain)).toBeCloseTo(0.45);
    expect(scoreMultiplier(chunk('src/a.test.ts'), analyzeQuery('session refresh test'))).toBe(1);
    expect(scoreMultiplier(chunk('README.md'), analyzeQuery('session readme'))).toBe(1);
    const q = analyzeQuery('parseWidget options');
    expect(scoreMultiplier(chunk('src/a.ts', 'export function parseWidget(x) {}'), q)).toBeCloseTo(1.35);
    expect(scoreMultiplier(chunk('src/a.ts', 'parseWidget(x)'), q)).toBe(1);
    expect(scoreMultiplier(chunk('a.py', 'def parseWidget(x):'), q)).toBeCloseTo(1.35);
    expect(scoreMultiplier(chunk('a.go', 'func parseWidget(x int) {}'), q)).toBeCloseTo(1.35);
    expect(scoreMultiplier(chunk('a.rs', 'pub struct parseWidget {}'), q)).toBeCloseTo(1.35);
  });
});

describe('search_pack: adaptive stopping', () => {
  const files = () => ({
    ...filler(10),
    'src/dedup.ts': [
      'import { hash } from "./hash.js";',
      '',
      '/** Stable fingerprint used to drop duplicate postings. */',
      'export function computeDedupHash(job: { title: string; company: string }): string {',
      '  return hash(`${job.company}|${job.title}`.toLowerCase());',
      '}',
      '',
    ].join('\n'),
    'src/aggregate.ts': [
      'import { computeDedupHash } from "./dedup.js";',
      '',
      'export function aggregate(jobs: Array<{ title: string; company: string }>) {',
      '  const seen = new Set<string>();',
      '  for (const job of jobs) {',
      '    const key = computeDedupHash(job);',
      '    if (seen.has(key)) continue;',
      '    seen.add(key);',
      '  }',
      '  return seen.size;',
      '}',
      '',
    ].join('\n'),
    'src/aggregate.test.ts': 'import { computeDedupHash } from "./dedup.js";\nit("hashes", () => { expect(computeDedupHash({ title: "a", company: "b" })).toBeTruthy(); });\n',
    'docs/dedup.md': '# Dedup\n\ncomputeDedupHash is the fingerprint. computeDedupHash drops duplicates. computeDedupHash everywhere.\n',
  });

  it('answers an exact identifier with its definition and a call site, far under the budget', async () => {
    const { store } = await synced(files());
    const pack = await buildSearchPack({ store }, { query: 'computeDedupHash', maxTokens: 4000 });
    expect(pack.stats.mode).toBe('identifier');
    expect(pack.tokensReturned).toBeLessThan(1200);
    expect(pack.tokensReturned).toBeLessThanOrEqual(4000);
    expect(pack.tokensReturned).toBe(exactTokens(pack.text));
    expect(pack.citations[0].path).toBe('src/dedup.ts');
    expect(pack.text).toContain('export function computeDedupHash');
    expect(pack.citations.map((c) => c.path)).toContain('src/aggregate.ts');
    // tests and docs only repeat the name; they stay out while real code matches
    expect(pack.citations.some((c) => isTestPath(c.path) || isDocPath(c.path))).toBe(false);
  });

  it('prefers a real call site over a file that only imports the name', async () => {
    const { store } = await synced({
      'src/dedup.ts': 'export function fingerprintJob(job: string): string {\n  return job.toLowerCase();\n}\n',
      'src/a-importer.ts': 'import { fingerprintJob } from "./dedup.js";\nexport const unused = 1;\n',
      'src/z-user.ts': 'import { fingerprintJob } from "./dedup.js";\nexport function run(job: string) {\n  return fingerprintJob(job);\n}\n',
    });
    const pack = await buildSearchPack({ store }, { query: 'fingerprintJob', maxTokens: 2000, maxCallSites: 1 });
    expect(pack.stats.mode).toBe('identifier');
    expect(pack.citations.map((c) => c.path)).toEqual(['src/dedup.ts', 'src/z-user.ts']);
  });

  it('keeps the old fill-the-budget pack behind fillBudget', async () => {
    const { store } = await synced(files());
    const lean = await buildSearchPack({ store }, { query: 'computeDedupHash', maxTokens: 4000 });
    const full = await buildSearchPack({ store }, { query: 'computeDedupHash', maxTokens: 4000, fillBudget: true });
    expect(full.stats.mode).toBe('ranked');
    expect(full.tokensReturned).toBeGreaterThan(lean.tokensReturned);
    expect(full.tokensReturned).toBeLessThanOrEqual(4000);
  });

  it('falls back to the general path when the identifier is not in the index', async () => {
    const { store } = await synced(files());
    const pack = await buildSearchPack({ store }, { query: 'computeNothingHere', maxTokens: 1500 });
    expect(pack.stats.mode).toBe('ranked');
  });

  it('stops before a weak tail instead of padding to maxTokens, and never exceeds the ceiling', async () => {
    // One module matches every query word; the other twelve share only the generic words.
    const { store } = await synced({ ...filler(12), 'src/invoicing.ts': sampleModule('invoicing', 6).replaceAll('step', 'invoice reconcile ledger') });
    const query = 'invoicing invoice reconcile ledger payload';
    const lean = await buildSearchPack({ store }, { query, maxTokens: 4000 });
    const full = await buildSearchPack({ store }, { query, maxTokens: 4000, fillBudget: true });
    expect(lean.stats.relevanceDropped).toBeGreaterThan(0);
    expect(lean.tokensReturned).toBeLessThan(full.tokensReturned);
    expect(lean.tokensReturned).toBeLessThanOrEqual(4000);
    expect(full.tokensReturned).toBeLessThanOrEqual(4000);
    expect(lean.citations[0].path).toBe('src/invoicing.ts');
    for (const cap of [200, 300, 500]) {
      const small = await buildSearchPack({ store }, { query, maxTokens: cap, fillBudget: true });
      expect(small.tokensReturned).toBeLessThanOrEqual(cap);
    }
  });
});

describe('search_pack: tests and docs rank lower unless asked for', () => {
  const heavy = (word: string, n: number) => Array.from({ length: n }, (_, i) => `// ${word} refresh token rotation ${i}`).join('\n');
  const files = {
    'src/session.ts': 'export function rotateRefreshToken(token: string) {\n  // refresh token rotation happens here\n  return token + "x";\n}\n',
    'src/session.test.ts': `${heavy('test', 14)}\nit("refresh token rotation", () => {});\n`,
    'docs/session.md': `# Session\n\n${heavy('docs', 14)}\n`,
    ...filler(4),
  };
  const firstPath = (pack: Awaited<ReturnType<typeof buildSearchPack>>) => pack.citations[0].path;

  it('without the policy the repetitive test file wins; with it the implementation wins', async () => {
    const { store } = await synced(files);
    const q = 'refresh token rotation';
    const raw = await buildSearchPack({ store }, { query: q, maxTokens: 3000, rankPolicy: false });
    const policy = await buildSearchPack({ store }, { query: q, maxTokens: 3000 });
    expect(['src/session.test.ts', 'docs/session.md']).toContain(firstPath(raw));
    expect(firstPath(policy)).toBe('src/session.ts');
  });

  it('keeps tests in play when the query mentions tests', async () => {
    const { store } = await synced(files);
    const pack = await buildSearchPack({ store }, { query: 'refresh token rotation test', maxTokens: 3000 });
    expect(pack.citations.map((c) => c.path)).toContain('src/session.test.ts');
    expect(firstPath(pack)).toBe('src/session.test.ts');
  });

  it('keeps docs in play when the query mentions the readme or docs', async () => {
    const { store } = await synced(files);
    const pack = await buildSearchPack({ store }, { query: 'refresh token rotation readme', maxTokens: 3000 });
    expect(pack.citations.map((c) => c.path)).toContain('docs/session.md');
  });
});

describe('search_pack: symbol definitions rank above mere mentions', () => {
  it('boosts the file that declares the named symbol', async () => {
    const callers = Array.from({ length: 2 }, (_, i) => `const w${i} = parseWidget(input${i}, options);`).join('\n');
    const { store } = await synced({
      'src/callers.ts': `${callers}\n`,
      'src/widget.ts': 'export function parseWidget(raw: string, options = {}) {\n  return raw.trim();\n}\n',
      ...filler(3),
    });
    const q = 'parseWidget options';
    const raw = await buildSearchPack({ store }, { query: q, maxTokens: 2000, rankPolicy: false });
    const policy = await buildSearchPack({ store }, { query: q, maxTokens: 2000 });
    expect(raw.citations[0].path).toBe('src/callers.ts');
    expect(policy.citations[0].path).toBe('src/widget.ts');
  });
});

describe('search_pack tool: auto-sync and cacheDir', () => {
  const corpus = { 'src/a.ts': sampleModule('alpha', 4), 'src/b.ts': sampleModule('beta', 4) };

  it('sees an edit without a manual sync_workspace call', async () => {
    const p = createProject({ git: true, files: corpus });
    projects.push(p);
    const service = createMCPService(new LiteAdapter(), BM25_ONLY_RUNTIME);
    await service.executeToolCall('sync_workspace', { path: p.root });
    expect(await service.executeToolCall('search_pack', { query: 'zebraQuagga' })).not.toContain('=== src/a.ts');

    p.write('src/a.ts', 'export function zebraQuagga() { return "fresh-edit"; }\n');
    await new Promise((r) => setTimeout(r, 600)); // past the 500 ms debounce
    const text = await service.executeToolCall('search_pack', { query: 'zebraQuagga', maxTokens: 800 });
    expect(text).toContain('export function zebraQuagga');
    expect(text).toContain('src/a.ts');
  });

  it('searches the index as it is when autoSync is false', async () => {
    const p = createProject({ git: true, files: corpus });
    projects.push(p);
    const service = createMCPService(new LiteAdapter(), BM25_ONLY_RUNTIME);
    await service.executeToolCall('sync_workspace', { path: p.root });
    p.write('src/a.ts', 'export function zebraQuagga() { return "fresh-edit"; }\n');
    await new Promise((r) => setTimeout(r, 600));
    const text = await service.executeToolCall('search_pack', { query: 'zebraQuagga', maxTokens: 800, autoSync: false });
    expect(text).not.toContain('export function zebraQuagga');
  });

  it('indexes the folder named by path when nothing was synced yet', async () => {
    const p = createProject({ git: true, files: corpus });
    projects.push(p);
    const service = createMCPService(new LiteAdapter(), BM25_ONLY_RUNTIME);
    const text = await service.executeToolCall('search_pack', { query: 'betaStep2', path: p.root, maxTokens: 1500 });
    expect(text).toContain('=== src/b.ts:');
  });

  it('without a known workspace, search_pack just searches what is there', async () => {
    const service = createMCPService(new LiteAdapter(), BM25_ONLY_RUNTIME);
    expect(await service.executeToolCall('search_pack', { query: 'anything' })).toContain('No indexed content matched');
  });

  it('keeps the index files out of the project when cacheDir is given', async () => {
    const p = createProject({ git: true, files: corpus });
    projects.push(p);
    const cache = mkdtempSync(join(tmpdir(), 'cg-cache-'));
    scratch.push(cache);
    const service = createMCPService(new LiteAdapter(), BM25_ONLY_RUNTIME);
    const out = await service.executeToolCall('sync_workspace', { path: p.root, cacheDir: cache });
    expect(out).toContain('Workspace synced');
    expect(existsSync(join(p.root, '.context-guardian'))).toBe(false);
    expect(readdirSync(cache)).toContain('workspace-manifest.json');

    // auto-sync keeps using the same cache folder
    p.write('src/a.ts', 'export function quokkaProbe() { return 1; }\n');
    await new Promise((r) => setTimeout(r, 600));
    expect(await service.executeToolCall('search_pack', { query: 'quokkaProbe', maxTokens: 800 })).toContain('quokkaProbe');
    expect(existsSync(join(p.root, '.context-guardian'))).toBe(false);
    expect(JSON.parse(readFileSync(join(cache, 'workspace-manifest.json'), 'utf8')).files['src/a.ts']).toBeDefined();
  });

  it('refuses a cacheDir that is a system folder or holds other files', async () => {
    const foreign = mkdtempSync(join(tmpdir(), 'cg-foreign-'));
    scratch.push(foreign);
    writeFileSync(join(foreign, 'important.txt'), 'keep me');
    await expect(checkCacheDirArg(foreign)).rejects.toThrow('new or empty folder');
    await expect(checkCacheDirArg('/etc')).rejects.toThrow('cacheDir refused');
    await expect(checkCacheDirArg(join(foreign, 'important.txt'))).rejects.toThrow('not a directory');
    const p = createProject({ git: true, files: corpus });
    projects.push(p);
    const service = createMCPService(new LiteAdapter(), BM25_ONLY_RUNTIME);
    expect(await service.executeToolCall('sync_workspace', { path: p.root, cacheDir: foreign })).toContain('Error: cacheDir must be a new or empty folder');
    expect(readdirSync(foreign)).toEqual(['important.txt']);
  });
});
