import { registerTool } from './registry.js';
import type { ToolContext } from './registry.js';
import { hybridSearch, rankFiles } from '../retrieval/hybrid.js';
import { embedderFor } from '../retrieval/indexer.js';

registerTool({
  definition: {
    name: 'search',
    description: 'Ranked search over everything indexed (code, logs, docs). Combines BM25 keyword ranking with embedding similarity when an embedder is configured. Use mode "files" to get the most likely files for a task, or "chunks" for the matching passages.',
    parameters: {
      type: 'object',
      properties: {
        query: { type: 'string', description: 'What you are looking for, in plain words or identifiers' },
        mode: { type: 'string', enum: ['chunks', 'files'], description: 'Return passages (default) or a ranked file list' },
        limit: { type: 'number', description: 'Max results (default 8 chunks or 5 files)' },
        label: { type: 'string', description: 'Optional label filter: code, log, error, config, documentation, stacktrace, output, data' },
      },
      required: ['query'],
    },
  },

  handler: async (args: Record<string, unknown>, ctx: ToolContext): Promise<string> => {
    const query = String(args.query || '').trim();
    if (!query) return 'Error: query is required';
    const mode = args.mode === 'files' ? 'files' : 'chunks';
    const limit = Math.max(1, Math.min(50, Number(args.limit) || (mode === 'files' ? 5 : 8)));
    const label = args.label ? String(args.label) : '';
    const runtime = ctx.retrieval;

    const result = await hybridSearch(ctx.store, query, {
      limit: mode === 'files' ? Math.max(limit * 8, 40) : limit,
      candidatePool: runtime?.candidatePool,
      rrfK: runtime?.rrfK,
      embedder: embedderFor(ctx),
      reranker: runtime?.reranker,
      rerankTopN: runtime?.rerankTopN,
      rewriter: runtime?.rewriter,
      includeSummaries: mode === 'files',
      filter: label ? (chunk, kind) => kind === 'summary' || chunk.label === label : undefined,
    });

    if (result.hits.length === 0) {
      return `No indexed content matched "${query}". Index content first with index_content or repo_import.`;
    }

    const signals = [
      'bm25',
      ...(result.signals.dense ? ['embeddings'] : []),
      ...(result.signals.rerank ? ['rerank'] : []),
      ...(result.signals.rewritten ? ['query rewrite'] : []),
    ].join(' + ');

    if (mode === 'files') {
      const files = rankFiles(result.hits, limit);
      const lines = files.map((f, i) => {
        const hit = f.bestHit;
        const line = hit.kind === 'content' && hit.chunk.metadata.startLine ? `:${hit.chunk.metadata.startLine}` : '';
        const preview = firstLine(hit.chunk.text);
        return `[${i + 1}] ${f.source}${line} (${f.hitCount} hit${f.hitCount === 1 ? '' : 's'})\n    ${preview}`;
      });
      return `Ranked files (${signals}):\n${lines.join('\n')}`;
    }

    const lines = result.hits.map((hit, i) => {
      const source = hit.chunk.metadata.source || 'unknown';
      const line = hit.chunk.metadata.startLine ? `:${hit.chunk.metadata.startLine}` : '';
      return `[${i + 1}] ${source}${line} [${hit.chunk.label}]\n${hit.chunk.text.slice(0, 700)}`;
    });
    return `Results (${signals}):\n\n${lines.join('\n\n')}`;
  },
});

function firstLine(text: string): string {
  const line = text.split('\n').find((l) => l.trim().length > 0) ?? '';
  return line.trim().slice(0, 160);
}
