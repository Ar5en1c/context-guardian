import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { stableHash } from './cache.js';

export type SummarizeFn = (text: string, maxWords: number) => Promise<string>;

/**
 * Optional index-time file summaries from a small generative model. Off by
 * default. Summaries are keyed by model and file content, kept in memory and,
 * when a path is given, in a JSON file so a re-index never pays twice.
 * Queries never call the model; they only search the stored summary text.
 */
export class FileSummaryCache {
  private entries = new Map<string, string>();
  private loaded = false;
  private dirty = false;

  constructor(
    private readonly summarize: SummarizeFn,
    private readonly options: { modelKey: string; cachePath?: string; maxWords?: number; maxInputChars?: number },
  ) {}

  get size(): number {
    this.load();
    return this.entries.size;
  }

  async summaryFor(source: string, content: string): Promise<string | null> {
    this.load();
    const text = content.trim();
    if (text.length < 200) return null;
    const key = stableHash(this.options.modelKey, text);
    const cached = this.entries.get(key);
    if (cached !== undefined) return cached || null;

    const maxChars = this.options.maxInputChars ?? 12000;
    const input = `File: ${source}\n\n${text.length > maxChars ? `${text.slice(0, maxChars)}\n...` : text}`;
    let summary = '';
    try {
      summary = (await this.summarize(input, this.options.maxWords ?? 60)).trim();
    } catch {
      return null;
    }
    this.entries.set(key, summary);
    this.dirty = true;
    this.flush();
    return summary || null;
  }

  flush() {
    if (!this.dirty || !this.options.cachePath) return;
    try {
      mkdirSync(dirname(this.options.cachePath), { recursive: true });
      const tmp = `${this.options.cachePath}.tmp`;
      writeFileSync(tmp, JSON.stringify(Object.fromEntries(this.entries)));
      renameSync(tmp, this.options.cachePath);
      this.dirty = false;
    } catch {
      // the cache is an optimization; never fail indexing over it
    }
  }

  private load() {
    if (this.loaded) return;
    this.loaded = true;
    const path = this.options.cachePath;
    if (!path || !existsSync(path)) return;
    try {
      const data = JSON.parse(readFileSync(path, 'utf-8')) as Record<string, unknown>;
      for (const [key, value] of Object.entries(data)) {
        if (typeof value === 'string') this.entries.set(key, value);
      }
    } catch {
      // ignore a corrupt cache file
    }
  }
}
