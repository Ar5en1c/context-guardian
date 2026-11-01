import type { Chunk } from './chunker.js';
import { cosineSimilarity } from './vector-math.js';
import { Bm25Index } from '../retrieval/bm25.js';

/** `summary` entries hold optional index-time file summaries. Only search sees them. */
export type EntryKind = 'content' | 'summary';

export interface IndexEntry {
  chunk: Chunk;
  embedding: number[];
  kind: EntryKind;
}

export interface EntryHit {
  index: number;
  score: number;
}

/**
 * In-memory index for one MCP session or proxy request. Every entry goes into
 * a BM25 index (source path plus text) and keeps its embedding, if any, for
 * dense search.
 */
export class VectorStore {
  private entries: IndexEntry[] = [];
  private bm25 = new Bm25Index();
  private contentCount = 0;

  clear() {
    this.entries = [];
    this.bm25.clear();
    this.contentCount = 0;
  }

  get size() {
    return this.contentCount;
  }

  add(chunk: Chunk, embedding: number[], kind: EntryKind = 'content') {
    this.entries.push({ chunk, embedding: embedding ?? [], kind });
    this.bm25.add(`${chunk.metadata.source || ''}\n${chunk.text}`);
    if (kind === 'content') this.contentCount++;
  }

  addBatch(chunks: Chunk[], embeddings: number[][]) {
    for (let i = 0; i < chunks.length; i++) {
      this.add(chunks[i], embeddings[i] ?? []);
    }
  }

  addSummary(source: string, text: string, embedding: number[] = []) {
    this.add({
      id: `summary:${source}`,
      text,
      label: 'summary',
      startOffset: 0,
      endOffset: text.length,
      metadata: { source, kind: 'summary' },
    }, embedding, 'summary');
  }

  entryAt(index: number): IndexEntry | undefined {
    return this.entries[index];
  }

  bm25Search(query: string, limit: number, filter?: (entry: IndexEntry) => boolean): EntryHit[] {
    return this.bm25.search(query, {
      limit,
      filter: filter ? (doc) => filter(this.entries[doc]) : undefined,
    }).map((hit) => ({ index: hit.doc, score: hit.score }));
  }

  denseSearch(queryEmbedding: number[], limit: number, filter?: (entry: IndexEntry) => boolean): EntryHit[] {
    if (!queryEmbedding.length) return [];
    const hits: EntryHit[] = [];
    this.entries.forEach((entry, index) => {
      if (entry.embedding.length !== queryEmbedding.length) return;
      if (filter && !filter(entry)) return;
      const score = cosineSimilarity(queryEmbedding, entry.embedding);
      if (score > 0) hits.push({ index, score });
    });
    hits.sort((a, b) => b.score - a.score || a.index - b.index);
    return hits.slice(0, limit);
  }

  search(queryEmbedding: number[], topK = 5, filter?: (chunk: Chunk) => boolean): Array<{ chunk: Chunk; score: number }> {
    const candidates = this.entries.filter((e) => e.kind === 'content' && (!filter || filter(e.chunk)));
    const scored = candidates.map((entry) => ({
      chunk: entry.chunk,
      score: cosineSimilarity(queryEmbedding, entry.embedding),
    }));
    scored.sort((a, b) => b.score - a.score);
    return scored.slice(0, topK);
  }

  /**
   * Keyword search over content chunks. Ranks with BM25 and scales scores to
   * 0..1 against the best hit. If BM25 finds nothing (for example a partial
   * word like "auth" against "authentication"), it falls back to substring
   * term matching so recall never drops below the old behavior.
   */
  searchByKeyword(query: string, topK = 10, filter?: (chunk: Chunk) => boolean): Array<{ chunk: Chunk; score: number }> {
    const accept = (entry: IndexEntry) => entry.kind === 'content' && (!filter || filter(entry.chunk));
    const hits = this.bm25Search(query, topK, accept);
    if (hits.length > 0) {
      const top = hits[0].score || 1;
      return hits.map((hit) => ({ chunk: this.entries[hit.index].chunk, score: hit.score / top }));
    }

    const terms = query.toLowerCase().split(/\s+/).filter(Boolean);
    if (terms.length === 0) return [];
    const scored = this.entries.filter(accept).map((entry) => {
      const lower = entry.chunk.text.toLowerCase();
      let matched = 0;
      for (const t of terms) {
        if (lower.includes(t)) matched++;
      }
      return { chunk: entry.chunk, score: matched / terms.length };
    });
    scored.sort((a, b) => b.score - a.score);
    return scored.filter((s) => s.score > 0).slice(0, topK);
  }

  getAllChunks(): Chunk[] {
    return this.entries.filter((e) => e.kind === 'content').map((e) => e.chunk);
  }

  getSummaries(): Chunk[] {
    return this.entries.filter((e) => e.kind === 'summary').map((e) => e.chunk);
  }

  getChunksByLabel(label: string): Chunk[] {
    return this.entries.filter((e) => e.kind === 'content' && e.chunk.label === label).map((e) => e.chunk);
  }
}
