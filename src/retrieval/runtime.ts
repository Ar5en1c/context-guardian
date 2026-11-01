import { resolve } from 'node:path';
import type { Config } from '../config.js';
import type { LocalLLMAdapter } from '../local-llm/adapter.js';
import {
  CachedEmbedder,
  OllamaEmbedder,
  OpenAICompatibleEmbedder,
  TransformersEmbedder,
  type Embedder,
  type TransformersLoader,
} from './embedders.js';
import { HttpReranker, type Reranker } from './reranker.js';
import { QueryRewriter } from './query-rewrite.js';
import { FileSummaryCache } from './summaries.js';

export interface RetrievalRuntime {
  embedder?: Embedder;
  reranker?: Reranker;
  rewriter?: QueryRewriter;
  summarizer?: FileSummaryCache;
  rrfK: number;
  candidatePool: number;
  rerankTopN: number;
  notes: string[];
}

export const BM25_ONLY_RUNTIME: RetrievalRuntime = {
  rrfK: 60,
  candidatePool: 50,
  rerankTopN: 20,
  notes: ['BM25 only'],
};

export interface RetrievalRuntimeInput {
  retrieval: Config['retrieval'];
  localLlm: Config['local_llm'];
  llm: LocalLLMAdapter;
  /** Whether the configured local backend answered its health check. */
  llmAvailable: boolean;
  transformersLoader?: TransformersLoader;
  fetchImpl?: typeof fetch;
  cwd?: string;
}

export function createRetrievalRuntime(input: RetrievalRuntimeInput): RetrievalRuntime {
  const { retrieval, localLlm, llm } = input;
  const notes: string[] = [];
  const cacheDir = resolve(input.cwd ?? process.cwd(), retrieval.cache_dir);

  const embedder = createEmbedder(input, notes);
  const reranker = retrieval.reranker.provider === 'http'
    ? new HttpReranker({
      endpoint: retrieval.reranker.endpoint,
      model: retrieval.reranker.model,
      apiKey: retrieval.reranker.api_key,
      fetchImpl: input.fetchImpl,
    })
    : undefined;
  if (reranker) notes.push(`Reranker: ${reranker.name}`);

  const generative = input.llmAvailable && llm.name !== 'lite' && typeof llm.complete === 'function';
  let rewriter: QueryRewriter | undefined;
  if (retrieval.query_rewrite) {
    if (generative) {
      rewriter = new QueryRewriter((prompt, opts) => llm.complete!(prompt, opts), `${llm.name}:${localLlm.model}`);
      notes.push(`Query rewrite: ${localLlm.model}`);
    } else {
      notes.push('Query rewrite requested but no generative backend is available; skipped.');
    }
  }

  let summarizer: FileSummaryCache | undefined;
  if (retrieval.index_summaries) {
    if (generative) {
      summarizer = new FileSummaryCache((text, maxWords) => llm.summarize(text, maxWords), {
        modelKey: `${llm.name}:${localLlm.model}`,
        cachePath: resolve(cacheDir, 'file-summaries.json'),
      });
      notes.push(`Index-time summaries: ${localLlm.model}`);
    } else {
      notes.push('Index-time summaries requested but no generative backend is available; skipped.');
    }
  }

  return {
    embedder,
    reranker,
    rewriter,
    summarizer,
    rrfK: retrieval.rrf_k,
    candidatePool: retrieval.candidate_pool,
    rerankTopN: retrieval.reranker.top_n,
    notes,
  };
}

function createEmbedder(input: RetrievalRuntimeInput, notes: string[]): Embedder | undefined {
  const { retrieval, localLlm } = input;
  const cfg = retrieval.embedder;
  let provider = cfg.provider;

  if (provider === 'auto') {
    if (!input.llmAvailable || localLlm.backend === 'lite') {
      notes.push('Embeddings off: no local backend, using BM25 only.');
      return undefined;
    }
    provider = localLlm.backend === 'ollama' ? 'ollama' : 'openai-compatible';
  }
  if (provider === 'none') {
    notes.push('Embeddings off by config, using BM25 only.');
    return undefined;
  }

  const prompts = {
    ...(cfg.query_prefix !== undefined ? { query: cfg.query_prefix } : {}),
    ...(cfg.document_prefix !== undefined ? { document: cfg.document_prefix } : {}),
  };
  let embedder: Embedder;
  switch (provider) {
    case 'ollama':
      embedder = new OllamaEmbedder({
        model: cfg.model ?? localLlm.embed_model,
        endpoint: cfg.endpoint ?? (localLlm.backend === 'ollama' ? localLlm.endpoint : 'http://localhost:11434'),
        prompts,
        dimensions: cfg.dimensions,
        fetchImpl: input.fetchImpl,
      });
      break;
    case 'openai-compatible':
      embedder = new OpenAICompatibleEmbedder({
        model: cfg.model ?? localLlm.embed_model,
        endpoint: cfg.endpoint ?? localLlm.endpoint,
        apiKey: cfg.api_key ?? localLlm.api_key,
        prompts,
        dimensions: cfg.dimensions,
        fetchImpl: input.fetchImpl,
      });
      break;
    case 'transformers':
      embedder = new TransformersEmbedder({
        model: cfg.model ?? 'onnx-community/embeddinggemma-300m-ONNX',
        prompts,
        dimensions: cfg.dimensions,
        pooling: cfg.pooling,
        dtype: cfg.dtype,
        cacheDir: cfg.cache_dir,
        allowDownload: cfg.allow_download,
        loader: input.transformersLoader,
      });
      break;
    default:
      return undefined;
  }
  notes.push(`Embedder: ${embedder.name}`);
  return new CachedEmbedder(embedder);
}
