import { afterEach, describe, expect, it, vi } from 'vitest';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { tokenize } from '../src/retrieval/tokenize.js';
import { Bm25Index } from '../src/retrieval/bm25.js';
import { reciprocalRankFusion } from '../src/retrieval/fusion.js';
import {
  CachedEmbedder,
  OllamaEmbedder,
  OpenAICompatibleEmbedder,
  TransformersEmbedder,
  defaultPromptsFor,
  shapeVector,
  type Embedder,
  type FeatureExtractor,
} from '../src/retrieval/embedders.js';
import { HttpReranker, type Reranker } from '../src/retrieval/reranker.js';
import { QueryRewriter, cleanKeywords } from '../src/retrieval/query-rewrite.js';
import { FileSummaryCache } from '../src/retrieval/summaries.js';
import { hybridSearch, rankFiles } from '../src/retrieval/hybrid.js';
import { createRetrievalRuntime } from '../src/retrieval/runtime.js';
import { VectorStore } from '../src/index/store.js';
import { chunkText } from '../src/index/chunker.js';
import { ConfigSchema } from '../src/config.js';
import { createMCPService } from '../src/mcp/service.js';
import type { LocalLLMAdapter } from '../src/local-llm/adapter.js';

/** Fake embedder: one dimension per concept, so tests can reason about cosine. */
class ConceptEmbedder implements Embedder {
  readonly name = 'fake:concepts';
  calls = { queries: 0, documents: 0 };
  constructor(private readonly concepts: string[][]) {}
  async embedQueries(texts: string[]) { this.calls.queries++; return texts.map((t) => this.vec(t)); }
  async embedDocuments(texts: string[]) { this.calls.documents++; return texts.map((t) => this.vec(t)); }
  private vec(text: string) {
    const lower = text.toLowerCase();
    return this.concepts.map((words) => (words.some((w) => lower.includes(w)) ? 1 : 0));
  }
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
}

function noGenerativeLLM(): LocalLLMAdapter & { calls: string[] } {
  const calls: string[] = [];
  const fail = (name: string) => async () => { calls.push(name); throw new Error(`${name} must not run on the query path`); };
  return {
    name: 'ollama',
    calls,
    isAvailable: async () => true,
    extractIntent: fail('extractIntent'),
    classifyChunks: fail('classifyChunks'),
    summarize: fail('summarize'),
    embed: fail('embed'),
    complete: fail('complete'),
  };
}

describe('tokenize', () => {
  it('splits camelCase and snake_case and keeps the joined identifier', () => {
    const tokens = tokenize('refreshToken in auth_service.ts');
    expect(tokens).toEqual(expect.arrayContaining(['refreshtoken', 'refresh', 'token', 'authservice', 'auth', 'service', 'ts']));
    expect(tokens).not.toContain('in');
  });

  it('handles acronyms', () => {
    expect(tokenize('parseHTTPResponse')).toEqual(expect.arrayContaining(['parse', 'http', 'response']));
  });
});

describe('Bm25Index', () => {
  it('ranks the document with the rarer matching term first', () => {
    const index = new Bm25Index();
    index.add('the server started and logged info');
    index.add('jwks fetch timeout in verifier');
    index.add('server info server info');
    const hits = index.search('jwks server');
    expect(hits[0].doc).toBe(1);
    expect(hits.map((h) => h.doc)).toContain(2);
  });

  it('respects filters and returns nothing for unknown terms', () => {
    const index = new Bm25Index();
    index.add('alpha beta');
    index.add('alpha gamma');
    expect(index.search('alpha', { filter: (d) => d === 1 }).map((h) => h.doc)).toEqual([1]);
    expect(index.search('zeta')).toEqual([]);
  });
});

describe('reciprocalRankFusion', () => {
  it('rewards keys ranked by both lists and breaks ties deterministically', () => {
    const fused = reciprocalRankFusion([{ keys: ['a', 'b', 'c'] }, { keys: ['d', 'b', 'e'] }]);
    expect(fused[0].key).toBe('b');
    const tie = reciprocalRankFusion([{ keys: ['x'] }, { keys: ['y'] }]);
    expect(tie.map((t) => t.key)).toEqual(['x', 'y']);
  });
});

