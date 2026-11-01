import type { LocalLLMAdapter } from '../local-llm/adapter.js';
import { LruCache, stableHash } from './cache.js';

/**
 * Embedding models used for retrieval. Queries and documents go through
 * separate calls because most current retrieval embedders expect different
 * prompts on each side.
 */
export interface Embedder {
  readonly name: string;
  embedQueries(texts: string[]): Promise<number[][]>;
  embedDocuments(texts: string[]): Promise<number[][]>;
}

export interface EmbeddingPrompts {
  query: string;
  document: string;
}

export type Pooling = 'mean' | 'cls' | 'last_token';

/**
 * Prompt prefixes recommended by each model card. Unknown models get none.
 * - nomic-embed-text: search_query / search_document task prefixes
 * - EmbeddingGemma: "task: code retrieval | query: " and "title: none | text: "
 * - Qwen3-Embedding: an instruction on the query side only
 */
export function defaultPromptsFor(model: string): EmbeddingPrompts {
  const m = model.toLowerCase();
  if (m.includes('nomic-embed')) {
    return { query: 'search_query: ', document: 'search_document: ' };
  }
  if (m.includes('embeddinggemma')) {
    return { query: 'task: code retrieval | query: ', document: 'title: none | text: ' };
  }
  if (m.includes('qwen3-embedding') || m.includes('qwen3_embedding')) {
    return {
      query: 'Instruct: Given a code search query, retrieve the files and code snippets that answer it\nQuery: ',
      document: '',
    };
  }
  return { query: '', document: '' };
}

export function defaultPoolingFor(model: string): Pooling {
  const m = model.toLowerCase();
  if (m.includes('qwen3-embedding') || m.includes('qwen3_embedding')) return 'last_token';
  return 'mean';
}

/** Truncate to the first `dimensions` values (Matryoshka models) and L2-normalize. */
export function shapeVector(vector: number[], dimensions?: number): number[] {
  const v = dimensions && dimensions > 0 && dimensions < vector.length ? vector.slice(0, dimensions) : vector.slice();
  let norm = 0;
  for (const x of v) norm += x * x;
  norm = Math.sqrt(norm);
  if (norm === 0) return v;
  return v.map((x) => x / norm);
}

interface PromptedEmbedderOptions {
  model: string;
  prompts?: Partial<EmbeddingPrompts>;
  dimensions?: number;
}

abstract class PromptedEmbedder implements Embedder {
  abstract readonly name: string;
  protected readonly model: string;
  protected readonly prompts: EmbeddingPrompts;
  protected readonly dimensions?: number;

  constructor(options: PromptedEmbedderOptions) {
    this.model = options.model;
    const defaults = defaultPromptsFor(options.model);
    this.prompts = {
      query: options.prompts?.query ?? defaults.query,
      document: options.prompts?.document ?? defaults.document,
    };
    this.dimensions = options.dimensions;
  }

  async embedQueries(texts: string[]): Promise<number[][]> {
    const raw = await this.embedRaw(texts.map((t) => this.prompts.query + t));
    return raw.map((v) => shapeVector(v, this.dimensions));
  }

  async embedDocuments(texts: string[]): Promise<number[][]> {
    const raw = await this.embedRaw(texts.map((t) => this.prompts.document + t));
    return raw.map((v) => shapeVector(v, this.dimensions));
  }

  protected abstract embedRaw(texts: string[]): Promise<number[][]>;
}

export class OllamaEmbedder extends PromptedEmbedder {
  readonly name: string;
  private readonly endpoint: string;

  constructor(options: PromptedEmbedderOptions & { endpoint: string; fetchImpl?: typeof fetch }) {
    super(options);
    this.endpoint = options.endpoint.replace(/\/$/, '');
    this.name = `ollama:${options.model}`;
    this.fetchImpl = options.fetchImpl ?? fetch;
  }

  private readonly fetchImpl: typeof fetch;

  protected async embedRaw(texts: string[]): Promise<number[][]> {
    if (texts.length === 0) return [];
    const res = await this.fetchImpl(`${this.endpoint}/api/embed`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ model: this.model, input: texts }),
      signal: AbortSignal.timeout(30000),
    });
    if (!res.ok) throw new Error(`Ollama embed failed: ${res.status}`);
    const data = (await res.json()) as { embeddings?: number[][] };
    const embeddings = data.embeddings ?? [];
    if (embeddings.length !== texts.length) {
      throw new Error(`Ollama embed returned ${embeddings.length} vectors for ${texts.length} inputs`);
    }
    return embeddings;
  }
}

export class OpenAICompatibleEmbedder extends PromptedEmbedder {
  readonly name: string;
  private readonly endpoint: string;
  private readonly apiKey?: string;
  private readonly fetchImpl: typeof fetch;

  constructor(options: PromptedEmbedderOptions & { endpoint: string; apiKey?: string; fetchImpl?: typeof fetch }) {
    super(options);
    this.endpoint = options.endpoint.replace(/\/$/, '');
    this.apiKey = options.apiKey;
    this.name = `openai-compatible:${options.model}`;
    this.fetchImpl = options.fetchImpl ?? fetch;
  }

