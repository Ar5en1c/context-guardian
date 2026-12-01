import type { Chunk } from '../index/chunker.js';
import type { VectorStore } from '../index/store.js';
import { exactTokens } from '../tokens.js';
import { hybridSearch } from './hybrid.js';
import type { Embedder } from './embedders.js';
import type { Reranker } from './reranker.js';
import type { QueryRewriter } from './query-rewrite.js';

export interface SearchPackRuntime {
  store: VectorStore;
  embedder?: Embedder;
  reranker?: Reranker;
  rewriter?: QueryRewriter;
  rrfK?: number;
  candidatePool?: number;
  rerankTopN?: number;
}

export interface SearchPackOptions {
  query: string;
  /** Hard ceiling on the tokens of the returned text, telemetry line included. */
  maxTokens?: number;
  /** Only files whose path starts with this prefix, for example `src/auth`. */
  pathPrefix?: string;
  /** Label each citation with its enclosing symbol and add a symbol outline of the cited files. */
  includeSymbols?: boolean;
  /** Ranked chunks considered before packing. Default 40. */
  candidates?: number;
  /** Most pieces taken from one file, so one file cannot eat the budget. Default 4. */
  maxPerFile?: number;
}

export interface PackCitation {
  path: string;
  startLine: number;
  endLine: number;
  /** `path:start-end`, ready to paste into a file read. */
  citation: string;
  symbol?: string;
  tokens: number;
  /** Best rank among the chunks merged into this citation (1 is best). */
  rank: number;
  truncated: boolean;
}

export interface SearchPackResult {
  query: string;
  maxTokens: number;
  /** What the agent reads: evidence, then one telemetry line. */
  text: string;
  citations: PackCitation[];
  /** Tokens in `text`, counted on the exact string returned. */
  tokensReturned: number;
  /** Tokens of the whole files the citations come from: what reading them one by one would cost. */
  fullFileTokens: number;
  tokensSaved: number;
  savingsPct: number;
  signals: { bm25: boolean; dense: boolean; rerank: boolean; rewritten: boolean };
  stats: { considered: number; duplicatesDropped: number; budgetDropped: number; latencyMs: number };
}

export const MIN_PACK_TOKENS = 200;
export const DEFAULT_PACK_TOKENS = 4000;
export const MAX_PACK_TOKENS = 100_000;

interface Piece {
  path: string;
  start: number;
  end: number;
  lines: string[];
  symbol?: string;
  rank: number;
  tokens: number;
  truncated: boolean;
}

