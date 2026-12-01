import { afterEach, describe, expect, it } from 'vitest';
import { VectorStore } from '../src/index/store.js';
import { chunkText } from '../src/index/chunker.js';
import { indexChunks } from '../src/retrieval/indexer.js';
import { buildSearchPack, MIN_PACK_TOKENS } from '../src/retrieval/pack.js';
import type { Embedder } from '../src/retrieval/embedders.js';
import { createMCPService } from '../src/mcp/service.js';
import { LiteAdapter } from '../src/local-llm/lite.js';
import { BM25_ONLY_RUNTIME } from '../src/retrieval/runtime.js';
import { exactTokens } from '../src/tokens.js';
import { syncWorkspace } from '../src/workspace/sync.js';
import { createProject, sampleModule, type TempProject } from './helpers/workspace.js';

const projects: TempProject[] = [];
afterEach(() => {
  while (projects.length > 0) projects.pop()!.cleanup();
});

async function syncedProject(files: Record<string, string>) {
  const p = createProject({ git: true, files });
  projects.push(p);
  const store = new VectorStore();
  await syncWorkspace({ root: p.root, store });
  return { p, store };
}

const corpus = {
  'src/auth/login.ts': sampleModule('login', 10),
  'src/auth/session.ts': sampleModule('session', 10),
  'src/billing/invoice.ts': sampleModule('invoice', 10),
  'src/billing/refund.ts': sampleModule('refund', 10),
  'src/util/strings.ts': sampleModule('strings', 8),
  'README.md': '# Demo\n\nThe login flow checks the session token before billing runs.\n',
};