  protected async embedRaw(texts: string[]): Promise<number[][]> {
    if (texts.length === 0) return [];
    const res = await this.fetchImpl(`${this.endpoint}/embeddings`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        ...(this.apiKey ? { Authorization: `Bearer ${this.apiKey}` } : {}),
      },
      body: JSON.stringify({ model: this.model, input: texts }),
      signal: AbortSignal.timeout(30000),
    });
    if (!res.ok) throw new Error(`Embeddings request failed: ${res.status}`);
    const data = (await res.json()) as { data?: Array<{ embedding?: number[]; index?: number }> };
    const rows = [...(data.data ?? [])];
    if (rows.length !== texts.length) {
      throw new Error(`Embeddings endpoint returned ${rows.length} vectors for ${texts.length} inputs`);
    }
    if (rows.every((row) => typeof row.index === 'number')) rows.sort((a, b) => a.index! - b.index!);
    return rows.map((row) => row.embedding ?? []);
  }
}

/** What a transformers.js feature-extraction pipeline returns when called. */
export type FeatureExtractor = (
  texts: string[],
  options: { pooling: Pooling; normalize: boolean },
) => Promise<{ tolist(): number[][] }>;

export interface TransformersLoadOptions {
  dtype?: string;
  cacheDir?: string;
  allowDownload: boolean;
}

export type TransformersLoader = (model: string, options: TransformersLoadOptions) => Promise<FeatureExtractor>;

/**
 * Loads `@huggingface/transformers` lazily. It is an optional dependency, so
 * nothing is imported until the first embedding call, and remote model
 * downloads stay off unless the config allows them.
 */
export const loadTransformersPipeline: TransformersLoader = async (model, options) => {
  const moduleName = '@huggingface/transformers';
  let mod: any;
  try {
    mod = await import(moduleName);
  } catch {
    throw new Error('The transformers embedder needs the optional package @huggingface/transformers. Install it with: npm install @huggingface/transformers');
  }
  if (options.cacheDir) mod.env.cacheDir = options.cacheDir;
  mod.env.allowRemoteModels = options.allowDownload;
  const extractor = await mod.pipeline('feature-extraction', model, options.dtype ? { dtype: options.dtype } : {});
  return extractor as FeatureExtractor;
};

export class TransformersEmbedder extends PromptedEmbedder {
  readonly name: string;
  private readonly pooling: Pooling;
  private readonly loader: TransformersLoader;
  private readonly loadOptions: TransformersLoadOptions;
  private readonly batchSize: number;
  private extractor: Promise<FeatureExtractor> | null = null;

  constructor(options: PromptedEmbedderOptions & {
    pooling?: Pooling;
    dtype?: string;
    cacheDir?: string;
    allowDownload?: boolean;
    batchSize?: number;
    loader?: TransformersLoader;
  }) {
    super(options);
    this.name = `transformers:${options.model}`;
    this.pooling = options.pooling ?? defaultPoolingFor(options.model);
    this.loader = options.loader ?? loadTransformersPipeline;
    this.loadOptions = {
      dtype: options.dtype,
      cacheDir: options.cacheDir,
      allowDownload: options.allowDownload ?? false,
    };
    // Last-token pooling reads the final position, which padding would corrupt
    // in a mixed-length batch, so those models embed one text at a time.
    this.batchSize = this.pooling === 'last_token' ? 1 : (options.batchSize ?? 16);
  }

  protected async embedRaw(texts: string[]): Promise<number[][]> {
    if (texts.length === 0) return [];
    if (!this.extractor) {
      this.extractor = this.loader(this.model, this.loadOptions);
      this.extractor.catch(() => { this.extractor = null; });
    }
    const extractor = await this.extractor;
    const out: number[][] = [];
    for (let i = 0; i < texts.length; i += this.batchSize) {
      const batch = texts.slice(i, i + this.batchSize);
      const tensor = await extractor(batch, { pooling: this.pooling, normalize: true });
      out.push(...tensor.tolist());
    }
    return out;
  }
}

/**
 * Wraps the legacy LocalLLMAdapter.embed call so older callers and tests keep
 * working. It applies no prompts, matching the previous behavior.
 */
export class LocalLLMEmbedder implements Embedder {
  readonly name: string;

  constructor(private readonly llm: LocalLLMAdapter) {
    this.name = `local-llm:${llm.name}`;
  }

  embedQueries(texts: string[]): Promise<number[][]> {
    return this.llm.embed(texts);
  }

  embedDocuments(texts: string[]): Promise<number[][]> {
    return this.llm.embed(texts);
  }
}

/** In-memory LRU cache in front of any embedder, keyed by side and text. */
export class CachedEmbedder implements Embedder {
  readonly name: string;
  private readonly cache: LruCache<number[]>;

  constructor(private readonly inner: Embedder, maxEntries = 8000) {
    this.name = inner.name;
    this.cache = new LruCache(maxEntries);
  }

  embedQueries(texts: string[]): Promise<number[][]> {
    return this.cached('q', texts, (misses) => this.inner.embedQueries(misses));
  }

  embedDocuments(texts: string[]): Promise<number[][]> {
    return this.cached('d', texts, (misses) => this.inner.embedDocuments(misses));
  }

  private async cached(side: string, texts: string[], compute: (texts: string[]) => Promise<number[][]>): Promise<number[][]> {
    const out: number[][] = new Array(texts.length);
    const missIndex: number[] = [];
    const keys = texts.map((text) => stableHash(this.inner.name, side, text));
    keys.forEach((key, i) => {
      const hit = this.cache.get(key);
      if (hit) out[i] = hit;
      else missIndex.push(i);
    });
    if (missIndex.length > 0) {
      const computed = await compute(missIndex.map((i) => texts[i]));
      missIndex.forEach((textIndex, j) => {
        const vector = computed[j] ?? [];
        out[textIndex] = vector;
        if (vector.length > 0) this.cache.set(keys[textIndex], vector);
      });
    }
    return out;
  }
}
