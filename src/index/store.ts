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
  // Removed entries leave an undefined slot so BM25 document ids stay aligned
  // with entry positions. compact() reclaims the slots.
  private entries: Array<IndexEntry | undefined> = [];
  private bm25 = new Bm25Index();
  private contentCount = 0;
  private removed = 0;
  private bySource = new Map<string, number[]>();

  clear() {
    this.entries = [];
    this.bm25.clear();
    this.contentCount = 0;
    this.removed = 0;
    this.bySource.clear();
  }

  get size() {
    return this.contentCount;
  }

  add(chunk: Chunk, embedding: number[], kind: EntryKind = 'content') {
    const index = this.entries.length;
    const source = chunk.metadata.source || '';
    this.entries.push({ chunk, embedding: embedding ?? [], kind });
    this.bm25.add(`${source}\n${chunk.text}`);
    if (kind === 'content') this.contentCount++;
    const slots = this.bySource.get(source);
    if (slots) slots.push(index);
    else this.bySource.set(source, [index]);
  }

  hasSource(source: string): boolean {
    return this.bySource.has(source);
  }

  /** Every source label that has at least one live entry. */
  sources(): string[] {
    return [...this.bySource.keys()];
  }

  /** Removes every entry (content and summary) filed under one source. Returns how many content chunks went. */
  removeSource(source: string): number {
    const slots = this.bySource.get(source);
    if (!slots) return 0;
    let contentRemoved = 0;
    for (const index of slots) {
      const entry = this.entries[index];
      if (!entry) continue;
      if (entry.kind === 'content') {
        this.contentCount--;
        contentRemoved++;
      }
      this.entries[index] = undefined;
      this.bm25.remove(index);
      this.removed++;
    }
    this.bySource.delete(source);
    this.compactIfSparse();
    return contentRemoved;
  }

  /** Content chunks of one source, in index order. */
  chunksForSource(source: string): Chunk[] {
    return (this.bySource.get(source) ?? [])
      .map((index) => this.entries[index])
      .filter((entry): entry is IndexEntry => entry !== undefined && entry.kind === 'content')
      .map((entry) => entry.chunk);
  }

  private compactIfSparse() {
    if (this.removed >= 512 && this.removed > this.entries.length / 2) this.compact();
  }

  /** Rebuilds the index without removed slots. Entry positions change. */
  compact() {
    if (this.removed === 0) return;
    const live = this.entries.filter((entry): entry is IndexEntry => entry !== undefined);
    this.clear();
    for (const entry of live) this.add(entry.chunk, entry.embedding, entry.kind);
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
      filter: filter ? (doc) => { const entry = this.entries[doc]; return entry !== undefined && filter(entry); } : undefined,
    }).map((hit) => ({ index: hit.doc, score: hit.score }));
  }

  denseSearch(queryEmbedding: number[], limit: number, filter?: (entry: IndexEntry) => boolean): EntryHit[] {
    if (!queryEmbedding.length) return [];
    const hits: EntryHit[] = [];
    this.entries.forEach((entry, index) => {
      if (!entry) return;
      if (entry.embedding.length !== queryEmbedding.length) return;
      if (filter && !filter(entry)) return;
      const score = cosineSimilarity(queryEmbedding, entry.embedding);
      if (score > 0) hits.push({ index, score });
    });
    hits.sort((a, b) => b.score - a.score || a.index - b.index);
    return hits.slice(0, limit);
  }

  search(queryEmbedding: number[], topK = 5, filter?: (chunk: Chunk) => boolean): Array<{ chunk: Chunk; score: number }> {
    const candidates = this.live().filter((e) => e.kind === 'content' && (!filter || filter(e.chunk)));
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
      return hits.map((hit) => ({ chunk: this.entries[hit.index]!.chunk, score: hit.score / top }));
    }

    const terms = query.toLowerCase().split(/\s+/).filter(Boolean);
    if (terms.length === 0) return [];
    const scored = this.live().filter(accept).map((entry) => {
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
    return this.live().filter((e) => e.kind === 'content').map((e) => e.chunk);
  }

  getSummaries(): Chunk[] {
    return this.live().filter((e) => e.kind === 'summary').map((e) => e.chunk);
  }

  getChunksByLabel(label: string): Chunk[] {
    return this.live().filter((e) => e.kind === 'content' && e.chunk.label === label).map((e) => e.chunk);
  }

  private live(): IndexEntry[] {
    return this.entries.filter((entry): entry is IndexEntry => entry !== undefined);
  }
}