describe('embedders', () => {
  it('uses model card prompts', () => {
    expect(defaultPromptsFor('nomic-embed-text').query).toBe('search_query: ');
    expect(defaultPromptsFor('google/embeddinggemma-300m').document).toBe('title: none | text: ');
    expect(defaultPromptsFor('Qwen/Qwen3-Embedding-0.6B').query).toContain('Instruct:');
    expect(defaultPromptsFor('Qwen/Qwen3-Embedding-0.6B').document).toBe('');
  });

  it('truncates Matryoshka vectors and renormalizes', () => {
    const v = shapeVector([3, 4, 12], 2);
    expect(v).toHaveLength(2);
    expect(v[0]).toBeCloseTo(0.6);
    expect(v[1]).toBeCloseTo(0.8);
  });

  it('OllamaEmbedder sends prefixed inputs to /api/embed', async () => {
    const fetchImpl = vi.fn(async (_url: string | URL | Request, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body));
      return jsonResponse({ embeddings: body.input.map(() => [1, 0, 0, 0]) });
    });
    const embedder = new OllamaEmbedder({ model: 'nomic-embed-text', endpoint: 'http://x:11434/', fetchImpl: fetchImpl as typeof fetch, dimensions: 2 });
    const [q] = await embedder.embedQueries(['find auth']);
    expect(q).toEqual([1, 0]);
    const [url, init] = fetchImpl.mock.calls[0];
    expect(String(url)).toBe('http://x:11434/api/embed');
    expect(JSON.parse(String(init?.body)).input).toEqual(['search_query: find auth']);
  });

  it('OpenAICompatibleEmbedder orders rows by index and sends the key', async () => {
    const fetchImpl = vi.fn(async () => jsonResponse({ data: [{ index: 1, embedding: [0, 1] }, { index: 0, embedding: [1, 0] }] }));
    const embedder = new OpenAICompatibleEmbedder({ model: 'm', endpoint: 'http://h/v1', apiKey: 'test-key', fetchImpl: fetchImpl as typeof fetch });
    const out = await embedder.embedDocuments(['a', 'b']);
    expect(out).toEqual([[1, 0], [0, 1]]);
    const init = fetchImpl.mock.calls[0][1] as RequestInit;
    expect((init.headers as Record<string, string>).Authorization).toBe('Bearer test-key');
  });

  it('TransformersEmbedder loads once, keeps downloads off, and embeds last-token models one at a time', async () => {
    const batches: number[] = [];
    const extractor: FeatureExtractor = async (texts, opts) => {
      batches.push(texts.length);
      expect(opts).toEqual({ pooling: 'last_token', normalize: true });
      return { tolist: () => texts.map(() => [0.5, 0.5]) };
    };
    const loader = vi.fn(async () => extractor);
    const embedder = new TransformersEmbedder({ model: 'onnx-community/Qwen3-Embedding-0.6B-ONNX', loader });
    await embedder.embedDocuments(['a', 'b', 'c']);
    await embedder.embedQueries(['q']);
    expect(loader).toHaveBeenCalledTimes(1);
    expect(loader.mock.calls[0][1]).toMatchObject({ allowDownload: false });
    expect(batches).toEqual([1, 1, 1, 1]);
  });

  it('CachedEmbedder only computes each text once per side', async () => {
    const inner = new ConceptEmbedder([['auth']]);
    const cached = new CachedEmbedder(inner);
    await cached.embedQueries(['auth']);
    await cached.embedQueries(['auth']);
    await cached.embedDocuments(['auth']);
    expect(inner.calls).toEqual({ queries: 1, documents: 1 });
  });
});

describe('HttpReranker', () => {
  it('parses Jina and Cohere style results', async () => {
    const fetchImpl = vi.fn(async () => jsonResponse({ results: [{ index: 1, relevance_score: 0.9 }, { index: 0, relevance_score: 0.1 }] }));
    const reranker = new HttpReranker({ endpoint: 'http://r/v1', model: 'Qwen3-Reranker-0.6B', fetchImpl: fetchImpl as typeof fetch });
    expect(await reranker.rerank('q', ['a', 'b'])).toEqual([{ index: 1, score: 0.9 }, { index: 0, score: 0.1 }]);
    expect(String(fetchImpl.mock.calls[0][0])).toBe('http://r/v1/rerank');
  });

  it('accepts the TEI array shape', async () => {
    const fetchImpl = vi.fn(async () => jsonResponse([{ index: 0, score: 0.2 }, { index: 1, score: 0.7 }]));
    const reranker = new HttpReranker({ endpoint: 'http://r', model: 'm', fetchImpl: fetchImpl as typeof fetch });
    expect((await reranker.rerank('q', ['a', 'b']))[0].index).toBe(1);
  });
});

describe('QueryRewriter', () => {
  it('keeps the original query, adds cleaned terms, and caches', async () => {
    const complete = vi.fn(async () => 'refreshToken, jwks.ts  auth <b>');
    const rewriter = new QueryRewriter(complete);
    expect(await rewriter.rewrite('auth refresh bug')).toBe('auth refresh bug refreshToken jwks.ts');
    expect(await rewriter.rewrite('auth refresh bug')).toBe('auth refresh bug refreshToken jwks.ts');
    expect(complete).toHaveBeenCalledTimes(1);
  });

  it('falls back to the original query when the model fails', async () => {
    const rewriter = new QueryRewriter(async () => { throw new Error('down'); });
    expect(await rewriter.rewrite('find the cache')).toBe('find the cache');
  });

  it('drops junk from model output', () => {
    expect(cleanKeywords('<think>x</think> foo foo bar!!', 'bar')).toEqual(['foo']);
  });
});