export async function buildSearchPack(runtime: SearchPackRuntime, options: SearchPackOptions): Promise<SearchPackResult> {
  const started = performance.now();
  const query = options.query.trim();
  const maxTokens = Math.floor(options.maxTokens ?? DEFAULT_PACK_TOKENS);
  if (!query) throw new Error('query is required');
  if (!Number.isFinite(maxTokens) || maxTokens < MIN_PACK_TOKENS || maxTokens > MAX_PACK_TOKENS) {
    throw new Error(`maxTokens must be between ${MIN_PACK_TOKENS} and ${MAX_PACK_TOKENS}`);
  }
  const prefix = normalizePrefix(options.pathPrefix);
  const maxPerFile = Math.max(1, options.maxPerFile ?? 4);
  const withSymbols = options.includeSymbols === true;

  const search = await hybridSearch(runtime.store, query, {
    limit: options.candidates ?? 40,
    candidatePool: runtime.candidatePool,
    rrfK: runtime.rrfK,
    embedder: runtime.embedder,
    reranker: runtime.reranker,
    rerankTopN: runtime.rerankTopN,
    rewriter: runtime.rewriter,
    includeSummaries: false,
    filter: prefix
      ? (chunk) => {
          const src = chunk.metadata.source || '';
          return src === prefix || src.startsWith(`${prefix}/`) || src.startsWith(`${prefix}.`);
        }
      : undefined,
  });

  // Reserve room for the telemetry line and the header so the body search starts inside the budget.
  const reserve = 70;
  const bodyBudget = maxTokens - reserve;

  const covered = new Map<string, Array<[number, number]>>();
  const perFile = new Map<string, number>();
  const selected: Piece[] = [];
  let used = 0;
  let duplicatesDropped = 0;
  let budgetDropped = 0;

  search.hits.forEach((hit, i) => {
    const piece = toPiece(hit.chunk, i + 1);
    const count = perFile.get(piece.path) ?? 0;
    if (count >= maxPerFile) return;

    const segments = subtract(piece, covered.get(piece.path) ?? []);
    if (segments.length === 0) {
      duplicatesDropped++;
      return;
    }
    if (segments.length > 1 || segments[0].start !== piece.start || segments[0].end !== piece.end) duplicatesDropped++;

    for (const segment of segments) {
      if ((perFile.get(piece.path) ?? 0) >= maxPerFile) break;
      const cost = headerTokens(segment, withSymbols) + segment.tokens;
      let chosen: Piece | undefined;
      if (used + cost <= bodyBudget) {
        chosen = segment;
      } else {
        const room = bodyBudget - used - headerTokens(segment, withSymbols);
        chosen = room >= 40 ? truncateTo(segment, room) : undefined;
      }
      if (!chosen) {
        budgetDropped++;
        continue;
      }
      selected.push(chosen);
      used += headerTokens(chosen, withSymbols) + chosen.tokens;
      markCovered(covered, chosen.path, chosen.start, chosen.end);
      perFile.set(chosen.path, (perFile.get(chosen.path) ?? 0) + 1);
    }
  });

  const render = (pieces: Piece[]) => {
    const fullFileTokens = fileTokenTotal(runtime.store, pieces);
    return finalize(pieces, { query, maxTokens, withSymbols, fullFileTokens, runtime, signals: search.signals });
  };

  let pieces = selected;
  let rendered = render(pieces);
  // Merging neighbours and the exact count can still differ from the estimate. Drop the weakest piece until it fits.
  while (rendered.tokensReturned > maxTokens && pieces.length > 0) {
    const weakest = pieces.reduce((worst, p) => (p.rank > worst.rank ? p : worst), pieces[0]);
    pieces = pieces.filter((p) => p !== weakest);
    budgetDropped++;
    rendered = render(pieces);
  }

  return {
    query,
    maxTokens,
    ...rendered,
    fullFileTokens: rendered.citations.length > 0 ? rendered.fullFileTokens : 0,
    signals: search.signals,
    stats: {
      considered: search.hits.length,
      duplicatesDropped,
      budgetDropped,
      latencyMs: Math.round((performance.now() - started) * 10) / 10,
    },
  };
}

function normalizePrefix(prefix: string | undefined): string {
  return (prefix ?? '').trim().replace(/\\/g, '/').replace(/^\.?\/+/, '').replace(/\/+$/, '');
}

function toPiece(chunk: Chunk, rank: number): Piece {
  const lines = chunk.text.split('\n');
  const start = Math.max(1, Number(chunk.metadata.startLine) || 1);
  const declaredEnd = Number(chunk.metadata.endLine);
  const end = declaredEnd >= start ? declaredEnd : start + lines.length - 1;
  return {
    path: chunk.metadata.source || 'unknown',
    start,
    end,
    lines: lines.length === end - start + 1 ? lines : lines.slice(0, Math.max(1, end - start + 1)),
    symbol: chunk.metadata.symbol,
    rank,
    tokens: exactTokens(chunk.text),
    truncated: false,
  };
}

function headerTokens(piece: Piece, withSymbols: boolean): number {
  return exactTokens(headerLine(piece, withSymbols)) + 1;
}