describe('search_pack: token budget', () => {
  it.each([300, 800, 2000, 6000])('never exceeds maxTokens=%i and reports the exact count', async (maxTokens) => {
    const { store } = await syncedProject(corpus);
    const pack = await buildSearchPack({ store }, { query: 'login validates the payload before the next step', maxTokens });
    expect(pack.tokensReturned).toBeLessThanOrEqual(maxTokens);
    expect(pack.tokensReturned).toBe(exactTokens(pack.text));
    expect(pack.citations.length).toBeGreaterThan(0);
  });

  it('fills a larger budget with more evidence than a smaller one', async () => {
    const { store } = await syncedProject(corpus);
    const small = await buildSearchPack({ store }, { query: 'invoice step payload', maxTokens: 400, fillBudget: true });
    // fillBudget keeps the old "spend the whole budget" behaviour. The default now stops when relevance drops off.
    const large = await buildSearchPack({ store }, { query: 'invoice step payload', maxTokens: 4000, fillBudget: true });
    expect(large.citations.length).toBeGreaterThan(small.citations.length);
    expect(large.tokensReturned).toBeGreaterThan(small.tokensReturned);
  });

  it('shortens a block at a clean boundary when it does not fit whole', async () => {
    const { store } = await syncedProject({ 'src/big.ts': sampleModule('big', 30) });
    const pack = await buildSearchPack({ store }, { query: 'big step payload', maxTokens: 300 });
    expect(pack.tokensReturned).toBeLessThanOrEqual(300);
    const truncated = pack.citations.find((c) => c.truncated);
    expect(truncated).toBeDefined();
    const body = pack.text.split('\n').slice(2).join('\n');
    expect(body).not.toMatch(/\n[^\n]*\bif \(trimmed\.length === 0\) \{\s*$/);
  });

  it('rejects budgets outside the allowed range instead of overrunning', async () => {
    const { store } = await syncedProject(corpus);
    await expect(buildSearchPack({ store }, { query: 'login', maxTokens: MIN_PACK_TOKENS - 1 })).rejects.toThrow('maxTokens');
    await expect(buildSearchPack({ store }, { query: '  ' })).rejects.toThrow('query is required');
  });
});

describe('search_pack: citations', () => {
  it('cites exact file:start-end ranges that match the file on disk', async () => {
    const { p, store } = await syncedProject(corpus);
    const { readFileSync } = await import('node:fs');
    const pack = await buildSearchPack({ store }, { query: 'refund step 4 payload', maxTokens: 3000 });
    expect(pack.citations.length).toBeGreaterThan(0);

    for (const c of pack.citations) {
      expect(c.citation).toBe(`${c.path}:${c.startLine}-${c.endLine}`);
      const fileLines = readFileSync(`${p.root}/${c.path}`, 'utf8').split('\n');
      const expected = fileLines.slice(c.startLine - 1, c.endLine).join('\n');
      expect(pack.text, c.citation).toContain(`=== ${c.citation}`);
      expect(pack.text, c.citation).toContain(expected);
    }
  });

  it('puts the matching file first', async () => {
    const { store } = await syncedProject(corpus);
    const pack = await buildSearchPack({ store }, { query: 'refundStep7', maxTokens: 2000 });
    expect(pack.citations[0].path).toBe('src/billing/refund.ts');
  });

  it('restricts results to pathPrefix', async () => {
    const { store } = await syncedProject(corpus);
    const pack = await buildSearchPack({ store }, { query: 'step payload validates', maxTokens: 6000, pathPrefix: './src/billing' });
    expect(pack.citations.length).toBeGreaterThan(0);
    expect(pack.citations.every((c) => c.path.startsWith('src/billing'))).toBe(true);
  });

  it('returns an empty pack with zero telemetry when nothing matches', async () => {
    const { store } = await syncedProject(corpus);
    const pack = await buildSearchPack({ store }, { query: 'zzzqqqxxx', maxTokens: 1000 });
    expect(pack.citations).toEqual([]);
    expect(pack.fullFileTokens).toBe(0);
    expect(pack.tokensSaved).toBe(0);
    expect(pack.savingsPct).toBe(0);
    expect(pack.text).toContain('No indexed content matched');
    expect(pack.tokensReturned).toBe(exactTokens(pack.text));
  });

  it('labels blocks with their symbol and adds an outline when includeSymbols is on', async () => {
    const { store } = await syncedProject(corpus);
    const plain = await buildSearchPack({ store }, { query: 'invoiceStep3', maxTokens: 3000 });
    const rich = await buildSearchPack({ store }, { query: 'invoiceStep3', maxTokens: 3000, includeSymbols: true });
    expect(plain.text).not.toContain('--- symbols ---');
    expect(rich.text).toContain('--- symbols ---');
    expect(rich.text).toMatch(/=== src\/billing\/invoice\.ts:\d+-\d+ \(function invoiceStep\d+\) ===/);
    expect(rich.tokensReturned).toBe(exactTokens(rich.text));
  });
});

describe('search_pack: overlapping ranges', () => {
  it('never returns the same line twice when stored chunks overlap', async () => {
    const lines = Array.from({ length: 60 }, (_, i) => `line ${i + 1} mentions cachekey and some filler words here`);
    const store = new VectorStore();
    // The legacy chunker overlaps neighbours by 200 characters.
    await indexChunks(chunkText(lines.join('\n'), { source: 'notes.txt', chunkSize: 500, overlap: 200 }), { store });

    const pack = await buildSearchPack({ store }, { query: 'cachekey', maxTokens: 6000 });
    expect(pack.stats.duplicatesDropped).toBeGreaterThan(0);

    const seen = new Set<number>();
    for (const c of pack.citations) {
      for (let line = c.startLine; line <= c.endLine; line++) {
        expect(seen.has(line), `line ${line} twice`).toBe(false);
        seen.add(line);
      }
    }
    const bodyLines = pack.text.split('\n').filter((l) => /^line \d+ mentions/.test(l));
    expect(new Set(bodyLines).size).toBe(bodyLines.length);
  });

  it('merges neighbouring chunks of one file into a single citation', async () => {
    const store = new VectorStore();
    const file = (start: number, end: number) => Array.from({ length: end - start + 1 }, (_, i) => `row ${start + i} widget`).join('\n');
    const base = (start: number, end: number): import('../src/index/chunker.js').Chunk => ({
      id: `w:${start}`,
      text: file(start, end),
      label: 'code',
      startOffset: 0,
      endOffset: 0,
      metadata: { source: 'w.ts', startLine: String(start), endLine: String(end), fileTokens: '999' },
    });
    store.add(base(1, 10), []);
    store.add(base(11, 20), []);
    store.add(base(40, 45), []);
    const pack = await buildSearchPack({ store }, { query: 'widget', maxTokens: 3000 });
    expect(pack.citations.map((c) => c.citation).sort()).toEqual(['w.ts:1-20', 'w.ts:40-45']);
  });

  it('caps how many pieces one file can contribute', async () => {
    const { store } = await syncedProject({ 'only.ts': sampleModule('only', 40) });
    const pack = await buildSearchPack({ store }, { query: 'only step payload', maxTokens: 20000, maxPerFile: 2 });
    expect(pack.stats.considered).toBeGreaterThan(2);
    // Adjacent pieces may merge, but at most two pieces were taken.
    expect(pack.citations.reduce((n, c) => n + (c.endLine - c.startLine + 1), 0)).toBeLessThan(200);
  });
});

describe('search_pack: savings telemetry', () => {
  it('compares tokensReturned with the whole files the citations come from', async () => {
    const { p, store } = await syncedProject(corpus);
    const { readFileSync } = await import('node:fs');
    const pack = await buildSearchPack({ store }, { query: 'login step payload', maxTokens: 600, pathPrefix: 'src/auth/login' });

    const expectedFull = [...new Set(pack.citations.map((c) => c.path))]
      .reduce((sum, path) => sum + exactTokens(readFileSync(`${p.root}/${path}`, 'utf8')), 0);
    expect(pack.fullFileTokens).toBe(expectedFull);
    expect(pack.tokensSaved).toBe(Math.max(0, pack.fullFileTokens - pack.tokensReturned));
    expect(pack.savingsPct).toBe(Math.round((pack.tokensSaved / pack.fullFileTokens) * 1000) / 10);
    expect(pack.savingsPct).toBeGreaterThan(0);
    expect(pack.savingsPct).toBeLessThan(100);
    expect(pack.text).toContain(`tokensReturned=${pack.tokensReturned}`);
    expect(pack.text).toContain(`fullFileTokens=${pack.fullFileTokens}`);
    expect(pack.text).toContain(`tokensSaved=${pack.tokensSaved}`);
    expect(pack.text).toContain(`savingsPct=${pack.savingsPct}`);
  });

  it('sums whole-file cost once per file even with several citations', async () => {
    const { store } = await syncedProject({ 'one.ts': sampleModule('one', 30) });
    const pack = await buildSearchPack({ store }, { query: 'one step payload', maxTokens: 5000, maxPerFile: 4 });
    const fileTokens = Number(store.chunksForSource('one.ts')[0].metadata.fileTokens);
    expect(new Set(pack.citations.map((c) => c.path)).size).toBe(1);
    expect(pack.fullFileTokens).toBe(fileTokens);
  });

  it('never reports negative savings for a tiny file', async () => {
    const { store } = await syncedProject({ 'tiny.ts': 'export const answer = 42;\n' });
    const pack = await buildSearchPack({ store }, { query: 'answer', maxTokens: 500 });
    expect(pack.tokensSaved).toBe(0);
    expect(pack.savingsPct).toBe(0);
  });

  it('falls back to summing stored chunks for content indexed without file metadata', async () => {
    const store = new VectorStore();
    const text = Array.from({ length: 300 }, (_, i) => `legacy row ${i} gadget`).join('\n');
    await indexChunks(chunkText(text, { source: 'legacy.log', chunkSize: 400, overlap: 0 }), { store });
    const pack = await buildSearchPack({ store }, { query: 'gadget', maxTokens: 300 });
    expect(pack.fullFileTokens).toBeGreaterThan(pack.tokensReturned);
  });
});

describe('search_pack: ranking signals', () => {
  it('fuses embeddings with BM25 when an embedder is supplied', async () => {
    const embedder: Embedder = {
      name: 'fake',
      embedQueries: async () => [[1, 0]],
      embedDocuments: async (texts) => texts.map((t) => (t.includes('semantic') ? [1, 0] : [0, 1])),
    };
    const store = new VectorStore();
    await indexChunks([
      { id: 'a', text: 'plain words about nothing relevant', label: 'code', startOffset: 0, endOffset: 1, metadata: { source: 'a.ts', startLine: '1', endLine: '1' } },
      { id: 'b', text: 'semantic neighbour with other vocabulary', label: 'code', startOffset: 0, endOffset: 1, metadata: { source: 'b.ts', startLine: '1', endLine: '1' } },
    ], { store, embedder });
    const pack = await buildSearchPack({ store, embedder }, { query: 'unrelated query terms', maxTokens: 500 });
    expect(pack.signals.dense).toBe(true);
    expect(pack.citations.map((c) => c.path)).toContain('b.ts');
    expect(pack.text.split('\n')[0]).toContain('bm25+embeddings');
  });
});

describe('MCP tools: sync_workspace then search_pack', () => {
  it('lists both tools and answers a question in one call', async () => {
    const p = createProject({ git: true, files: corpus });
    projects.push(p);
    const service = createMCPService(new LiteAdapter(), BM25_ONLY_RUNTIME);
    const names = service.getToolsPayload().map((t) => t.name);
    expect(names).toEqual(expect.arrayContaining(['sync_workspace', 'search_pack']));
    const packSchema = service.getToolsPayload().find((t) => t.name === 'search_pack')!.inputSchema;
    expect(Object.keys(packSchema.properties)).toEqual(['query', 'maxTokens', 'pathPrefix', 'includeSymbols', 'path', 'autoSync', 'cacheDir', 'fillBudget']);
    expect(packSchema.required).toEqual(['query']);

    const synced = await service.executeToolCall('sync_workspace', { path: p.root });
    expect(synced).toContain('Workspace synced');
    expect(synced).toContain('added 6');

    const text = await service.executeToolCall('search_pack', { query: 'session step payload', maxTokens: 1500, pathPrefix: 'src/auth' });
    expect(text).toContain('=== src/auth/session.ts:');
    expect(text).toMatch(/\[pack\] citations=\d+ tokensReturned=\d+ fullFileTokens=\d+ tokensSaved=\d+ savingsPct=[\d.]+ maxTokens=1500/);
    // Lite mode appends a note to other tools; search_pack stays exactly inside its ceiling.
    expect(exactTokens(text)).toBeLessThanOrEqual(1500);
    expect(text).not.toContain('[lite mode');

    p.write('src/auth/session.ts', 'export function sessionRewritten() { return "fresh"; }\n');
    const again = await service.executeToolCall('sync_workspace', { path: p.root });
    expect(again).toContain('modified 1');
    const fresh = await service.executeToolCall('search_pack', { query: 'sessionRewritten', maxTokens: 800 });
    expect(fresh).toContain('sessionRewritten');
    const stale = await service.executeToolCall('search_pack', { query: 'sessionStep3', maxTokens: 800 });
    expect(stale).not.toContain('sessionStep3(input');
  });

  it('returns readable errors instead of throwing', async () => {
    const service = createMCPService(new LiteAdapter(), BM25_ONLY_RUNTIME);
    expect(await service.executeToolCall('search_pack', {})).toBe('Error: query is required');
    expect(await service.executeToolCall('search_pack', { query: 'x', maxTokens: 10 })).toContain('maxTokens must be between');
    expect(await service.executeToolCall('sync_workspace', { path: '/no/such/dir' })).toContain('Error: Workspace path is not a directory');
  });

  it('matches pathPrefix on directory boundaries so src/auth does not match src/authz', async () => {
    const { store } = await syncedProject({
      'src/auth/login.ts': 'export function loginCheck() { return "auth_only_marker"; }\n',
      'src/authz/policy.ts': 'export function authzCheck() { return "auth_only_marker"; }\n',
    });
    const pack = await buildSearchPack({ store }, { query: 'auth_only_marker', maxTokens: 2000, pathPrefix: 'src/auth' });
    expect(pack.citations.map((c) => c.path)).toEqual(['src/auth/login.ts']);
  });
});
