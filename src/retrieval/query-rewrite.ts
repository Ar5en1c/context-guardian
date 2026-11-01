import { LruCache, stableHash } from './cache.js';

export type CompleteFn = (prompt: string, options: { system?: string; maxTokens?: number }) => Promise<string>;

const SYSTEM = 'You expand code search queries. Reply with keywords only, separated by spaces. /no_think';

/**
 * Optional query expansion with a small generative model. Off by default.
 * The original query is always kept; the model can only add terms, and each
 * distinct query is sent to the model once.
 */
export class QueryRewriter {
  private readonly cache: LruCache<string>;

  constructor(private readonly complete: CompleteFn, private readonly modelKey = 'default', maxEntries = 512) {
    this.cache = new LruCache(maxEntries);
  }

  async rewrite(query: string): Promise<string> {
    const trimmed = query.trim();
    if (!trimmed) return query;
    const key = stableHash(this.modelKey, trimmed);
    const cached = this.cache.get(key);
    if (cached !== undefined) return cached;

    let expanded = trimmed;
    try {
      const reply = await this.complete(
        `List up to 8 extra search keywords for this code search query: likely identifiers, file names and synonyms.\nQuery: ${trimmed}\nKeywords:`,
        { system: SYSTEM, maxTokens: 48 },
      );
      const extra = cleanKeywords(reply, trimmed);
      if (extra.length > 0) expanded = `${trimmed} ${extra.join(' ')}`;
    } catch {
      // keep the original query
    }
    this.cache.set(key, expanded);
    return expanded;
  }
}

export function cleanKeywords(reply: string, original: string): string[] {
  const seen = new Set(original.toLowerCase().split(/\s+/));
  const out: string[] = [];
  for (const raw of reply.replace(/<think>[\s\S]*?<\/think>/g, '').split(/[\s,;]+/)) {
    const word = raw.replace(/^[^A-Za-z0-9_./]+|[^A-Za-z0-9_./]+$/g, '');
    if (word.length < 2 || word.length > 64) continue;
    if (!/^[A-Za-z0-9_./-]+$/.test(word)) continue;
    const lower = word.toLowerCase();
    if (seen.has(lower)) continue;
    seen.add(lower);
    out.push(word);
    if (out.length >= 8) break;
  }
  return out;
}
