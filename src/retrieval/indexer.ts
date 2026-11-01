import type { Chunk } from '../index/chunker.js';
import type { VectorStore } from '../index/store.js';
import type { SessionStore } from '../index/session-store.js';
import type { LocalLLMAdapter } from '../local-llm/adapter.js';
import { heuristicClassify } from '../local-llm/heuristics.js';
import { log } from '../display/logger.js';
import { LocalLLMEmbedder, type Embedder } from './embedders.js';
import type { RetrievalRuntime } from './runtime.js';

const EMBED_BATCH = 64;

/**
 * Embedder for a tool call. A configured runtime wins; without one, older
 * callers keep the previous behavior of embedding through the local LLM
 * adapter, and lite mode gets none.
 */
export function embedderFor(ctx: { llm: LocalLLMAdapter; retrieval?: RetrievalRuntime }): Embedder | undefined {
  if (ctx.retrieval) return ctx.retrieval.embedder;
  if (ctx.llm.name === 'lite') return undefined;
  return new LocalLLMEmbedder(ctx.llm);
}

/**
 * Index chunks without a generative model: heuristic labels, document
 * embeddings when an embedder is set, then the live store and the optional
 * session store.
 */
export async function indexChunks(
  chunks: Chunk[],
  target: {
    store: VectorStore;
    embedder?: Embedder;
    sessionStore?: SessionStore;
    sessionId?: string;
  },
): Promise<{ embedded: number }> {
  for (const chunk of chunks) {
    if (!chunk.label || chunk.label === 'other') chunk.label = heuristicClassify(chunk.text);
  }

  const embeddings: number[][] = chunks.map(() => []);
  let embedded = 0;
  if (target.embedder) {
    for (let i = 0; i < chunks.length; i += EMBED_BATCH) {
      const batch = chunks.slice(i, i + EMBED_BATCH);
      try {
        const vectors = await target.embedder.embedDocuments(batch.map((c) => c.text));
        vectors.forEach((v, j) => {
          embeddings[i + j] = v ?? [];
          if (v?.length) embedded++;
        });
      } catch (err) {
        log('warn', `Embedding failed for ${batch.length} chunks, indexing them for BM25 only: ${err instanceof Error ? err.message : String(err)}`);
      }
    }
  }

  target.store.addBatch(chunks, embeddings);
  if (target.sessionStore) {
    target.sessionStore.addChunks(chunks, embeddings, target.sessionId);
  }
  return { embedded };
}

/**
 * Optional index-time file summaries. Each summary is cached by content, so a
 * re-index costs nothing, and it is stored as a separate searchable entry.
 */
export async function indexFileSummaries(
  files: Array<{ source: string; content: string }>,
  target: { store: VectorStore; retrieval?: RetrievalRuntime },
): Promise<number> {
  const summarizer = target.retrieval?.summarizer;
  if (!summarizer) return 0;
  let added = 0;
  for (const file of files) {
    const summary = await summarizer.summaryFor(file.source, file.content);
    if (!summary) continue;
    let embedding: number[] = [];
    if (target.retrieval?.embedder) {
      try {
        [embedding] = await target.retrieval.embedder.embedDocuments([summary]);
      } catch {
        embedding = [];
      }
    }
    target.store.addSummary(file.source, summary, embedding ?? []);
    added++;
  }
  return added;
}