describe('FileSummaryCache', () => {
  let dir = '';
  afterEach(() => { if (dir && existsSync(dir)) rmSync(dir, { recursive: true, force: true }); });

  it('summarizes each distinct file content once and persists across instances', async () => {
    dir = mkdtempSync(join(tmpdir(), 'cg-summaries-'));
    const cachePath = join(dir, 'file-summaries.json');
    const summarize = vi.fn(async () => 'Verifies JWT access tokens against the JWKS endpoint.');
    const content = 'export function verify(token: string) {\n'.repeat(20);

    const first = new FileSummaryCache(summarize, { modelKey: 'm', cachePath });
    expect(await first.summaryFor('auth.ts', content)).toContain('JWT');
    expect(await first.summaryFor('auth.ts', content)).toContain('JWT');
    expect(await first.summaryFor('tiny.ts', 'x')).toBeNull();
    expect(summarize).toHaveBeenCalledTimes(1);

    const second = new FileSummaryCache(summarize, { modelKey: 'm', cachePath });
    expect(await second.summaryFor('auth.ts', content)).toContain('JWT');
    expect(summarize).toHaveBeenCalledTimes(1);
  });
});

describe('hybridSearch', () => {
  function buildStore(embedder?: ConceptEmbedder) {
    const store = new VectorStore();
    const docs = [
      { source: 'src/auth/verifier.ts', text: 'export async function verifyAccessToken(token) { const keys = await fetchJwks(); }' },
      { source: 'src/db/pool.ts', text: 'export function createPool(size) { return new Pool({ max: size }); }' },
      { source: 'docs/login.md', text: 'Users sign in with a password and receive a session cookie.' },
    ];
    const chunks = docs.flatMap((d) => chunkText(d.text, { source: d.source }));
    return { store, chunks, embedder };
  }

  it('runs BM25 only when no embedder is set, and matches path tokens', async () => {
    const { store, chunks } = buildStore();
    store.addBatch(chunks, chunks.map(() => []));
    const result = await hybridSearch(store, 'verifier jwks');
    expect(result.signals).toMatchObject({ bm25: true, dense: false, rerank: false });
    expect(result.hits[0].chunk.metadata.source).toBe('src/auth/verifier.ts');
  });

  it('lets embeddings find a match with no shared words', async () => {
    const embedder = new ConceptEmbedder([['login', 'sign in', 'password'], ['pool', 'database']]);
    const { store, chunks } = buildStore(embedder);
    store.addBatch(chunks, await embedder.embedDocuments(chunks.map((c) => c.text)));
    const result = await hybridSearch(store, 'how does login work', { embedder });
    expect(result.signals.dense).toBe(true);
    expect(result.hits[0].chunk.metadata.source).toBe('docs/login.md');
  });

  it('reranks the fused head and survives a reranker failure', async () => {
    const { store, chunks } = buildStore();
    store.addBatch(chunks, chunks.map(() => []));
    const reverse: Reranker = {
      name: 'fake',
      rerank: async (_q, docs) => docs.map((_, i) => ({ index: docs.length - 1 - i, score: 1 - i * 0.1 })),
    };
    const reranked = await hybridSearch(store, 'export function', { reranker: reverse });
    const plain = await hybridSearch(store, 'export function');
    expect(reranked.signals.rerank).toBe(true);
    expect(plain.hits.length).toBeGreaterThan(1);
    expect(reranked.hits.map((h) => h.chunk.metadata.source)).toEqual(plain.hits.map((h) => h.chunk.metadata.source).reverse());

    const broken: Reranker = { name: 'broken', rerank: async () => { throw new Error('offline'); } };
    const kept = await hybridSearch(store, 'export function', { reranker: broken });
    expect(kept.signals.rerank).toBe(false);
    expect(kept.hits.map((h) => h.chunk.id)).toEqual(plain.hits.map((h) => h.chunk.id));
  });

  it('collapses chunk hits to a ranked file list', async () => {
    const store = new VectorStore();
    const chunks = [
      ...chunkText('cache eviction policy\n\n'.repeat(200), { source: 'src/cache.ts', chunkSize: 300 }),
      ...chunkText('cache stats endpoint', { source: 'src/stats.ts' }),
    ];
    store.addBatch(chunks, chunks.map(() => []));
    const result = await hybridSearch(store, 'cache eviction', { limit: 40 });
    const files = rankFiles(result.hits, 5);
    expect(files[0].source).toBe('src/cache.ts');
    expect(files[0].hitCount).toBeGreaterThan(1);
    expect(new Set(files.map((f) => f.source)).size).toBe(files.length);
  });
});