function headerLine(piece: Piece, withSymbols: boolean): string {
  return `=== ${piece.path}:${piece.start}-${piece.end}${withSymbols && piece.symbol ? ` (${piece.symbol})` : ''} ===`;
}

/** The parts of a piece that no selected range covers yet, as pieces of their own. */
function subtract(piece: Piece, covered: Array<[number, number]>): Piece[] {
  let free: Array<[number, number]> = [[piece.start, piece.end]];
  for (const [cs, ce] of covered) {
    const next: Array<[number, number]> = [];
    for (const [s, e] of free) {
      if (ce < s || cs > e) {
        next.push([s, e]);
        continue;
      }
      if (cs > s) next.push([s, cs - 1]);
      if (ce < e) next.push([ce + 1, e]);
    }
    free = next;
  }
  return free
    .filter(([s, e]) => e - s + 1 >= 2 || (s === piece.start && e === piece.end))
    .map(([s, e]) => {
      if (s === piece.start && e === piece.end) return piece;
      const lines = piece.lines.slice(s - piece.start, e - piece.start + 1);
      return { ...piece, start: s, end: e, lines, tokens: exactTokens(lines.join('\n')) };
    });
}

function markCovered(covered: Map<string, Array<[number, number]>>, path: string, start: number, end: number) {
  const list = covered.get(path) ?? [];
  list.push([start, end]);
  covered.set(path, list);
}

