import { registerTool } from './registry.js';
import type { ToolContext } from './registry.js';
import { buildSearchPack, DEFAULT_PACK_TOKENS, MAX_PACK_TOKENS, MIN_PACK_TOKENS } from '../retrieval/pack.js';
import { embedderFor } from '../retrieval/indexer.js';
import { checkCacheDirArg, ensureWorkspaceFresh } from '../workspace/sync.js';
import { log } from '../display/logger.js';

registerTool({
  definition: {
    name: 'search_pack',
    description: 'One call that replaces a round of file reads. Runs hybrid search (BM25, plus embeddings and a reranker when configured), drops overlapping line ranges, and packs the best evidence into maxTokens. Every block carries an exact file:startLine-endLine citation, and the last line reports tokensReturned against fullFileTokens (what reading those whole files would cost). Short, precise questions (a symbol name, one function) get a short pack: it stops when relevance drops off instead of filling maxTokens, and tests and docs rank lower unless you ask for them. Before searching it re-syncs the workspace that sync_workspace indexed (a stat pass, milliseconds when nothing changed), so edits are always visible. Call sync_workspace once first, or pass path here. Blocks are whole line ranges with exact citations: answer from them and only read a file if you need code outside the cited lines.',
    parameters: {
      type: 'object',
      properties: {
        query: { type: 'string', description: 'What you are looking for, in plain words or identifiers' },
        maxTokens: { type: 'number', description: `Hard token ceiling for the whole reply (default ${DEFAULT_PACK_TOKENS}, ${MIN_PACK_TOKENS} to ${MAX_PACK_TOKENS})` },
        pathPrefix: { type: 'string', description: 'Only search files whose path starts with this, for example "src/auth"' },
        includeSymbols: { type: 'boolean', description: 'Label each block with its enclosing function or class and add a symbol outline of the cited files' },
        path: { type: 'string', description: 'Project directory to index and search. Only needed if sync_workspace has not run yet in this session' },
        autoSync: { type: 'boolean', description: 'Re-sync changed files before searching (default true). Set false to search the index exactly as it is' },
        cacheDir: { type: 'string', description: 'With path: where to keep the sync state, outside the project if you want it untouched' },
        fillBudget: { type: 'boolean', description: 'Fill maxTokens with every candidate instead of stopping when relevance drops off (default false)' },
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
      if (args.autoSync !== false && args.autoSync !== 'false' && args.auto_sync !== false) {
        const path = args.path === undefined || args.path === '' ? undefined : String(args.path);
        try {
          const cacheDir = path && args.cacheDir ? await checkCacheDirArg(String(args.cacheDir)) : undefined;
          await ensureWorkspaceFresh(ctx.store, { path, cacheDir, embedder: embedderFor(ctx), retrieval: runtime });
        } catch (err) {
          // A failed refresh must not hide the index we already have, unless the caller asked for a folder that cannot be indexed.
          if (path) return `Error: ${err instanceof Error ? err.message : String(err)}`;
          log('warn', `search_pack auto-sync failed, searching the existing index: ${err instanceof Error ? err.message : String(err)}`);
        }
      }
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
        fillBudget: args.fillBudget === true || args.fill_budget === true || args.fillBudget === 'true',
      });
      return pack.text;
    } catch (err) {
      return `Error: ${err instanceof Error ? err.message : String(err)}`;
    }
  },
});