describe('createRetrievalRuntime', () => {
  const base = ConfigSchema.parse({});

  it('auto uses BM25 only without a local backend', () => {
    const rt = createRetrievalRuntime({ retrieval: base.retrieval, localLlm: base.local_llm, llm: noGenerativeLLM(), llmAvailable: false });
    expect(rt.embedder).toBeUndefined();
    expect(rt.rewriter).toBeUndefined();
    expect(rt.summarizer).toBeUndefined();
  });

  it('auto reuses the Ollama embedding model when the backend is up', () => {
    const rt = createRetrievalRuntime({ retrieval: base.retrieval, localLlm: base.local_llm, llm: noGenerativeLLM(), llmAvailable: true });
    expect(rt.embedder?.name).toBe('ollama:nomic-embed-text');
    expect(rt.rewriter).toBeUndefined();
  });

  it('builds transformers, reranker, rewrite and summaries from config', () => {
    const cfg = ConfigSchema.parse({
      retrieval: {
        embedder: { provider: 'transformers', model: 'onnx-community/embeddinggemma-300m-ONNX', dimensions: 256 },
        reranker: { provider: 'http' },
        query_rewrite: true,
        index_summaries: true,
      },
    });
    const rt = createRetrievalRuntime({ retrieval: cfg.retrieval, localLlm: cfg.local_llm, llm: noGenerativeLLM(), llmAvailable: true, cwd: tmpdir() });
    expect(rt.embedder?.name).toBe('transformers:onnx-community/embeddinggemma-300m-ONNX');
    expect(rt.reranker?.name).toBe('http:Qwen3-Reranker-0.6B');
    expect(rt.rewriter).toBeDefined();
    expect(rt.summarizer).toBeDefined();
  });
});

describe('MCP query path', () => {
  it('indexes and searches without calling the generative model', async () => {
    const llm = noGenerativeLLM();
    const embedder = new ConceptEmbedder([['token', 'jwks', 'credential'], ['pool', 'database']]);
    const service = createMCPService(llm, { embedder, rrfK: 60, candidatePool: 50, rerankTopN: 20, notes: [] });

    await service.executeToolCall('index_content', { content: 'export function verifyAccessToken(token) { return fetchJwks(); }', source: 'src/auth/verifier.ts' });
    await service.executeToolCall('index_content', { content: 'export function createPool(size) { return new Pool(size); }', source: 'src/db/pool.ts' });
    await service.executeToolCall('index_content', { content: '2026-10-01T10:00:00Z ERROR pool exhausted after 30s', source: 'logs/app.log' });

    const files = await service.executeToolCall('search', { query: 'where are credentials checked', mode: 'files' });
    expect(files.split('\n')[1]).toContain('src/auth/verifier.ts');
    expect(files).toContain('embeddings');

    const chunks = await service.executeToolCall('search', { query: 'pool exhausted', label: 'log' });
    expect(chunks).toContain('logs/app.log');
    expect(chunks).not.toContain('src/db/pool.ts');

    await service.executeToolCall('summary', { topic: 'errors' });
    await service.executeToolCall('log_search', { query: 'pool' });
    expect(llm.calls).toEqual([]);
    expect(embedder.calls.documents).toBe(3);
  });
});

describe('proxy rewrite with a retrieval runtime', () => {
  it('builds the rewrite without calling the generative model', async () => {
    const { rewriteRequest } = await import('../src/proxy/rewriter.js');
    await import('../src/tools/register-all.js').then((m) => m.registerAllTools());
    const llm = noGenerativeLLM();
    const raw = [
      'Please fix the token refresh failure in the auth service.',
      ...Array.from({ length: 60 }, (_, i) => `2026-10-01T10:00:${String(i % 60).padStart(2, '0')}Z INFO request ok id=${i}`),
      '2026-10-01T10:01:00Z ERROR refreshToken rejected: jwks fetch timeout',
      'export async function refreshToken(token) { return verifyWithJwks(token); }',
    ].join('\n');
    const result = await rewriteRequest(
      raw,
      [{ role: 'user', content: raw }],
      llm,
      new VectorStore(),
      ['search', 'log_search', 'grep', 'summary'],
      4000,
      { retrieval: { rrfK: 60, candidatePool: 50, rerankTopN: 20, notes: [] } },
    );
    expect(result.goal.length).toBeGreaterThan(0);
    expect(result.chunksIndexed).toBeGreaterThan(0);
    expect(llm.calls).toEqual([]);
  });
});