/** Shortens a piece to roughly `room` tokens, cutting at a blank line or declaration when one is near the end. */
function truncateTo(piece: Piece, room: number): Piece | undefined {
  let lo = 1;
  let hi = piece.lines.length;
  while (lo < hi) {
    const mid = Math.ceil((lo + hi) / 2);
    if (exactTokens(piece.lines.slice(0, mid).join('\n')) <= room) lo = mid;
    else hi = mid - 1;
  }
  let keep = lo;
  if (exactTokens(piece.lines.slice(0, keep).join('\n')) > room) return undefined;
  for (let k = keep; k >= Math.ceil(keep * 0.6); k--) {
    const next = piece.lines[k] ?? '';
    if (piece.lines[k - 1].trim() === '' || next.trim() === '' || /^(?:export |function |class |def |fn |func |#{1,6} )/.test(next)) {
      keep = k;
      break;
    }
  }
  const lines = piece.lines.slice(0, keep);
  const text = lines.join('\n').trimEnd();
  if (!text || exactTokens(text) < 20) return undefined;
  return { ...piece, end: piece.start + lines.length - 1, lines, tokens: exactTokens(lines.join('\n')), truncated: keep < piece.lines.length };
}

function mergeAdjacent(pieces: Piece[]): Piece[] {
  const byPath = new Map<string, Piece[]>();
  for (const piece of pieces) byPath.set(piece.path, [...(byPath.get(piece.path) ?? []), piece]);
  const merged: Piece[] = [];
  for (const list of byPath.values()) {
    list.sort((a, b) => a.start - b.start);
    let current = list[0];
    for (const next of list.slice(1)) {
      if (next.start === current.end + 1) {
        const lines = [...current.lines, ...next.lines];
        current = {
          ...current,
          end: next.end,
          lines,
          rank: Math.min(current.rank, next.rank),
          tokens: current.tokens + next.tokens,
          truncated: next.truncated,
          symbol: current.symbol ?? next.symbol,
        };
      } else {
        merged.push(current);
        current = next;
      }
    }
    merged.push(current);
  }
  return merged.sort((a, b) => a.rank - b.rank);
}

function fileTokenTotal(store: VectorStore, pieces: Piece[]): number {
  let total = 0;
  const seen = new Set<string>();
  for (const piece of pieces) {
    if (seen.has(piece.path)) continue;
    seen.add(piece.path);
    const chunks = store.chunksForSource(piece.path);
    const declared = Number(chunks[0]?.metadata.fileTokens);
    total += Number.isFinite(declared) && declared > 0
      ? declared
      : chunks.reduce((sum, c) => sum + exactTokens(c.text), 0);
  }
  return total;
}

function outlineFor(store: VectorStore, paths: string[]): string {
  const rows: string[] = [];
  for (const path of paths.slice(0, 6)) {
    const marks = store.chunksForSource(path)
      .flatMap((c) => (c.metadata.symbols ? c.metadata.symbols.split(';') : []))
      .slice(0, 14);
    if (marks.length > 0) rows.push(`${path}: ${marks.join(', ')}`);
  }
  return rows.length > 0 ? `--- symbols ---\n${rows.join('\n')}` : '';
}

function finalize(
  pieces: Piece[],
  ctx: {
    query: string;
    maxTokens: number;
    withSymbols: boolean;
    fullFileTokens: number;
    runtime: SearchPackRuntime;
    signals: SearchPackResult['signals'];
  },
) {
  const merged = mergeAdjacent(pieces);
  const citations: PackCitation[] = merged.map((p) => ({
    path: p.path,
    startLine: p.start,
    endLine: p.end,
    citation: `${p.path}:${p.start}-${p.end}`,
    symbol: p.symbol,
    tokens: p.tokens,
    rank: p.rank,
    truncated: p.truncated,
  }));

  const signalNames = [
    'bm25',
    ...(ctx.signals.dense ? ['embeddings'] : []),
    ...(ctx.signals.rerank ? ['rerank'] : []),
    ...(ctx.signals.rewritten ? ['query rewrite'] : []),
  ].join('+');
  const head = `search_pack "${ctx.query.length > 80 ? `${ctx.query.slice(0, 77)}...` : ctx.query}" ${signalNames}`;
  const evidence = merged.map((p) => `${headerLine(p, ctx.withSymbols)}\n${p.lines.join('\n')}`).join('\n');
  const outline = ctx.withSymbols && merged.length > 0 ? outlineFor(ctx.runtime.store, [...new Set(merged.map((p) => p.path))]) : '';

  const full = merged.length > 0 ? ctx.fullFileTokens : 0;
  const compose = (withOutline: boolean, returned: number) => {
    const saved = Math.max(0, full - returned);
    const pct = full > 0 ? Math.round((saved / full) * 1000) / 10 : 0;
    const footer = `[pack] citations=${citations.length} tokensReturned=${returned} fullFileTokens=${full} tokensSaved=${saved} savingsPct=${pct} maxTokens=${ctx.maxTokens}`;
    const body = merged.length > 0 ? evidence : `No indexed content matched. Run sync_workspace first, or loosen pathPrefix.`;
    return { text: [head, body, ...(withOutline && outline ? [outline] : []), footer].join('\n'), saved, pct };
  };

  // The footer states its own token count, and the digits change that count. Find a number that
  // matches the text it appears in: iterate first, then scan the small window the counts moved in.
  const settle = (withOutline: boolean) => {
    const countAt = (returned: number) => exactTokens(compose(withOutline, returned).text);
    let returned = countAt(0);
    const seen = [returned];
    for (let i = 0; i < 4; i++) {
      const next = countAt(returned);
      if (next === returned) return returned;
      returned = next;
      seen.push(next);
    }
    for (let candidate = Math.min(...seen) - 3; candidate <= Math.max(...seen) + 3; candidate++) {
      if (countAt(candidate) === candidate) return candidate;
    }
    // No exact match exists: report the upper bound so the ceiling still holds.
    return Math.max(...seen) + 3;
  };

  let withOutline = outline !== '';
  let returned = settle(withOutline);
  if (withOutline && returned > ctx.maxTokens) {
    withOutline = false;
    returned = settle(false);
  }
  const { text, saved, pct } = compose(withOutline, returned);
  return {
    text,
    citations,
    tokensReturned: returned,
    fullFileTokens: full,
    tokensSaved: saved,
    savingsPct: pct,
  };
}
