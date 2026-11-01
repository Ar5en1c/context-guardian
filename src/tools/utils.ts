import { Bm25Index } from '../retrieval/bm25.js';
import { reciprocalRankFusion } from '../retrieval/fusion.js';
import { embedderFor } from '../retrieval/indexer.js';
import type { ToolContext } from './registry.js';

export interface SearchChunk {
  text: string;
  label: string;
  source: string;
  startLine?: number;
}

export function collectSearchChunks(
  ctx: ToolContext,
  options: { includeSession?: boolean; sessionLimit?: number } = {},
): SearchChunk[] {
  const includeSession = options.includeSession ?? true;
  const sessionLimit = options.sessionLimit ?? 400;

  const live = ctx.store.getAllChunks().map((c) => ({
    text: c.text,
    label: c.label,
    source: c.metadata.source || 'live',
    startLine: Number(c.metadata.startLine) || undefined,
  }));

  const merged: SearchChunk[] = [...live];
  if (includeSession && ctx.sessionStore) {
    const persisted = ctx.sessionStore.getRecentChunks(sessionLimit, ctx.sessionId).map((c) => ({
      text: c.text,
      label: c.label,
      source: c.source || 'session',
    }));
    merged.push(...persisted);
  }

  const seen = new Set<string>();
  const deduped: SearchChunk[] = [];
  for (const chunk of merged) {
    const key = `${chunk.source}:${chunk.text.slice(0, 220)}`;
    if (seen.has(key)) continue;
    seen.add(key);
    deduped.push(chunk);
  }
  return deduped;
}

export function parseSourcePath(source: string): string {
  const cleaned = source.trim().replace(/\\/g, '/');
  if (!cleaned) return 'unknown';
  return cleaned.replace(/^\.?\//, '');
}

export function scoreTextMatch(query: string, text: string): number {
  const terms = query.toLowerCase().split(/\s+/).filter(Boolean);
  if (terms.length === 0) return 0;
  const lower = text.toLowerCase();
  let hits = 0;
  for (const t of terms) {
    if (lower.includes(t)) hits++;
  }
  return hits / terms.length;
}

/**
 * Search persisted session chunks. BM25 over recent rows, fused by reciprocal
 * rank with embedding similarity when an embedder is available. No
 * generative model runs here.
 */
export async function searchSessionHybrid(
  ctx: ToolContext,
  query: string,
  limit = 10,
  options: { labelAllowlist?: string[] } = {},
): Promise<Array<{ text: string; label: string; source: string; score: number }>> {
  if (!ctx.sessionStore) return [];
  const pool = Math.max(limit * 3, 30);
  const allow = options.labelAllowlist && options.labelAllowlist.length > 0
    ? new Set(options.labelAllowlist)
    : null;

  const rows = ctx.sessionStore.getRecentChunks(1500, ctx.sessionId);
  const keyOf = (row: { label: string; text: string }) => `${row.label}:${row.text.slice(0, 220)}`;
  const byKey = new Map<string, { text: string; label: string; source: string }>();
  const bm25 = new Bm25Index();
  const docKeys: string[] = [];
  for (const row of rows) {
    if (allow && !allow.has(row.label)) continue;
    const key = keyOf(row);
    if (byKey.has(key)) continue;
    byKey.set(key, row);
    docKeys.push(key);
    bm25.add(`${row.source}\n${row.text}`);
  }
  const lexical = bm25.search(query, { limit: pool }).map((hit) => docKeys[hit.doc]);

  let semantic: string[] = [];
  const embedder = embedderFor(ctx);
  if (embedder) {
    try {
      const [embedding] = await embedder.embedQueries([query]);
      if (embedding && embedding.some((v) => v !== 0)) {
        semantic = ctx.sessionStore
          .searchByEmbedding(embedding, pool, ctx.sessionId)
          .filter((row) => !allow || allow.has(row.label))
          .map((row) => {
            const key = keyOf(row);
            if (!byKey.has(key)) byKey.set(key, { text: row.text, label: row.label, source: row.source });
            return key;
          });
      }
    } catch {
      // keep lexical-only results
    }
  }

  const lists = [{ keys: lexical }];
  if (semantic.length > 0) lists.push({ keys: semantic });
  const fused = reciprocalRankFusion(lists, ctx.retrieval?.rrfK ?? 60).slice(0, limit);
  const top = fused[0]?.score || 1;
  // Scores are scaled to 0..1 against the best hit for display.
  return fused.map(({ key, score }) => {
    const row = byKey.get(key)!;
    return { text: row.text, label: row.label, source: row.source || 'session', score: score / top };
  });
}
