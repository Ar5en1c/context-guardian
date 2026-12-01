import { registerTool } from './registry.js';
import type { ToolContext } from './registry.js';
import { buildSearchPack, DEFAULT_PACK_TOKENS, MAX_PACK_TOKENS, MIN_PACK_TOKENS } from '../retrieval/pack.js';
import { embedderFor } from '../retrieval/indexer.js';

registerTool({
  definition: {
    name: 'search_pack',
    description: 'One call that replaces a round of file reads. Runs hybrid search (BM25, plus embeddings and a reranker when configured), drops overlapping line ranges, and packs the best evidence into maxTokens. Every block carries an exact file:startLine-endLine citation, and the last line reports tokensReturned against fullFileTokens (what reading those whole files would cost). Run sync_workspace first so the workspace is indexed.',
    parameters: {
      type: 'object',
      properties: {
        query: { type: 'string', description: 'What you are looking for, in plain words or identifiers' },
        maxTokens: { type: 'number', description: `Hard token ceiling for the whole reply (default ${DEFAULT_PACK_TOKENS}, ${MIN_PACK_TOKENS} to ${MAX_PACK_TOKENS})` },
        pathPrefix: { type: 'string', description: 'Only search files whose path starts with this, for example "src/auth"' },
        includeSymbols: { type: 'boolean', description: 'Label each block with its enclosing function or class and add a symbol outline of the cited files' },
      },
      required: ['query'],
    },
  },

  handler: async (args: Record<string, unknown>, ctx: ToolContext): Promise<string> => {
    const query = String(args.query || '').trim();
    if (!query) return 'Error: query is required';
    const maxTokens = args.maxTokens === undefined && args.max_tokens === undefined
      ? DEFAULT_PACK_TOKENS
      : Number(args.maxTokens ?? args.max_tokens);
    const runtime = ctx.retrieval;

    try {
      const pack = await buildSearchPack({
        store: ctx.store,
        embedder: embedderFor(ctx),
        reranker: runtime?.reranker,
        rewriter: runtime?.rewriter,
        rrfK: runtime?.rrfK,
        candidatePool: runtime?.candidatePool,
        rerankTopN: runtime?.rerankTopN,
      }, {
        query,
        maxTokens,
        pathPrefix: args.pathPrefix === undefined ? (args.path_prefix === undefined ? undefined : String(args.path_prefix)) : String(args.pathPrefix),
        includeSymbols: args.includeSymbols === true || args.include_symbols === true || args.includeSymbols === 'true',
      });
      return pack.text;
    } catch (err) {
      return `Error: ${err instanceof Error ? err.message : String(err)}`;
    }
  },
});
