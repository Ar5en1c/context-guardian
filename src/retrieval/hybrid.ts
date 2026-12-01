import type { Chunk } from '../index/chunker.js';
import type { EntryKind, IndexEntry, VectorStore } from '../index/store.js';
import { log } from '../display/logger.js';
import type { Embedder } from './embedders.js';
import type { Reranker } from './reranker.js';
import type { QueryRewriter } from './query-rewrite.js';
import { reciprocalRankFusion } from './fusion.js';

export interface HybridSearchOptions {
  limit?: number;
  /** How many candidates each ranker contributes before fusion. */
  candidatePool?: number;
  rrfK?: number;
  embedder?: Embedder;
  reranker?: Reranker;
  rerankTopN?: number;
  rewriter?: QueryRewriter;
  includeSummaries?: boolean;
  filter?: (chunk: Chunk, kind: EntryKind) => boolean;
  /**
   * Multiplier on each candidate's raw BM25 and dense score, applied before ranking
   * (for example to down-rank tests). 1 leaves a chunk alone. Candidates are fetched
   * 3x wider so a penalised chunk can fall out and a boosted one can climb in.
   */
  adjust?: (chunk: Chunk) => number;
}

export interface HybridHit {
  chunk: Chunk;
  kind: EntryKind;
  score: number;
  bm25Rank?: number;
  denseRank?: number;
  rerankScore?: number;
  /** Raw BM25 score after `adjust`, when BM25 ranked this chunk. Comparable across hits of one query. */
  bm25Score?: number;
}

export interface HybridSearchResult {
  query: string;
  hits: HybridHit[];
  signals: { bm25: boolean; dense: boolean; rerank: boolean; rewritten: boolean };
}

/**
 * Deterministic query path: BM25 over source path plus text, fused with
 * embedding similarity by reciprocal rank fusion when an embedder is set,
 * then an optional reranker over the fused head. No generative model runs
 * here unless query rewriting was turned on.
 */
export async function hybridSearch(store: VectorStore, rawQuery: string, options: HybridSearchOptions = {}): Promise<HybridSearchResult> {
  const limit = options.limit ?? 10;
  const pool = Math.max(limit, options.candidatePool ?? 50);
  const includeSummaries = options.includeSummaries ?? true;
  const accept = (entry: IndexEntry) =>
    (entry.kind === 'content' || includeSummaries) && (!options.filter || options.filter(entry.chunk, entry.kind));

  let query = rawQuery;
  let rewritten = false;
  if (options.rewriter) {
    const expanded = await options.rewriter.rewrite(rawQuery);
    rewritten = expanded !== rawQuery;
    query = expanded;
  }

  const widen = options.adjust ? 3 : 1;
  const adjustHits = (raw: Array<{ index: number; score: number }>) => {
    if (!options.adjust) return raw;
    const adjusted: Array<{ index: number; score: number }> = [];
    for (const hit of raw) {
      const entry = store.entryAt(hit.index);
      if (entry) adjusted.push({ index: hit.index, score: hit.score * options.adjust(entry.chunk) });
    }
    return adjusted.sort((a, b) => b.score - a.score || a.index - b.index).slice(0, pool);
  };

  const bm25 = adjustHits(store.bm25Search(query, pool * widen, accept));

  let dense: Array<{ index: number; score: number }> = [];
  if (options.embedder) {
    try {
      // Embed the user's own words; keyword expansion helps BM25 more than vectors.
      const [vector] = await options.embedder.embedQueries([rawQuery]);
      dense = adjustHits(store.denseSearch(vector ?? [], pool * widen, accept));
    } catch (err) {
      log('warn', `Query embedding failed, using BM25 only: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  const bm25Rank = new Map(bm25.map((hit, i) => [hit.index, i + 1]));
  const bm25Score = new Map(bm25.map((hit) => [hit.index, hit.score]));
  const denseRank = new Map(dense.map((hit, i) => [hit.index, i + 1]));
  const lists = [{ keys: bm25.map((h) => h.index) }];
  if (dense.length > 0) lists.push({ keys: dense.map((h) => h.index) });
  const fused = reciprocalRankFusion(lists, options.rrfK ?? 60);

  let hits: HybridHit[] = [];
  for (const { key, score } of fused) {
    const entry = store.entryAt(key);
    // A concurrent sync can remove an entry between ranking and lookup.
    if (!entry) continue;
    hits.push({
      chunk: entry.chunk,
      kind: entry.kind,
      score,
      bm25Rank: bm25Rank.get(key),
      denseRank: denseRank.get(key),
      bm25Score: bm25Score.get(key),
    });
  }

  let reranked = false;
  if (options.reranker && hits.length > 1) {
    const headSize = Math.min(hits.length, options.rerankTopN ?? 20);
    const head = hits.slice(0, headSize);
    try {
      const order = await options.reranker.rerank(rawQuery, head.map((h) => h.chunk.text), headSize);
      const seen = new Set<number>();
      const reorderedHead: HybridHit[] = [];
      for (const { index, score } of order) {
        if (seen.has(index)) continue;
        seen.add(index);
        reorderedHead.push({ ...head[index], rerankScore: score });
      }
      head.forEach((hit, i) => { if (!seen.has(i)) reorderedHead.push(hit); });
      hits = [...reorderedHead, ...hits.slice(headSize)];
      reranked = true;
    } catch (err) {
      log('warn', `Rerank failed, keeping fused order: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  return {
    query,
    hits: hits.slice(0, limit),
    signals: { bm25: bm25.length > 0, dense: dense.length > 0, rerank: reranked, rewritten },
  };
}

export interface RankedFile {
  source: string;
  score: number;
  bestHit: HybridHit;
  hitCount: number;
}

/**
 * Collapses chunk hits to files. A file takes the rank of its best chunk,
 * which is the usual way to score file localization from chunk retrieval.
 */
export function rankFiles(hits: HybridHit[], limit = 5): RankedFile[] {
  const files = new Map<string, RankedFile>();
  for (const hit of hits) {
    const source = hit.chunk.metadata.source || 'unknown';
    const existing = files.get(source);
    if (existing) {
      existing.hitCount++;
      continue;
    }
    files.set(source, { source, score: hit.rerankScore ?? hit.score, bestHit: hit, hitCount: 1 });
  }
  return [...files.values()].slice(0, limit);
}
