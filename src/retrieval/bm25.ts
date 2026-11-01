import { tokenize } from './tokenize.js';

export interface Bm25Options {
  k1?: number;
  b?: number;
}

export interface Bm25Hit {
  doc: number;
  score: number;
}

/**
 * Small in-process BM25 index (Okapi BM25 with the Lucene IDF, which is never
 * negative). Documents get sequential ids in insertion order.
 */
export class Bm25Index {
  private readonly k1: number;
  private readonly b: number;
  private postings = new Map<string, Map<number, number>>();
  private docLengths: number[] = [];
  private totalLength = 0;

  constructor(options: Bm25Options = {}) {
    this.k1 = options.k1 ?? 1.2;
    this.b = options.b ?? 0.75;
  }

  get size(): number {
    return this.docLengths.length;
  }

  clear() {
    this.postings.clear();
    this.docLengths = [];
    this.totalLength = 0;
  }

  add(text: string): number {
    return this.addTokens(tokenize(text));
  }

  addTokens(tokens: string[]): number {
    const doc = this.docLengths.length;
    this.docLengths.push(tokens.length);
    this.totalLength += tokens.length;
    for (const token of tokens) {
      let posting = this.postings.get(token);
      if (!posting) {
        posting = new Map();
        this.postings.set(token, posting);
      }
      posting.set(doc, (posting.get(doc) ?? 0) + 1);
    }
    return doc;
  }

  search(query: string, options: { limit?: number; filter?: (doc: number) => boolean } = {}): Bm25Hit[] {
    const limit = options.limit ?? 10;
    const n = this.docLengths.length;
    if (n === 0) return [];
    const terms = [...new Set(tokenize(query))];
    if (terms.length === 0) return [];

    const avgdl = this.totalLength / n || 1;
    const scores = new Map<number, number>();
    for (const term of terms) {
      const posting = this.postings.get(term);
      if (!posting) continue;
      const df = posting.size;
      const idf = Math.log(1 + (n - df + 0.5) / (df + 0.5));
      for (const [doc, tf] of posting) {
        if (options.filter && !options.filter(doc)) continue;
        const norm = tf + this.k1 * (1 - this.b + this.b * (this.docLengths[doc] / avgdl));
        scores.set(doc, (scores.get(doc) ?? 0) + idf * ((tf * (this.k1 + 1)) / norm));
      }
    }

    return [...scores.entries()]
      .map(([doc, score]) => ({ doc, score }))
      .sort((a, b) => b.score - a.score || a.doc - b.doc)
      .slice(0, limit);
  }
}
