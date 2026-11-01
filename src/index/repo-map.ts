import { parseSourcePath } from '../tools/utils.js';
import type { SearchChunk } from '../tools/utils.js';
export type { SymbolInfo } from '../symbols/index.js';
export { extractSymbols } from '../symbols/index.js';

export interface FileSummary {
  path: string;
  chunkCount: number;
  lineCount: number;
  labels: Record<string, number>;
}

export function buildFileSummaries(chunks: SearchChunk[]): FileSummary[] {
  const byPath = new Map<string, FileSummary>();
  for (const chunk of chunks) {
    const path = parseSourcePath(chunk.source);
    const existing = byPath.get(path) || {
      path,
      chunkCount: 0,
      lineCount: 0,
      labels: {},
    };
    existing.chunkCount += 1;
    existing.lineCount += chunk.text.split('\n').length;
    existing.labels[chunk.label] = (existing.labels[chunk.label] || 0) + 1;
    byPath.set(path, existing);
  }

  return [...byPath.values()].sort((a, b) => {
    if (b.chunkCount !== a.chunkCount) return b.chunkCount - a.chunkCount;
    return a.path.localeCompare(b.path);
  });
}

export function renderTree(paths: string[], maxDepth = 5, maxEntries = 200): string {
  const rows: string[] = [];
  const sorted = [...new Set(paths.map((p) => parseSourcePath(p)))].sort();
  for (const path of sorted.slice(0, maxEntries)) {
    const parts = path.split('/').filter(Boolean).slice(0, maxDepth);
    const indent = '  '.repeat(Math.max(0, parts.length - 1));
    rows.push(`${indent}- ${parts[parts.length - 1] || path}`);
  }
  return rows.join('\n');
}
